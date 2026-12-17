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

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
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
export const DEFAULT_USER_SIGNALS = [
  '不对', '不是这样', '别用', '不要用', '不要再', '改成', '改用', '应该是',
  '必须', '不能', '禁止', '以后', '下次', '记住', '约定', '规矩', '规范',
  '正确做法', '踩坑',
]

/** 窄口径用户信号（默认词表的正则形式；配置留空时生效）。 */
export const USER_SIGNAL = new RegExp(`(${DEFAULT_USER_SIGNALS.join('|')})`)

/**
 * 弱信号：只在**句首**才算数。
 *
 * 「注意」这类词在句中经常只是普通叙述（例如「绿 / 黄=注意 / 红=错误」），
 * 若任意位置命中，就会把用户的抱怨误当规矩写进 project 轨。
 */
export const USER_START_SIGNAL = /^(注意|记得|统一|请先|务必)/

/**
 * 内置默认信号词（Agent 侧）。只放「下结论」的词，绝不放 `问题`/`改`/`因为`
 * 这类通用词——它们在正常散文里到处都是，会把过程叙述当成教训。
 * @type {string[]}
 */
export const DEFAULT_ASSISTANT_SIGNALS = [
  '根因', '结论', '关键发现', '关键点', '关键是', '教训', '踩坑', '正确做法',
  '正确姿势', '必须', '不能', '注意', '以后要', '务必', '坑在', '只能', '唯一',
]

/** Agent 侧信号（默认词表的正则形式）。 */
export const ASSISTANT_SIGNAL = new RegExp(`(${DEFAULT_ASSISTANT_SIGNALS.join('|')})`)

/**
 * 「队列模式」用的**宽口径**信号：宁可多抓，交给人来删。
 *
 * 直接写入时精度优先（上面的窄口径）；一旦有人工审核这道闸，召回就比精度
 * 重要——漏掉的教训没人知道，多抓的看一眼就能删。
 */
export const DEFAULT_USER_SIGNALS_WIDE = [
  ...DEFAULT_USER_SIGNALS,
  '别', '不要', '应该', '正确', '坑', '问题在', '因为', '避免', '优先',
  '建议', '统一', '依赖', '版本', '只能', '务必',
]

/** 宽口径用户信号（默认词表的正则形式；队列模式用）。 */
export const USER_SIGNAL_WIDE = new RegExp(`(${DEFAULT_USER_SIGNALS_WIDE.join('|')})`)

/**
 * 内置**标记词**（marker）：这些词说明「我在这里明确总结了一条教训」，
 * 它们标记的不是教训内容本身，而是内容的**位置**。
 *
 * 与信号词的区别（这是用户反复反馈的核心）：
 * - 信号词：句子**含**这个词，才把**整句**当候选。像「必须」「不能」「结论」
 *   这种词在正常技术解释里到处都是 → 误报极高（self_strategy 实测 58 条，多数
 *   是表格片段与半句代码）。
 * - 标记词：抓到这个词**后面**的正文（「教训：用位置定位语义，列序一变就失效」），
 *   精度高得多；「反省/反思/踩坑」这类元词汇只有按标记处理才有意义——要求整句
 *   含「教训」二字，等于只能抓到「这是个教训」这种没有信息量的话。
 *
 * @type {string[]}
 */
export const DEFAULT_MARKERS = [
  '教训', '踩坑', '反省', '反思', '复盘', '经验', '结论', '根因',
  '关键发现', '正确做法', '注意', '记住', '规则', '约定',
]

