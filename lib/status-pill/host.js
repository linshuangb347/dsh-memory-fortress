/**
 * memory-status-pill — host half (v6)
 * 1. system_prompt.md injection + token throttling
 * 2. Auto-snapshot every 30 min
 * 3. Auto-archive: move old entries to archive
 * 4. Auto-extract: rule-based entity extraction
 * 5. Degradation checks (config/DB)
 * 6. Pill toggle (ui_state.json)
 */
import { createRequire } from 'node:module'
import { readFileSync, writeFileSync, existsSync, mkdirSync, copyFileSync, readdirSync, rmSync, appendFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { extractAndRecord } from './extract-engine.js'

const require = createRequire(import.meta.url)

export const name = 'memory-status-pill'
export const inject = ['systemPrompt', 'tools']

const HOME = homedir()
const MF = join(HOME, '.memory-fortress')
const SP_PATH = join(MF, 'system_prompt.md')
const UI_STATE = join(MF, 'config', 'ui_state.json')
const NS = 'memory-status-pill'
const DB_PATH = join(HOME, '.dsh', 'graph-memory', 'graph-memory.db')
const SNAP_DIR = join(MF, '.snapshots')
const MEM_PATH = join(MF, 'data', 'MEMORY.md')
const ARCHIVE_PATH = join(MF, 'data', 'MEMORY-archive.md')

const CONFIG_FILES = ['bridge.yaml', 'gmt.yaml', 'evolve.yaml', 'lean.yaml', 'ui_state.json']

function readState() {
  try {
    let c = readFileSync(UI_STATE,'utf-8')
    // Strip UTF-8 BOM if present
    if (c.charCodeAt(0) === 0xFEFF) c = c.slice(1)
    return JSON.parse(c)
  } catch(e) { return {state:'on'} }
}
function writeState(s) { try { mkdirSync(join(MF,'config'),{recursive:true}); writeFileSync(UI_STATE,JSON.stringify(s)) } catch(e) {} }

function checkConfigs() {
  const m = []; for (const f of CONFIG_FILES) { if (!existsSync(join(MF,'config',f))) m.push(f) }; return m
}
function checkDB() {
  if (!existsSync(DB_PATH)) return {ok:false,reason:'graph-memory.db not found'}
  try { const s = require('fs').statSync(DB_PATH); return s.size>0?{ok:true,size:s.size}:{ok:false,reason:'empty'} }
  catch(e) { return {ok:false,reason:e.message} }
}

let lastSnapTime = 0
function doSnapshot() {
  try {
    mkdirSync(SNAP_DIR,{recursive:true})
    const ts = new Date().toISOString().replace(/[:.]/g,'-').slice(0,19)
    const dest = join(SNAP_DIR,`snap_${ts}`)
    mkdirSync(dest,{recursive:true})
    // 快照知识图谱 + 记忆数据文件（一并保护）
    if (existsSync(DB_PATH)) copyFileSync(DB_PATH,join(dest,'graph-memory.db'))
    for (const f of ['MEMORY.md','USER.md','MEMORY-archive.md']) {
      const src = join(MF,'data',f)
      if (existsSync(src)) copyFileSync(src,join(dest,f))
    }
    lastSnapTime = Date.now()
    const snaps = readdirSync(SNAP_DIR).filter(f=>f.startsWith('snap_')).sort()
    while(snaps.length>20) rmSync(join(SNAP_DIR,snaps.shift()),{recursive:true,force:true})
  } catch(e) {}
}
// AUTO-09: 写入前快照（节流，避免批量写入时刻盘爆炸）
function throttledSnapshot(minIntervalMs=30000) {
  if (Date.now()-lastSnapTime < minIntervalMs) return
  doSnapshot()
}

function doArchive() {
  if (!existsSync(MEM_PATH)) return 0
  try {
    const content = readFileSync(MEM_PATH,'utf-8')
    const entries = content.split('\n§\n').filter(e=>e.trim())
    const now = Date.now(), thirty = 30*24*60*60*1000
    const keep=[], archive=[]
    for (const e of entries) {
      const m = e.match(/^\[(\d{4}-\d{2}-\d{2})/)
      if (m && (now-new Date(m[1]).getTime()>thirty)) archive.push(e); else keep.push(e)
    }
    if (archive.length>0) {
      const ac = (existsSync(ARCHIVE_PATH)?readFileSync(ARCHIVE_PATH,'utf-8')+'\n§\n':'')+archive.join('\n§\n')
      writeFileSync(ARCHIVE_PATH,ac)
      writeFileSync(MEM_PATH,keep.join('\n§\n'))
      return archive.length
    }
    return 0
  } catch(e) { return 0 }
}

export function apply(ctx) {
  // Diagnostic: write to file to confirm apply() ran
  try {
    appendFileSync(join(HOME, '.memory-fortress', 'logs', 'apply-diag.log'),
      `[${new Date().toISOString()}] apply() called\n`)
  } catch (e) {}

  // Diagnostic web endpoint: client calls this to confirm it loaded
  // Uses ctx.inject(['webServer']) like dsh-memory-evolve (waits for service)
  ctx.inject(['webServer'], (webCtx) => {
    const webServer = webCtx === null ? null : webCtx.get('webServer')
    if (!webServer || typeof webServer.register !== 'function') {
      try { appendFileSync(join(HOME, '.memory-fortress', 'logs', 'apply-diag.log'), `[${new Date().toISOString()}] webServer NOT available\n`) } catch (_) {}
      return
    }
    try {
      const handler = async (req, res) => {
        const url = new URL(req.url ?? '/', 'http://localhost')
        if (url.pathname === '/memory-status-pill/api/client-diag') {
          let body = ''
          req.on('data', (c) => { body += c })
          req.on('end', () => {
            try {
              appendFileSync(join(HOME, '.memory-fortress', 'logs', 'apply-diag.log'),
                `[${new Date().toISOString()}] CLIENT-DIAG: ${body}\n`)
            } catch (e) {}
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify({ ok: true }))
          })
          return
        }
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'not found' }))
      }
      webCtx.effect(() => webServer.register({ kind: 'prefix', path: '/memory-status-pill', handler }))
      try { appendFileSync(join(HOME, '.memory-fortress', 'logs', 'apply-diag.log'), `[${new Date().toISOString()}] webServer registered OK\n`) } catch (_) {}
    } catch (e) {
      try { appendFileSync(join(HOME, '.memory-fortress', 'logs', 'apply-diag.log'), `[${new Date().toISOString()}] webServer register failed: ${e.message}\n`) } catch (_) {}
    }
  })

  const state = readState()

  // 1. system_prompt.md + token throttling + auto-extract
  if (state.state !== 'off' && existsSync(SP_PATH)) {
    try {
      let prompt = readFileSync(SP_PATH,'utf-8')
      prompt += '\n\n## Token 节流\n- 每次注入 ≤ 5 条\n- 总 Token ≤ 2000\n- 超出按 PageRank 截断\n- SESSION_SUMMARY/ARCHIVE 永不注入\n'
      prompt += '\n## 自动提取\n- 每轮对话结束后，调用 extract_entities 自动提取实体\n- 提取到的 TASK/SKILL/EVENT 自动写入图谱\n'
      ctx.systemPrompt.inject(prompt,{order:900})
    } catch(e) {}
  }

  // 2. Auto-snapshot
  doSnapshot()
  const timerSvc = ctx.get('timer')
  if (timerSvc && typeof timerSvc.interval === 'function') {
    timerSvc.interval(doSnapshot, 30*60*1000)
  }

  // 3. Register extract_entities tool
  ctx.tools.register({
    name: 'extract_entities',
    description: '从对话文本中自动提取实体（TASK/SKILL/EVENT）和关系，写入知识图谱。每轮对话结束后自动调用。',
    parameters: { type:'object', properties:{ text:{ type:'string', description:'要提取的对话文本' } }, required:['text'] },
    output: { schema:{ type:'object', additionalProperties:false, properties:{ ok:{ type:'boolean' }, message:{ type:'string' } }, required:['ok','message'] }, render: (_a,v) => [{ type:'text', text:v.message }] },
    execute: async (args) => {
      const r = await extractAndRecord(args.text || '', ctx.tools)
      return { ok:true, message: `提取完成：${r.entities} 个实体，${r.relations} 条关系` }
    }
  })

  // 4. Tool guard: reject memory writes when ui_state is off/readonly
  // Uses ctx.tools.guard (synchronous) — returns a denial string or undefined.
  const WRITE_TOOLS = new Set(['memory', 'dtodo', 'gm_record', 'skill_manage'])
  const READ_ACTIONS = new Set(['list', 'expand'])
  const diagLog = (msg) => { try { appendFileSync(join(HOME, '.memory-fortress', 'logs', 'apply-diag.log'), `[${new Date().toISOString()}] ${msg}\n`) } catch(e){} }
  try {
    if (typeof ctx.tools.guard !== 'function') {
      diagLog('ERROR: ctx.tools.guard is not a function, type=' + typeof ctx.tools.guard)
    } else {
      ctx.tools.guard((exec) => {
        diagLog(`guard called: name=${exec?.name} action=${exec?.arguments?.action}`)
        if (!exec || !WRITE_TOOLS.has(exec.name)) return undefined
        const st = readState()
        diagLog(`guard: state=${st.state}`)
        if (st.state === 'off') {
          return `记忆系统已关闭（ui_state=off），${exec.name} 写入被拒绝`
        }
        if (st.state === 'readonly') {
          const args = exec.arguments || {}
          if (exec.name === 'memory' && READ_ACTIONS.has(args.action)) return undefined
          if (exec.name === 'dtodo' && args.action === 'list') return undefined
          if (exec.name === 'skill_manage' && (args.action === 'list' || args.action === 'read')) return undefined
          return `记忆系统只读模式（ui_state=readonly），${exec.name} 写入被拒绝`
        }
        return undefined
      })
      diagLog('guard registered OK')
    }
  } catch (e) {
    diagLog('guard registration FAILED: ' + e.message)
  }

  // ---- AUTO-09: 写入前快照 ----
  // 监听 tools/pre-execute，识别写操作，先节流快照再放行。
  const isWriteOp = (exec) => {
    const name = exec?.name
    const args = exec?.arguments || {}
    if (name === 'memory') return ['add','replace','remove','archive'].includes(args.action)
    if (name === 'dtodo') return ['add','update','done','remove'].includes(args.action)
    if (name === 'gm_record') return true
    if (name === 'skill_manage') return ['create','patch','approve'].includes(args.action)
    return false
  }
  try {
    ctx.effect(() => ctx.on('tools/pre-execute', async (exec, next) => {
      try {
        const st = readState()
        if (st.state !== 'off' && isWriteOp(exec)) throttledSnapshot()
      } catch (e) {}
      return next()
    }))
    diagLog('AUTO-09 before-write snapshot hook registered')
  } catch (e) {
    diagLog('AUTO-09 hook FAILED: ' + e.message)
  }

  // ---- AUTO-07: 对话结束自动提取 ----
  // inbox/claimed 累积用户消息文本，turn-stopping 时提取实体写入图谱。
  const turnBuffers = new Map()
  const extractTextFromMessage = (msg) => {
    try {
      if (!msg) return ''
      if (typeof msg === 'string') return msg
      if (typeof msg.content === 'string') return msg.content
      if (Array.isArray(msg.content)) {
        return msg.content
          .filter(b => b && typeof b.text === 'string')
          .map(b => b.text).join('\n')
      }
      return ''
    } catch (e) { return '' }
  }
  try {
    ctx.effect(() => ctx.on('agent/inbox/claimed', (payload) => {
      try {
        const header = payload?.agent?.session?.header
        if (!header || header.origin === 'subagent') return
        const sid = payload?.agent?.id || 'unknown'
        const text = extractTextFromMessage(payload?.message)
        if (text.trim()) turnBuffers.set(sid, (turnBuffers.get(sid) || '') + '\n' + text)
      } catch (e) {}
    }))
    ctx.effect(() => ctx.on('agent/turn-stopping', (payload) => {
      try {
        const header = payload?.agent?.session?.header
        if (!header || header.origin === 'subagent') return
        const st = readState()
        if (st.state === 'off') return
        const sid = payload?.agent?.id || 'unknown'
        const text = turnBuffers.get(sid)
        turnBuffers.delete(sid)
        if (text && text.trim()) {
          // fire-and-forget：不阻塞回合关闭
          extractAndRecord(text, ctx.tools).catch(() => {})
        }
      } catch (e) {}
    }))
    diagLog('AUTO-07 turn-end extraction hooks registered')
  } catch (e) {
    diagLog('AUTO-07 hooks FAILED: ' + e.message)
  }

  // 5. Publish status to client pill
  const settings = ctx.get('settings')
  if (settings) {
    try {
      const require = createRequire(import.meta.url)
      const z = require('@deepseek-ai/schemastery')
      const zod = (z&&z.default)||z
      if (!zod || typeof zod.object !== 'function') return

      const scope = settings.register(NS, zod.object({ statusJson: zod.string().default('{}') }), { applies:'live' })
      const tools = ctx.get('tools')

      const publishStatus = async () => {
        const st = readState()
        if (st.state === 'off') {
          scope.update({ statusJson: JSON.stringify({ pill:'gray', label:'🧠 关闭', detail:'记忆系统已关闭，点击开启' }) })
          return
        }
        const status = { ts: Date.now(), pill:'green', label:'🧠 记忆', detail:'' }
        const missingCfg = checkConfigs()
        const dbCheck = checkDB()
        if (missingCfg.length>0) { status.pill='yellow'; status.detail=`配置缺失: ${missingCfg.join(', ')}（使用默认值）` }
        if (!dbCheck.ok) { status.pill='red'; status.detail=dbCheck.reason }
        if (tools) {
          try {
            const st = tools.get('gm_status')
            if (st) {
              const { randomUUID } = await import('node:crypto')
              const result = await tools.execute({ name:'gm_status', arguments:{}, callId:randomUUID(), rootCallId:randomUUID(), signal:AbortSignal.timeout(10000) })
              const text = typeof result==='string'?result:(result?.message||'')
              if (text.includes('active')) { status.pill='green'; status.detail=text }
            }
          } catch(e) { if (status.pill==='green') status.pill='red'; status.detail=`gm_status error: ${e.message}` }
        }
        const archived = doArchive()
        if (archived>0) status.detail += `\n已归档: ${archived} 条`
        try { const snaps = readdirSync(SNAP_DIR).filter(f=>f.startsWith('snap_')); status.detail += `\n快照: ${snaps.length} 个` } catch(e) {}
        scope.update({ statusJson: JSON.stringify(status) })
      }

      publishStatus()
      if (timerSvc && typeof timerSvc.interval === 'function') { timerSvc.interval(publishStatus, 30000) }
    } catch(e) {}
  }
}