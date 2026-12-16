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
import {
  isVisibleUserMessage,
  messageVisibleText,
  renderVisibleSurface,
} from './advisor/visible-surface.js'

/** 送给模型的转录长度上限（字符）。 */
export const MAX_TRANSCRIPT_CHARS = 12000

/** 单次最多写入的教训条数（宁少勿多，防止把闲聊灌进记忆）。 */
export const MAX_LESSONS = 3

/** 条目最短/最长长度（字符），越界的丢弃。 */
export const LESSON_MIN_CHARS = 10
export const LESSON_MAX_CHARS = 240

/**
 * 「规则模式」的判据（零额外 LLM 调用）。
 *
 * 只认两类高信号句：
 * - 用户**纠正/立规矩**（"不对""别用""以后""必须""注意""约定"…）——这类
 *   信息价值最高，写入 `project`；
 * - 助手**明确下结论**（"根因""结论""关键是""正确做法""坑在"…）——写入
 *   `daily`，不注入上下文，污染风险最低。
 *
 * 规则法精度低于模型提炼，所以配套三条硬约束：每回合最多各 1 条、长度
 * 12–200 字符、明显是提问或状态叙述的句子一律丢弃。
 */
export const USER_SIGNAL = /(不对|不是这样|别用|不要用|不要再|改成|改用|应该是|必须|不能|禁止|以后|下次|记住|约定|规矩|规范|正确做法|踩坑)/

/**
 * 弱信号：只在**句首**才算数。
 *
 * 「注意」这类词在句中经常只是普通叙述（例如「绿 / 黄=注意 / 红=错误」），
 * 若任意位置命中，就会把用户的抱怨误当规矩写进 project 轨。
 */
export const USER_START_SIGNAL = /^(注意|记得|统一|请先|务必)/
export const ASSISTANT_SIGNAL = /(根因|结论|关键是|教训|踩坑|正确做法|正确姿势|必须|不能|注意|以后要|务必|坑在|只能|唯一)/

/** 明显不承载教训的句子开头（状态叙述、客套、请求、提问引子）。 */
const NOISE_PREFIX = /^(好的|好，|我来|我先|已经|现在|接下来|然后|另外|顺便|请问|是否|为什么|要不要|看起来|帮我|麻烦|请)/

/**
 * 提问/请求一律不算教训。
 *
 * 实测踩过的坑：用户问「这个记忆插件**能不能改成**……让 llm 总结教训」，
 * 其中「改成」命中了强信号，于是把一句需求当成了项目规矩写进 project 轨。
 * 提问是要提要求，不是既定事实，必须挡在门外。
 */
const QUESTION_GUARD = /(能不能|可不可以|是否可以|是否需要|要不要|会不会|有没有|为什么|为何|怎么办|如何|吗\s*$)/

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
 * 把一轮会话的可见文本拆成「用户说的」和「Agent 说的」两部分。
 *
 * 复用 advisor 的可见表面判定：只有用户真实输入与 Agent 文本进入，思考
 * 过程、工具参数、工具结果、注入消息全部排除。
 *
 * @param {object} agent - 当前 agent。
 * @param {number} [since] - 起始下标（只扫描这之后的新消息）；越界（会话被重写/压缩）时自动回退全量。
 * @returns {{userText: string, assistantText: string, total: number, scannedFrom: number, rewritten: boolean}}
 */
export function splitVisibleText(agent, since = 0) {
  const session = agent?.session
  const messages = typeof session?.deriveMessages === 'function' ? session.deriveMessages() : []
  const userParts = []
  const assistantParts = []
  const list = Array.isArray(messages) ? messages : []
  const rewritten = Number.isFinite(since) && since > list.length
  const from = rewritten ? 0 : Math.max(0, Number.isFinite(since) ? since : 0)
  if (Array.isArray(messages)) {
    for (const message of list.slice(from)) {
      let rendered
      try {
        rendered = messageVisibleText(message)
      } catch {
        continue
      }
      if (rendered === null) continue
      if (isVisibleUserMessage(message)) userParts.push(rendered.text)
      else assistantParts.push(rendered.text)
    }
  }
  return {
    userText: userParts.join('\n'),
    assistantText: assistantParts.join('\n'),
    total: list.length,
    scannedFrom: from,
    rewritten,
  }
}

/**
 * 从一个文本块里挑出最像「教训」的句子。
 *
 * @param {string} text - 可见文本。
 * @param {RegExp} signal - 句内任意位置命中即视为候选。
 * @param {number} limit - 最多返回几条。
 * @param {RegExp} [startSignal] - 只在句首命中的弱信号（可选，与 signal 取并集）。
 * @returns {string[]} 候选句子（已去重、已裁剪）。
 */
export function pickSentences(text, signal, limit = 1, startSignal = undefined) {
  if (typeof text !== 'string' || text === '') return []
  const picked = []
  const seen = new Set()
  for (const raw of text.split(/[。！!?\n]+/)) {
    const sentence = raw.replace(/\s+/g, ' ').trim()
      // 去掉「记住：」「以后：」这类指令壳，留下可复用的正文
      .replace(/^(记住|注意|以后|下次|规则|约定)\s*[:：]\s*/, '')
    if (sentence.length < 12 || sentence.length > 200) continue
    if (NOISE_PREFIX.test(sentence)) continue
    if (QUESTION_GUARD.test(sentence)) continue
    if (!signal.test(sentence) && !(startSignal !== undefined && startSignal.test(sentence))) continue
    const key = normalizeForCompare(sentence)
    if (key === '' || seen.has(key)) continue
    seen.add(key)
    picked.push(sentence)
    if (picked.length >= limit) break
  }
  return picked
}

