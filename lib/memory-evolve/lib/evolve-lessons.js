/**
 * evolve-lessons.js — 回合结束的「教训自动进化」。
 *
 * 目的：不再依赖主模型自觉调用 `memory`。每个**完成的用户回合**结束后
 * （`agent/settled`），把本轮可见对话交给一个小模型，让它只挑出**可复用
 * 的教训**（踩过的坑、被纠正的错误、可复用的命令/步骤、项目约定），有教训
 * 就写入记忆轨（`project` / `daily`），实现自动进化。
 *
 * 设计约束（都是踩过的坑）：
 * - **可见表面只取用户/AI 能看到的文本**：复用 advisor 的
 *   `renderVisibleSurface`（排除 reasoning、工具参数、工具结果、注入消息），
 *   保证喂给模型的是干净对话，不是原始事件流（compact/重写后日志有已删内容）。
 * - **写入走 `memory` 工具**，不直接改文件：这样 ui_state 只读/关闭门禁、
 *   写锁、条目格式化、去重语义全部保持一致。批次接口必须带 `agent`
 *   （`ToolBatchInput.agent`），否则 `exec.agent` 为空，`project` 轨定位不到
 *   cwd 会写入失败。
 * - **只写 project/daily 两轨**：`memory` 工具的 `entries` 批量接口只允许这两
 *   轨，且它们不会注入到每个会话，自动写入的风险最低。全局 `memory`/`user`
 *   轨交由主模型或用户确认（`memory_suggest`）。
 * - **有界**：每会话最多 N 次、单次超时、同一会话不并发、转录长度上限。
 *   失败一律只写日志，绝不打断回合。
 *
 * 日志：`<memoryDir>/evolve-lessons.jsonl`（每行一条结果，便于事后核对）。
 *
 * @module dsh-memory-evolve/evolve-lessons
 */

import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { renderVisibleSurface } from './advisor/visible-surface.js'

/** 送给模型的转录长度上限（字符）。 */
export const MAX_TRANSCRIPT_CHARS = 12000

/** 单次最多写入的教训条数（宁少勿多，防止把闲聊灌进记忆）。 */
export const MAX_LESSONS = 3

/** 条目最短/最长长度（字符），越界的丢弃。 */
export const LESSON_MIN_CHARS = 10
export const LESSON_MAX_CHARS = 240

/**
 * 提炼器系统提示。
 *
 * 关键约束：只输出 JSON（程序要解析）；明确排除一次性任务细节与隐私；
 * 要求写成「结论 + 原因」的可复用句子，避免「本次/这个会话」这类失去上下
 * 文就没意义的指代。
 */
export const EVOLVE_SYSTEM_PROMPT = [
  '你是「经验提炼器」。读下面这一回合的对话，只挑出**以后还能复用**的教训。',
  '',
  '值得记：踩过的坑与正确做法、被用户纠正过的错误、验证有效的命令/步骤/配置、项目里定下来的约定或取舍、工具/接口的坑。',
  '不要记：一次性的任务细节与进度、闲聊、已完成工作的过程叙述、用户隐私与密钥、以及对话里已经明确写进记忆的重复内容。',
  '判断标准：换一个会话、只看到这句话，能不能照着做对？不能就别记。',
  '',
  '只输出 JSON，不要解释、不要代码块围栏：',
  '{"lessons":[{"track":"project","content":"..."}]}',
  'track 只能是 project（本项目的约定/踩坑，默认）或 daily（当天发生的教训与进展）。',
  'content 一句话，写清「结论 + 原因或做法」，不超过 120 字，不要用「本次」「这个会话」「刚才」等指代。',
  `最多 ${MAX_LESSONS} 条。没有任何值得复用的教训时输出 {"lessons":[]}。`,
].join('\n')

/**
 * 解析模型返回的教训 JSON。
 *
 * 宽松解析：容忍代码块围栏、JSON 前后的多余文字；结构不对就当作没教训
 * （自动进化宁可不写，也不能把半截 JSON 灌进记忆）。
 *
 * @param {string} text - 模型原始输出。
 * @returns {Array<{track: 'project' | 'daily', content: string}>} 清洗后的教训。
 */
