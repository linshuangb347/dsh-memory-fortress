/**
 * extract-engine.js — 自动实体提取引擎
 * 纯规则引擎，零 Token 消耗，从对话文本中识别 TASK/SKILL/EVENT。
 * 触发时机：每轮对话结束后，由 host.js 调用 extractAndRecord()。
 */
import { randomUUID } from 'node:crypto'

// 提取规则：关键词 → 实体类型
const RULES = [
  // TASK patterns
  { pattern: /(?:任务|要做|需要做|目标|实现|完成|修复|构建|创建|开发|部署|测试|迁移|重构|优化|配置|安装|升级)\s*[:：]\s*(.+)/g, type: 'TASK', group: 1 },
  { pattern: /(?:记住|记录一下|写个|建个|做个)\s*(.+)/g, type: 'TASK', group: 1 },
  { pattern: /(?:步骤|流程|方案|计划)\s*[:：]\s*(.+)/g, type: 'TASK', group: 1 },
  // SKILL patterns
  { pattern: /(?:技能|方法|技巧|经验|教训|踩坑|最佳实践|skill)\s*[:：]\s*(.+)/g, type: 'SKILL', group: 1 },
  { pattern: /(?:学到了|发现|摸索出|总结出|经验是)\s*(.+)/g, type: 'SKILL', group: 1 },
  // EVENT patterns
  { pattern: /(?:报错|错误|失败|异常|bug|崩溃|超时|拒绝|冲突)\s*[:：]\s*(.+)/g, type: 'EVENT', group: 1 },
  { pattern: /(?:问题|现象|根因|原因)\s*[:：]\s*(.+)/g, type: 'EVENT', group: 1 },
  { pattern: /(?:出现了|发生了|触发了)\s*(.+)/g, type: 'EVENT', group: 1 },
]

// 关系提取规则
const REL_RULES = [
  { pattern: /(?:解决了|修复了|fix|resolve)\s+(.+?)(?:\s+via\s+|\s+by\s+|\s+用\s+|\s+通过\s+)(.+)/g, from: 1, to: 2, type: 'SOLVED_BY' },
  { pattern: /(?:使用|用了|调用|参考)\s+(.+?)\s+(?:解决|完成|实现)\s+(.+)/g, from: 2, to: 1, type: 'USED_SKILL' },
  { pattern: /(?:替代|修正|取代|覆盖)\s+(.+?)\s+(?:用|为|的)\s*(.+)/g, from: 1, to: 2, type: 'PATCHES' },
  { pattern: /(?:依赖|需要|前提)\s+(.+?)\s+(?:才能|方可|之后)\s+(.+)/g, from: 2, to: 1, type: 'REQUIRES' },
  { pattern: /(?:冲突|矛盾|不兼容)\s+(.+?)\s+(?:和|与|vs)\s+(.+)/g, from: 1, to: 2, type: 'CONFLICTS_WITH' },
]

/**
 * Extract entities from text.
 * @param {string} text - conversation text to scan
 * @returns {Array<{type: string, name: string, content: string}>}
 */
export function extractEntities(text) {
  if (!text || typeof text !== 'string') return []
  const seen = new Set()
  const results = []
  for (const rule of RULES) {
    rule.pattern.lastIndex = 0
    let match
    while ((match = rule.pattern.exec(text)) !== null) {
      const name = (match[rule.group] || '').trim().slice(0, 80)
      if (!name || seen.has(name)) continue
      seen.add(name)
      results.push({ type: rule.type, name, content: match[0].trim().slice(0, 500) })
    }
  }
  return results
}

/**
 * Extract relationships between entities.
 * @param {string} text - conversation text to scan
 * @returns {Array<{from: string, to: string, type: string}>}
 */
export function extractRelations(text) {
  if (!text || typeof text !== 'string') return []
  const results = []
  for (const rule of REL_RULES) {
    rule.pattern.lastIndex = 0
    let match
    while ((match = rule.pattern.exec(text)) !== null) {
      const from = (match[rule.from] || '').trim().slice(0, 80)
      const to = (match[rule.to] || '').trim().slice(0, 80)
      if (!from || !to) continue
      results.push({ from, to, type: rule.type })
    }
  }
  return results
}

/**
 * Extract entities and record them to graph.db via gm_record tool.
 * @param {string} text - conversation text
 * @param {object} tools - ctx.tools service
 * @returns {Promise<{entities: number, relations: number}>}
 */
export async function extractAndRecord(text, tools) {
  if (!tools) return { entities: 0, relations: 0 }
  const gm = tools.get('gm_record')
  if (!gm) return { entities: 0, relations: 0 }

  const entities = extractEntities(text)
  let entityCount = 0
  for (const e of entities) {
    try {
      const id = randomUUID()
      if (!(await recordOne(tools, id, { type: e.type, name: e.name, content: e.content }))) continue
      entityCount++
    } catch (_) {}
  }

  const relations = extractRelations(text)
  let relCount = 0
  for (const r of relations) {
    try {
      const id = randomUUID()
      const ok = await recordOne(tools, id, {
        type: 'EVENT', name: r.from + '→' + r.to, content: r.type, relation: r.to, relationType: r.type,
      })
      if (!ok) continue
      relCount++
    } catch (_) {}
  }

  return { entities: entityCount, relations: relCount }
}

/**
 * Record one entity through the `gm_record` tool.
 *
 * `ctx.tools.execute` takes a **batch** (`ToolBatchInput`): a `calls` array of
 * `ToolCallBlock`s plus a signal. Passing the flat single-call shape silently
 * fails, which is why on-demand extraction reported "0 个实体" while the regex
 * had matched.
 *
 * @param {object} tools - the `ctx.tools` service.
 * @param {string} id - the call id.
 * @param {object} args - `gm_record` arguments.
 * @returns {Promise<boolean>} whether the call succeeded.
 */
async function recordOne(tools, id, args) {
  const batch = await tools.execute({
    calls: [{ type: 'tool-call', id, name: 'gm_record', arguments: JSON.stringify(args) }],
    signal: AbortSignal.timeout(5000),
  })
  const first = batch?.results?.[0]
  return first?.isError !== true && first?.result?.isError !== true
}