/**
 * 规则模式：不调用任何模型，直接从本轮可见文本里抽取教训。
 *
 * 优先级：用户纠正（{@link USER_SIGNAL}，写 `project`）高于助手结论
 * （{@link ASSISTANT_SIGNAL}，写 `daily`）；两者各最多 1 条。
 *
 * @param {{userText: string, assistantText: string}} parts - 拆分后的可见文本。
 * @returns {Array<{track: 'project' | 'daily', content: string, source: string}>}
 */
export function extractRuleLessons(parts) {
  const lessons = []
  const userHits = pickSentences(parts?.userText ?? '', USER_SIGNAL, 1, USER_START_SIGNAL)
  for (const content of userHits) lessons.push({ track: 'project', content, source: 'user' })
  const assistantHits = pickSentences(parts?.assistantText ?? '', ASSISTANT_SIGNAL, 1)
  for (const content of assistantHits) lessons.push({ track: 'daily', content, source: 'assistant' })
  return lessons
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
  /** 每个会话已扫描到的 deriveMessages 下标（规则模式只扫新增消息）。 */
  const cursors = new Map()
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

  /**
   * 一个回合结束后的完整流程：取可见文本 → 提炼（规则/模型）→ 去重 → 写入。
   *
   * `rules` 模式完全不调用模型（零额外成本）；`llm` 模式才发一次提炼请求。
   */
  const runOnce = async (agent) => {
    const runtime = getRuntime()
    const mode = runtime.autoEvolveMode === 'llm' ? 'llm' : 'rules'
    if (mode === 'rules') {
      const sessionId = agent?.id ?? ''
      const previous = cursors.get(sessionId) ?? 0
      const parts = splitVisibleText(agent, previous)
      // 扫完就推进游标：否则每轮都会重新命中历史里第一条教训，新回合的反而
      // 永远轮不到（首轮实测就这样把第 1 轮的内容写进了 project）。
      cursors.set(sessionId, parts.total)
      if (parts.userText === '' && parts.assistantText === '') {
        return { outcome: 'no-new-messages', mode, scannedFrom: parts.scannedFrom, total: parts.total }
      }
      const candidates = extractRuleLessons(parts)
      if (candidates.length === 0) return { outcome: 'no-lesson', mode, scannedFrom: parts.scannedFrom }
      const freshRules = candidates.filter((lesson) => !isDuplicateLesson(store, agent, lesson))
      if (freshRules.length === 0) return { outcome: 'all-duplicate', mode, count: candidates.length }
      const ruleWrite = await writeLessons(agent, freshRules)
      return ruleWrite.ok
        ? { outcome: 'written', mode, lessons: freshRules }
        : { outcome: 'write-failed', mode, reason: ruleWrite.reason, lessons: freshRules }
    }
    const transcript = transcriptOf(agent)
    if (transcript === null) return { outcome: 'no-transcript', mode }
    const minChars = Number(runtime.autoEvolveMinChars ?? 500) || 0
    if (transcript.charCount < minChars) return { outcome: 'too-short', mode, charCount: transcript.charCount }
    const route = routeFor(agent)
    if (route === null) return { outcome: 'no-route', mode }
    const controller = new AbortController()
    const timeoutMs = Math.max(5000, Number(getRuntime().autoEvolveTimeoutMs ?? 60000) || 60000)
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    let answer
    try {
      answer = await askModel(route, transcript.text, controller.signal)
    } finally {
      clearTimeout(timer)
    }
    if (!answer.ok) return { outcome: 'no-answer', mode, reason: answer.reason, route }
    const candidates = parseLessons(answer.text)
    if (candidates.length === 0) return { outcome: 'no-lesson', mode }
    const fresh = candidates.filter((lesson) => !isDuplicateLesson(store, agent, lesson))
    if (fresh.length === 0) return { outcome: 'all-duplicate', mode, count: candidates.length }
    const write = await writeLessons(agent, fresh)
    return write.ok
      ? { outcome: 'written', mode, lessons: fresh, route }
      : { outcome: 'write-failed', mode, reason: write.reason, lessons: fresh }
  }

  /**
   * `agent/turn-stopping` 监听器（fire-and-forget，绝不阻塞回合关闭）。
   *
   * ⚠️ 0.3.0-rc.2 里 `agent/settled` 已不存在（这就是本功能首版装了却从不
   * 触发的原因），现役事件是 serial 的 `agent/turn-stopping`，payload 为
   * `{ agent, turn, signal }`——不是 `(agent, turn, reason)`。
   */
  const onTurnStopping = (payload) => {
    const runtime = getRuntime()
    if (runtime.autoEvolveEnabled !== true) return
    const agent = payload?.agent
    if (!agent || agent.session?.header?.origin === 'subagent') return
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
      disposer = ctx.effect(() => ctx.on('agent/turn-stopping', onTurnStopping))
      // 安装即记一行：事件名写错时监听器会静默失效（0.3.0-rc.2 的
      // `agent/settled` 就是这样），有这行才能区分「没装上」和「没命中」。
      log({ outcome: 'installed', event: 'agent/turn-stopping', mode: getRuntime().autoEvolveMode ?? 'rules' })
    } else if (!wanted && disposer !== null) {
      disposer()
      disposer = null
      log({ outcome: 'uninstalled' })
    }
  }

  sync()

  return {
    sync,
    logPath,
    /** 只读状态（供 Web 配置面板/诊断）。 */
    status: () => ({
      enabled: getRuntime().autoEvolveEnabled === true,
      mode: getRuntime().autoEvolveMode === 'llm' ? 'llm' : 'rules',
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