export function parseLessons(text) {
  const cleaned = String(text ?? '').replace(/```(?:json)?/gi, '').trim()
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start === -1 || end <= start) return []
  let parsed
  try {
    parsed = JSON.parse(cleaned.slice(start, end + 1))
  } catch {
    return []
  }
  const list = Array.isArray(parsed?.lessons) ? parsed.lessons : []
  const out = []
  for (const item of list) {
    const content = String(item?.content ?? '').replace(/\s+/g, ' ').trim()
    if (content.length < LESSON_MIN_CHARS || content.length > LESSON_MAX_CHARS) continue
    out.push({ track: item?.track === 'daily' ? 'daily' : 'project', content })
    if (out.length >= MAX_LESSONS) break
  }
  return out
}

/**
 * 归一化用于去重比较：小写、去掉空白/标点/符号（中文标点也算）。
 * @param {string} text - 任意文本。
 * @returns {string} 只含字母数字与汉字的比较键。
 */
export function normalizeForCompare(text) {
  return String(text ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

/**
 * 判断一条教训是否已经在目标轨里（避免每轮重复写同一句）。
 * @param {{entriesOf: Function}} store - MemoryStore。
 * @param {object} agent - 当前 agent（project 轨需要 cwd）。
 * @param {{track: string, content: string}} lesson - 候选教训。
 * @returns {boolean} 已存在返回 true。
 */
export function isDuplicateLesson(store, agent, lesson) {
  const needle = normalizeForCompare(lesson.content)
  if (needle === '') return true
  let existing = []
  try {
    existing = store.entriesOf(lesson.track, agent) ?? []
  } catch {
    return false
  }
  for (const entry of existing) {
    const hay = normalizeForCompare(entry)
    if (hay === '') continue
    if (hay.includes(needle)) return true
    // 反向包含只在长度接近时才认，避免短句被长条目误判为重复。
    if (needle.includes(hay) && hay.length >= Math.min(24, Math.floor(needle.length / 2))) return true
  }
  return false
}

/**
 * 创建教训自动进化控制器。
 *
 * @param {object} ctx - 插件上下文（cordis）。
 * @param {object} deps - 依赖。
 * @param {object} deps.config - 解析后的配置（需要 `memoryDir`）。
 * @param {() => object} deps.getRuntime - 读取实时运行时配置。
 * @param {{entriesOf: Function}} deps.store - MemoryStore（去重只读快照）。
 * @returns {{sync: Function, status: Function, logPath: string}} 控制器。
 */
export function createAutoEvolveController(ctx, { config, getRuntime, store }) {
  const logPath = join(config.memoryDir ?? '.', 'evolve-lessons.jsonl')
  /** 每个会话已完成的可评估回合数。 */
  const turns = new Map()
  /** 正在跑模型的会话（同一会话不并发，避免叠加调用）。 */
  const running = new Set()
  let disposer = null

  /** 追加一行结果日志；日志失败绝不影响主流程。 */
  const log = (record) => {
    try {
      mkdirSync(dirname(logPath), { recursive: true })
      appendFileSync(logPath, `${JSON.stringify({ ts: new Date().toISOString(), ...record })}\n`)
    } catch {
      /* 日志是诊断手段，不是功能依赖 */
    }
  }

  /**
   * 解析模型路由：显式配置优先，否则继承当前会话模型。
   * @param {object} agent - 当前 agent。
   * @returns {{provider: string, model: string} | null} 不可用时返回 null。
   */
  const routeFor = (agent) => {
    const runtime = getRuntime()
    const provider = typeof runtime.autoEvolveProvider === 'string' && runtime.autoEvolveProvider.trim() !== ''
      ? runtime.autoEvolveProvider.trim()
      : null
    const model = typeof runtime.autoEvolveModel === 'string' && runtime.autoEvolveModel.trim() !== ''
      ? runtime.autoEvolveModel.trim()
      : null
    if (provider !== null && model !== null) return { provider, model }
    if (provider !== null || model !== null) return null
    const inheritedProvider = agent?.options?.provider
    const inheritedModel = agent?.options?.model
    if (typeof inheritedProvider === 'string' && inheritedProvider !== ''
      && typeof inheritedModel === 'string' && inheritedModel !== '') {
      return { provider: inheritedProvider, model: inheritedModel }
    }
    return null
  }

  /**
   * 取本轮可见对话。增量不在此处维护——一次会话的转录有上界，重复喂
   * 代价低于漏掉教训，由去重保证不重复写。
   * @param {object} agent - 当前 agent。
   * @returns {{text: string, charCount: number, messageCount: number} | null}
   */
  const transcriptOf = (agent) => {
    const session = agent?.session
    const messages = typeof session?.deriveMessages === 'function' ? session.deriveMessages() : []
    if (!Array.isArray(messages) || messages.length === 0) return null
    let rendered
    try {
      rendered = renderVisibleSurface(messages, { maxMessages: Number(getRuntime().autoEvolveMaxMessages ?? 40) || 40 })
    } catch {
      return null
    }
    if (rendered === null) return null
    const text = rendered.markdown.length > MAX_TRANSCRIPT_CHARS
      ? rendered.markdown.slice(-MAX_TRANSCRIPT_CHARS)
      : rendered.markdown
    return { text, charCount: rendered.charCount, messageCount: rendered.messageCount }
  }

  /**
   * 调一次模型并收集文本增量。
   * @param {{provider: string, model: string}} route - 模型路由。
   * @param {string} transcript - 可见对话 markdown。
   * @param {AbortSignal} signal - 超时/取消信号。
   * @returns {Promise<{ok: true, text: string} | {ok: false, reason: string}>}
   */
  const askModel = async (route, transcript, signal) => {
    const llm = resolveLlm(ctx)
    if (!llm || typeof llm.stream !== 'function') return { ok: false, reason: 'no-llm-service' }
    let text = ''
    try {
      const stream = llm.stream({
        provider: route.provider,
        model: route.model,
        system: EVOLVE_SYSTEM_PROMPT,
        messages: [{ role: 'user', content: transcript }],
        maxTokens: 800,
        signal,
      })
      for await (const chunk of stream) {
        if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
      }
    } catch (error) {
      return { ok: false, reason: `llm-error: ${error?.message ?? String(error)}` }
    }
    return { ok: true, text }
  }

  /**
   * 通过 `memory` 工具写入教训（批量 entries，只含 project/daily）。
   *
   * `ToolBatchInput.agent` 必须传：工具的 `exec.agent` 由它提供，
   * `project` 轨要靠它拿到会话 cwd。不传就等于写不进去。
   *
   * @param {object} agent - 发起会话。
   * @param {Array<{track: string, content: string}>} lessons - 待写教训。
   * @returns {Promise<{ok: boolean, reason?: string}>}
   */
  const writeLessons = async (agent, lessons) => {
    const tools = ctx.get?.('tools')
    if (!tools || typeof tools.execute !== 'function') return { ok: false, reason: 'no-tools-service' }
    const call = {
      type: 'tool-call',
      id: randomUUID(),
      name: 'memory',
      arguments: JSON.stringify({
        action: 'add',
        entries: lessons.map((lesson) => ({ target: lesson.track, content: lesson.content })),
      }),
    }
    try {
      const batch = await tools.execute({ calls: [call], signal: AbortSignal.timeout(20000), agent })
      const first = batch?.results?.[0]
      const isError = first?.isError === true || first?.result?.isError === true
      return isError ? { ok: false, reason: JSON.stringify(first ?? null).slice(0, 400) } : { ok: true }
    } catch (error) {
      return { ok: false, reason: `tools-error: ${error?.message ?? String(error)}` }
    }
  }

  /** 一个回合结束后的完整流程：判定 → 取转录 → 问模型 → 去重 → 写入 → 记日志。 */
  const runOnce = async (agent) => {
    const transcript = transcriptOf(agent)
    if (transcript === null) return { outcome: 'no-transcript' }
    const minChars = Number(getRuntime().autoEvolveMinChars ?? 500) || 0
    if (transcript.charCount < minChars) return { outcome: 'too-short', charCount: transcript.charCount }
    const route = routeFor(agent)
    if (route === null) return { outcome: 'no-route' }
    const controller = new AbortController()
    const timeoutMs = Math.max(5000, Number(getRuntime().autoEvolveTimeoutMs ?? 60000) || 60000)
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    let answer
    try {
      answer = await askModel(route, transcript.text, controller.signal)
    } finally {
      clearTimeout(timer)
    }
    if (!answer.ok) return { outcome: 'no-answer', reason: answer.reason, route }
    const candidates = parseLessons(answer.text)
    if (candidates.length === 0) return { outcome: 'no-lesson' }
    const fresh = candidates.filter((lesson) => !isDuplicateLesson(store, agent, lesson))
    if (fresh.length === 0) return { outcome: 'all-duplicate', count: candidates.length }
    const write = await writeLessons(agent, fresh)
    return write.ok
      ? { outcome: 'written', lessons: fresh, route }
      : { outcome: 'write-failed', reason: write.reason, lessons: fresh }
  }

  /** `agent/settled` 监听器（fire-and-forget，绝不阻塞回合关闭）。 */
  const onSettled = (agent, turn, reason) => {
    const runtime = getRuntime()
    if (runtime.autoEvolveEnabled !== true) return
    if (!agent || agent.session?.header?.origin === 'subagent') return
    if (reason?.kind !== 'completed') return
    const sessionId = agent.id
    const count = (turns.get(sessionId) ?? 0) + 1
    turns.set(sessionId, count)
    const interval = Math.max(1, Number(runtime.autoEvolveInterval ?? 1) || 1)
    if (count % interval !== 0) return
    const maxRuns = Math.max(1, Number(runtime.autoEvolveMaxPerSession ?? 20) || 20)
    if (Math.floor(count / interval) > maxRuns) return
    if (running.has(sessionId)) return
    running.add(sessionId)
    void (async () => {
      try {
        const result = await runOnce(agent)
        log({ sessionId, turn: count, ...result })
      } catch (error) {
        log({ sessionId, turn: count, outcome: 'error', reason: String(error?.message ?? error) })
      } finally {
        running.delete(sessionId)
      }
    })()
  }

  /** 按开关安装/卸载监听（与其它 controller 的 sync 语义一致）。 */
  const sync = () => {
    const wanted = getRuntime().autoEvolveEnabled === true
    if (wanted && disposer === null) {
      disposer = ctx.effect(() => ctx.on('agent/settled', onSettled))
    } else if (!wanted && disposer !== null) {
      disposer()
      disposer = null
    }
  }

  sync()

  return {
    sync,
    logPath,
    /** 只读状态（供 Web 配置面板/诊断）。 */
    status: () => ({
      enabled: getRuntime().autoEvolveEnabled === true,
      interval: Number(getRuntime().autoEvolveInterval ?? 1) || 1,
      minChars: Number(getRuntime().autoEvolveMinChars ?? 500) || 0,
      maxPerSession: Number(getRuntime().autoEvolveMaxPerSession ?? 20) || 20,
      provider: getRuntime().autoEvolveProvider ?? null,
      model: getRuntime().autoEvolveModel ?? null,
      runningSessions: running.size,
      logPath,
    }),
    /** 手动触发一次（诊断/命令用；仍受开关与门禁约束）。 */
    runNow: (agent) => runOnce(agent),
  }
}

/**
 * 解析 llm 服务。
 *
 * 隔离作用域的 `ctx.llm` 可能缺适配器（适配器注册在应用根），因此优先取根
 * 上下文上的 llm，再退回本作用域。这与 advisor 的解析顺序一致。
 *
 * @param {object} ctx - 任意插件上下文。
 * @returns {object | undefined} llm 服务。
 */
export function resolveLlm(ctx) {
  const root = ctx.get?.('root') ?? ctx[Symbol.for('cordis.root')]
  return root?.get?.('llm') ?? ctx.get?.('llm') ?? ctx.llm
}