/** 标记词之前只允许出现这些字符，才算「行首/列表项」位置。 */
const MARKER_LEAD = /^[\s>*_#\-–—•\d.)、]*$/

/** 标记词之后紧跟冒号（可带加粗符号），也算结构位置。 */
const MARKER_COLON = /^[\s*_]*[：:]/

/** 转义正则元字符：配置里的词是字面量，不是正则（写个 `(` 不能把正则搞坏）。 */
function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 由配置的词表构造信号正则。
 *
 * 词表来自设置界面（用户可改），所以按字面量转义后拼接。空表/非数组回退到
 * 内置默认；连默认都没有时用永不匹配的正则，避免空正则匹配一切。
 *
 * @param {unknown} words - 配置里的词数组。
 * @param {string[]} fallback - 内置默认词。
 * @returns {RegExp} 信号正则。
 */
export function buildSignalRegex(words, fallback) {
  const configured = Array.isArray(words)
    ? words.map((word) => String(word).trim()).filter((word) => word !== '')
    : []
  const base = Array.isArray(fallback) ? fallback : []
  // **替换**而不是合并：设置界面会把当前生效词表（含默认值）回填到输入框，
  // 用户看到的就是全量，删一个词就是真的删掉。合并语义下「删词」永远不会生效。
  const list = configured.length > 0 ? configured : base
  if (list.length === 0) return /(?!)/ // 永不匹配
  return new RegExp(`(${list.map(escapeRegExp).join('|')})`)
}

/** 明显不承载教训的句子开头（状态叙述、客套、请求、提问引子）。 */
const NOISE_PREFIX = /^(好的|好，|我来|我先|已经|现在|接下来|然后|另外|顺便|请问|是否|为什么|要不要|看起来|帮我|麻烦|请)/

/**
 * 请求/提问句：**永远**不是教训（与 wide 放宽无关）。
 *
 * 实测踩过的坑：用户侧宽口径放开噪声前缀后，self_strategy 会话里 12 条抓取
 * 有 8 条是「帮我分析出…」「好的依赖已安装到…」这类请求与状态陈述，被写成了
 * 项目规矩。请求是"要做什么"，不是"以后该怎么做"。
 */
const REQUEST_GUARD = /^(帮我|帮忙|麻烦|请|请问|能不能|可不可以|是否|要不要|是不是|为什么|如何|怎么)/

/**
 * 提问不是结论：句中出现问号，或结尾是「吗/呢」。
 *
 * 不限句末——「交易所和合约代码数据好像不对呀？…」这种问句中间就可能带问号，
 * 只看句末会把它们当成用户纠正（实测抓进 project 轨）。
 */
const QUESTION_TAIL = /[?？]|[吗呢]\s*$/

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
 * 取会话当前投影消息数（游标推进用）。
 * @param {object} agent - 当前 agent。
 * @returns {number} 消息条数；不可用时 0。
 */
export function messageCountOf(agent) {
  const session = agent?.session
  if (typeof session?.deriveMessages !== 'function') return 0
  try {
    const messages = session.deriveMessages()
    return Array.isArray(messages) ? messages.length : 0
  } catch {
    return 0
  }
}

/**
 * 从一个文本块里挑出最像「教训」的句子。
 *
 * @param {string} text - 可见文本。
 * @param {RegExp} signal - 句内任意位置命中即视为候选。
 * @param {number} limit - 最多返回几条。
 * @param {RegExp} [startSignal] - 只在句首命中的弱信号（可选，与 signal 取并集）。
 * @param {{minChars?: number, allowNoisePrefix?: boolean}} [options] - 队列模式
 *   放宽用：中文短纠正（「不对，别用扁平参数」）只有 9 个字，窄口径的 12 字
 *   下限和「另外/已经」开头一律丢弃会把它挡掉；有人工审核时可以放开。
 * @returns {string[]} 候选句子（已去重、已裁剪）。
 */
export function pickSentences(text, signal, limit = 1, startSignal = undefined, options = {}) {
  if (typeof text !== 'string' || text === '') return []
  const minChars = Math.max(4, options.minChars ?? 12)
  const allowNoisePrefix = options.allowNoisePrefix === true
  const picked = []
  const seen = new Set()
  for (const raw of text.split(/[。！!?\n]+/)) {
    const sentence = raw.replace(/\s+/g, ' ').trim()
      // 去掉「记住：」「以后：」这类指令壳，留下可复用的正文
      .replace(/^(记住|注意|以后|下次|规则|约定)\s*[:：]\s*/, '')
    if (sentence.length < minChars || sentence.length > 200) continue
    if (!allowNoisePrefix && NOISE_PREFIX.test(sentence)) continue
    // 请求/提问**无条件**排除：宽口径也不能把「帮我分析出…」当项目规矩
    // （self_strategy 实测 12 条抓取里 8 条栽在这里）。
    if (REQUEST_GUARD.test(sentence)) continue
    if (QUESTION_TAIL.test(sentence)) continue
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
 * 标记词提取：抓「标记词之后」的正文，而不是要求整句含某个词。
 *
 * 三种情形（都有真实样本支撑）：
 * 1. `教训：用位置定位语义，列序一变就失效` → 抓冒号后的正文；
 * 2. `教训：` 单独一行、正文在后续行（列表式）→ 收集后续最多 3 行；
 * 3. `这一轮的教训不是 CSS 知识，而是验证手段` → 标记在句中且其后无正文
 *    → 整句作为候选。
 *
 * @param {string} text - 可见文本。
 * @param {string[]} markers - 标记词表（空则用 {@link DEFAULT_MARKERS}）。
 * @param {{limit?: number, minChars?: number, maxChars?: number}} [options]
 * @returns {string[]} 候选（去重、去壳、限长）。
 */
export function extractMarkerLessons(text, markers, options = {}) {
  if (typeof text !== 'string' || text === '') return []
  const limit = Math.max(1, options.limit ?? 3)
  const minChars = Math.max(4, options.minChars ?? 8)
  const maxChars = options.maxChars ?? 240
  const words = (Array.isArray(markers) && markers.length > 0 ? markers : DEFAULT_MARKERS)
    .map((word) => String(word).trim())
    .filter((word) => word !== '')
  if (words.length === 0) return []
  const lines = text.split(/\r?\n/)
  const out = []
  const seen = new Set()
  const push = (candidate) => {
    const content = String(candidate)
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^[*_>•\-–—\s:：]+/, '')
      .replace(/[*_\s]+$/, '')
    if (content.length < minChars || content.length > maxChars) return
    // 表格行 / 标题 / 代码围栏不是教训（实测抓出过「逐条结论表 + 时序保护算例 |」）
    if (/^[|#`]/.test(content) || /[|]\s*$/.test(content) || (content.match(/\|/g) ?? []).length >= 2) return
    if (REQUEST_GUARD.test(content) || QUESTION_TAIL.test(content)) return
    const key = normalizeForCompare(content)
    if (key === '' || seen.has(key)) return
    seen.add(key)
    out.push(content)
  }
  for (let index = 0; index < lines.length; index += 1) {
    if (out.length >= limit) break
    const line = lines[index].trim()
    if (line === '') continue
    let hit = null
    for (const word of words) {
      const at = line.indexOf(word)
      if (at === -1) continue
      if (hit === null || at < hit.at) hit = { word, at }
    }
    if (hit === null) continue
    const before = line.slice(0, hit.at)
    const restRaw = line.slice(hit.at + hit.word.length)
    // **结构位置**才认：标记词前只有符号（行首/列表项/加粗），或标记后紧跟冒号。
    // 否则就是长句中间顺带提到「注意」「经验」——截出来的必然是碎片
    // （实测：「文档，逐条回应所有 [!CAUTION]」「）→ 记录高周期基线」）。
    const structural = MARKER_LEAD.test(before) || MARKER_COLON.test(restRaw)
    if (!structural) continue
    const rest = restRaw
      .replace(/^[\s*_>•\-–—]*[：:]\s*/, '')
      .replace(/^[*_\s]+/, '')
      // 只剥「是」：「结论是 X」→「X」。**不能**剥「为」——「为了省配额…」会被
      // 切成「了省配额…」（实测出现过这种断头片段）。
      .replace(/^是\s*/, '')
    if (rest.length >= minChars) {
      push(rest)
      continue
    }
    // 标记后没有正文（「教训：」独占一行）→ 收集后续行（列表式）
    const collected = []
    for (let next = index + 1; next < lines.length && collected.length < 3; next += 1) {
      const body = lines[next].trim()
      if (body === '') continue
      // 撞上另一个标记词 → 本段结束
      if (words.some((word) => body.startsWith(word))) break
      collected.push(body.replace(/^([-*•]|\d+[.)、])\s*/, ''))
      if (collected.join(' ').length >= minChars * 3) break
    }
    if (collected.length > 0) {
      push(collected.join(' '))
      continue
    }
    // 行首标记、其后无正文、后续也没有可收集的行 → 整句（去掉标记词本身）
    if (hit.at > 0) push(line)
  }
  return out
}

/**
 * 规则模式：不调用任何模型，直接从本轮可见文本里抽取教训。
 *
 * 优先级：用户纠正（{@link USER_SIGNAL}，写 `project`）高于助手结论
 * （{@link ASSISTANT_SIGNAL}，写 `daily`）；两者各最多 1 条。
 *
 * @param {{userText: string, assistantText: string}} parts - 拆分后的可见文本。
 * @param {{strategy?: 'marker' | 'signal' | 'hybrid', wide?: boolean, limit?: number,
 *   markers?: string[], userSignals?: string[], assistantSignals?: string[]}} [options]
 *   - `strategy`：`marker`（默认，只认显式标记，精度优先）/ `signal`（整句含信号词，
 *     召回高但噪声大）/ `hybrid`（两者合并，去重）；
 *   - `markers`：标记词表（空则用 {@link DEFAULT_MARKERS}）；
 *   - `wide`：仅在 `signal`/`hybrid` 下影响用户侧口径；
 *   - `userSignals`/`assistantSignals`：设置界面的信号词表（空则用内置默认）。
 * @returns {Array<{track: 'project' | 'daily', content: string, source: string}>}
 */
export function extractRuleLessons(parts, options = {}) {
  const wide = options.wide === true
  const strategy = options.strategy === 'signal'
    ? 'signal'
    : options.strategy === 'hybrid' ? 'hybrid' : 'marker'
  const limit = Math.max(1, options.limit ?? (wide ? 3 : 1))
  const markers = Array.isArray(options.markers) && options.markers.length > 0 ? options.markers : DEFAULT_MARKERS
  const userSignal = buildSignalRegex(
    options.userSignals,
    wide ? DEFAULT_USER_SIGNALS_WIDE : DEFAULT_USER_SIGNALS,
  )
  // Agent 侧**始终用窄口径**：`问题`、`改`、`因为`、`版本` 这类通用词在正常
  // 散文里到处都是，一旦纳入宽口径，就会把「pwsh 完全被阻断，这是沙箱 ACL
  // 问题」这种过程叙述当成教训（实测发生过）。
  const assistantSignal = buildSignalRegex(options.assistantSignals, DEFAULT_ASSISTANT_SIGNALS)
  const assistantLimit = wide ? 1 : limit
  const lessons = []
  // 放宽只给**用户侧**：中文纠正往往很短、口语化（「不对，别用扁平参数」9 个字，
  // 还常以「另外/已经」开头）。Agent 侧一旦放宽，就会把「现在处理…」「我来确认…」
  // 这种过程叙述当教训收进队列（实测发生过两条）。
  // 放宽只在「整句信号词」策略下用：marker 策略精度优先，不要把「好的…」
  // 「另外…」这类口语开场放进来。
  const userRelax = wide && strategy !== 'marker' ? { minChars: 8, allowNoisePrefix: true } : {}
  const userText = parts?.userText ?? ''
  const assistantText = parts?.assistantText ?? ''

  // 用户纠正：高价值且稀疏，任何策略都保留（窄口径 + 请求/提问过滤）。
  for (const content of pickSentences(userText, userSignal, limit, USER_START_SIGNAL, userRelax)) {
    lessons.push({ track: 'project', content, source: 'user' })
  }
  // 用户侧标记（「记住：…」「约定：…」）
  if (strategy === 'marker' || strategy === 'hybrid') {
    for (const content of extractMarkerLessons(userText, markers, { limit })) {
      lessons.push({ track: 'project', content, source: 'marker:user' })
    }
  }
  if (strategy === 'signal' || strategy === 'hybrid') {
    const assistantHits = pickSentences(assistantText, assistantSignal, assistantLimit)
    for (const content of assistantHits) lessons.push({ track: 'daily', content, source: 'assistant' })
  }
  // Agent 侧标记：marker 策略下**只**用标记（信号词在技术解释里误报太高）
  if (strategy === 'marker' || strategy === 'hybrid') {
    for (const content of extractMarkerLessons(assistantText, markers, { limit: assistantLimit })) {
      lessons.push({ track: 'daily', content, source: 'marker:assistant' })
    }
  }
  // 跨来源去重（同一句既可能被信号命中，也可能被标记命中）
  const unique = []
  const seen = new Set()
  for (const lesson of lessons) {
    const key = normalizeForCompare(lesson.content)
    if (key === '' || seen.has(key)) continue
    seen.add(key)
    unique.push(lesson)
  }
  return unique
}

/**
 * 「打包提炼」系统提示：把多条粗糙候选合并、去重、改写成自包含的一句话。
 *
 * 这是**用户手动触发**的一次批量调用（不是在每回合里偷偷烧 token），所以
 * 可以放开要求质量。
 */
export const REFINE_SYSTEM_PROMPT = [
  '你是「记忆整理器」。下面是一批待确认的候选教训，来自同一个人与 AI 的会话。',
  '',
  '请对每一条：',
  '1. 改写成**自包含**的一句话：脱离上下文也能读懂，不用「本次」「刚才」「这个会话」这类指代；',
  '2. 合并语义重复的条目（合并后删掉多余的那条，只在保留项里输出）；',
  '3. 删掉不构成通用经验的（纯任务进度、闲聊、一次性细节）；',
  '4. 保留原意，不要编造原文没有的内容；不要添加密钥或个人隐私。',
  '',
  '只输出 JSON，不要解释、不要代码块围栏：',
  '{"entries":[{"id":1,"content":"改写后的句子"}]}',
  'id 就是输入里的序号。若某条不该保留，**不要**在输出里出现它。',
  'content 不超过 120 字。',
].join('\n')

/**
 * 解析「打包提炼」返回的 JSON。
 * @param {string} text - 模型原始输出。
 * @returns {Array<{id: number, content: string}>} 有效的改写项。
 */
export function parseRefined(text) {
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
  const list = Array.isArray(parsed?.entries) ? parsed.entries : []
  const out = []
  for (const item of list) {
    const id = Number(item?.id)
    const content = String(item?.content ?? '').replace(/\s+/g, ' ').trim()
    if (!Number.isInteger(id) || id < 1) continue
    if (content.length < LESSON_MIN_CHARS || content.length > LESSON_MAX_CHARS) continue
    out.push({ id, content })
  }
  return out
}

/**
 * 手动「打包提炼」时的模型路由。
 *
 * HTTP 调用没有发起 agent，所以：显式配置 → 活跃会话继承 → 放弃（并让 UI
 * 明确提示去配置），绝不猜一个默认模型乱花配额。
 *
 * @param {object} ctx - 插件上下文。
 * @param {() => object} getRuntime - 实时运行时配置。
 * @returns {{provider: string, model: string} | null}
 */
export function resolveRefineRoute(ctx, getRuntime) {
  const runtime = getRuntime()
  const provider = typeof runtime.autoEvolveProvider === 'string' && runtime.autoEvolveProvider.trim() !== ''
    ? runtime.autoEvolveProvider.trim()
    : null
  const model = typeof runtime.autoEvolveModel === 'string' && runtime.autoEvolveModel.trim() !== ''
    ? runtime.autoEvolveModel.trim()
    : null
  if (provider !== null && model !== null) return { provider, model }
  if (provider !== null || model !== null) return null
  let live = []
  try {
    live = ctx.get?.('agents')?.list?.() ?? []
  } catch {
    live = []
  }
  for (const agent of live) {
    const inheritedProvider = agent?.options?.provider
    const inheritedModel = agent?.options?.model
    if (typeof inheritedProvider === 'string' && inheritedProvider !== ''
      && typeof inheritedModel === 'string' && inheritedModel !== '') {
      return { provider: inheritedProvider, model: inheritedModel }
    }
  }
  return null
}

/**
 * 把选中的待确认候选打包成**一次**模型调用，改写成自包含的教训，写回队列。
 *
 * 改写后条目仍是「待确认」状态（`refined: true`），用户可以复用/删除再采纳——
 * 提炼不等于采纳。
 *
 * @param {object} ctx - 插件上下文。
 * @param {{queue: object, getRuntime: () => object, indices?: number[]}} deps
 *   `indices` 是 1 基序号；省略则提炼全部。
 * @returns {Promise<{ok: boolean, refined: number, failed: number, message: string}>}
 */
export async function refinePendingSuggestions(ctx, { queue, getRuntime, indices }) {
  const entries = queue.read()
  const wanted = Array.isArray(indices) && indices.length > 0 ? indices : entries.map((_, index) => index + 1)
  const picked = []
  for (const number of wanted) {
    const entry = entries[number - 1]
    if (entry !== undefined) picked.push({ number, entry })
  }
  if (picked.length === 0) return { ok: false, refined: 0, failed: 0, message: '没有取到可提炼的待确认条目' }
  const route = resolveRefineRoute(ctx, getRuntime)
  if (route === null) {
    return {
      ok: false,
      refined: 0,
      failed: picked.length,
      message: '未配置提炼模型：请在设置里指定 autoEvolveProvider / autoEvolveModel（两者需同时填写）',
    }
  }
  const llm = resolveLlm(ctx)
  if (!llm || typeof llm.stream !== 'function') {
    return { ok: false, refined: 0, failed: picked.length, message: '没有可用的 llm 服务' }
  }
  const listing = picked.map((item, index) => `${index + 1}. [${item.entry.target}] ${item.entry.content}`).join('\n')
  let text = ''
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Math.max(5000, Number(getRuntime().autoEvolveTimeoutMs ?? 60000) || 60000))
  try {
    const stream = llm.stream({
      provider: route.provider,
      model: route.model,
      system: REFINE_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: listing }],
      maxTokens: 1200,
      signal: controller.signal,
    })
    for await (const chunk of stream) {
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
    }
  } catch (error) {
    return { ok: false, refined: 0, failed: picked.length, message: `提炼调用失败：${error?.message ?? String(error)}` }
  } finally {
    clearTimeout(timer)
  }
  const refinedItems = parseRefined(text)
  if (refinedItems.length === 0) {
    return { ok: false, refined: 0, failed: picked.length, message: '提炼结果无法解析（模型没有返回约定的 JSON）' }
  }
  /** 提炼输出的 id 是本批次的 1 基序号，映射回队列里的真实序号。 */
  const localToQueue = new Map(picked.map((item, index) => [index + 1, item.number]))
  let refined = 0
  queue.mutate((current) => {
    for (const item of refinedItems) {
      const queueNumber = localToQueue.get(item.id)
      if (queueNumber === undefined) continue
      const slot = current[queueNumber - 1]
      if (slot === undefined) continue
      slot.content = item.content
      slot.refined = true
      refined += 1
    }
    return refined
  })
  return {
    ok: refined > 0,
    refined,
    failed: picked.length - refined,
    message: refined > 0
      ? `已提炼 ${refined} 条（仍是待确认状态，请复核后再采纳）`
      : '没有条目被改写',
  }
}

/**
 * 创建教训自动进化控制器。
 *
 * @param {object} ctx - 插件上下文（cordis）。
 * @param {object} deps - 依赖。
 * @param {object} deps.config - 解析后的配置（需要 `memoryDir`）。
 * @param {() => object} deps.getRuntime - 读取实时运行时配置。
 * @param {{entriesOf: Function}} deps.store - MemoryStore（去重只读快照）。
 * @param {object} [deps.queue] - SuggestionQueue（`queue` 模式写这里，等人工审核）。
 * @param {Function} [deps.enqueue] - `enqueueSuggestion`（带去重/累计命中）。
 * @returns {{sync: Function, status: Function, logPath: string}} 控制器。
 */
export function createAutoEvolveController(ctx, { config, getRuntime, store, queue, enqueue }) {
  const logPath = join(config.memoryDir ?? '.', 'evolve-lessons.jsonl')
  /** 游标持久化文件：插件重载后不能把「读过哪」忘了。 */
  const cursorPath = join(config.memoryDir ?? '.', 'evolve-cursors.json')
  /** 首次见到某会话时，历史超过这个条数就直接跳过，避免重扫整段会话。 */
  const BACKLOG_SKIP = 200
  /** 每个会话已完成的可评估回合数。 */
  const turns = new Map()
  /**
   * 每个会话已扫描到的 deriveMessages 下标（只扫新增消息）。
   *
   * ⚠️ 必须落盘：只放内存的话，插件每次重载都会归零，于是又从整段历史里
   * 重新命中同一条旧结论（实测反复捞到第 2 轮的过时发现）。
   */
  const cursors = (() => {
    try {
      const parsed = JSON.parse(readFileSync(cursorPath, 'utf8'))
      return new Map(Object.entries(parsed).filter(([, value]) => Number.isInteger(value) && value >= 0))
    } catch {
      return new Map()
    }
  })()

  /** 落盘游标；失败只当这次没记住，不影响主流程。 */
  const saveCursors = () => {
    try {
      mkdirSync(dirname(cursorPath), { recursive: true })
      writeFileSync(cursorPath, JSON.stringify(Object.fromEntries(cursors), null, 0))
    } catch {
      /* 诊断/优化用，不是功能依赖 */
    }
  }

  /**
   * 取某会话的起始扫描位置。
   * 从未见过该会话时：历史太长就直接跳到末尾（旧回合已经在功能上线前过去了，
   * 重扫只会把过时结论再捞一遍）；短会话从头开始。
   */
  const cursorFor = (sessionId, total) => {
    if (cursors.has(sessionId)) return cursors.get(sessionId)
    return total > BACKLOG_SKIP ? total : 0
  }

  /** 解析生效模式：queue（进待确认队列）/ llm（额外调用）/ rules（直接写），默认 rules。 */
  const resolveMode = () => {
    const raw = getRuntime().autoEvolveMode
    return raw === 'llm' ? 'llm' : raw === 'queue' ? 'queue' : 'rules'
  }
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
    const mode = resolveMode()
    if (mode === 'queue') {
      const sessionId = agent?.id ?? ''
      const previous = cursorFor(sessionId, messageCountOf(agent))
      const parts = splitVisibleText(agent, previous)
      cursors.set(sessionId, parts.total)
      saveCursors()
      if (parts.userText === '' && parts.assistantText === '') {
        return { outcome: 'no-new-messages', mode, scannedFrom: parts.scannedFrom, total: parts.total }
      }
      if (!queue || typeof enqueue !== 'function') return { outcome: 'no-queue', mode }
      // 宽口径 + 多条：有人工审核兜底，宁可多抓。
      const candidates = extractRuleLessons(parts, {
        strategy: runtime.autoEvolveStrategy,
        wide: true,
        limit: 3,
        markers: runtime.autoEvolveMarkers,
        userSignals: runtime.autoEvolveUserSignals,
        assistantSignals: runtime.autoEvolveAssistantSignals,
      })
      if (candidates.length === 0) return { outcome: 'no-lesson', mode, scannedFrom: parts.scannedFrom }
      const queued = []
      for (const lesson of candidates) {
        if (isDuplicateLesson(store, agent, lesson)) continue
        const result = enqueue(queue, lesson.track, lesson.content, '自动进化候选（规则提取，待你确认）', agent)
        if (result?.ok !== false) queued.push(lesson)
      }
      // 以队列实际行数为准记日志：只记「我调了几次 enqueue」会和文件内容脱节
      // （实测出现过日志 count=4、文件只有 2 行的情况，事后无从对账）。
      let queueSize = null
      try {
        queueSize = queue.read().length
      } catch {
        queueSize = null
      }
      return queued.length > 0
        ? { outcome: 'queued', mode, count: queued.length, queueSize, strategy: runtime.autoEvolveStrategy ?? 'marker', lessons: queued }
        : { outcome: 'all-duplicate', mode, count: candidates.length }
    }
    if (mode === 'rules') {
      const sessionId = agent?.id ?? ''
      const previous = cursorFor(sessionId, messageCountOf(agent))
      const parts = splitVisibleText(agent, previous)
      // 扫完就推进游标：否则每轮都会重新命中历史里第一条教训，新回合的反而
      // 永远轮不到（首轮实测就这样把第 1 轮的内容写进了 project）。
      cursors.set(sessionId, parts.total)
      saveCursors()
      if (parts.userText === '' && parts.assistantText === '') {
        return { outcome: 'no-new-messages', mode, scannedFrom: parts.scannedFrom, total: parts.total }
      }
      const candidates = extractRuleLessons(parts, {
        strategy: runtime.autoEvolveStrategy,
        markers: runtime.autoEvolveMarkers,
        userSignals: runtime.autoEvolveUserSignals,
        assistantSignals: runtime.autoEvolveAssistantSignals,
      })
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
      mode: resolveMode(),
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
