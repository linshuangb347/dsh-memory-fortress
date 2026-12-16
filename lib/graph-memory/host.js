/**
 * graph-memory-rebuilt — Cordis plugin for graph.db
 * Prefers better-sqlite3; falls back to the Node built-in node:sqlite.
 * Creates the directory and schema on first open, so a cold start works.
 * Tools: gm_status, gm_stats, gm_search, gm_record
 *
 * Output format: memory tool style
 *   execute returns { ok, message }
 *   output.render: (_args, value) => [{ type: 'text', text: value.message }]
 */
import { mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'

const require = createRequire(import.meta.url)

const DB_PATH = join(homedir(), '.dsh', 'graph-memory', 'graph-memory.db')

export const name = 'graph-memory-rebuilt'
export const inject = ['tools']

let db = null
let driver = 'none'

/** Tables the gm_* tools read and write; created on first open. */
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS gm_nodes (
     id              TEXT PRIMARY KEY,
     type            TEXT NOT NULL,
     name            TEXT NOT NULL,
     description     TEXT NOT NULL DEFAULT '',
     content         TEXT NOT NULL DEFAULT '',
     status          TEXT NOT NULL DEFAULT 'active',
     validated_count INTEGER NOT NULL DEFAULT 0,
     pagerank        REAL NOT NULL DEFAULT 0,
     created_at      INTEGER NOT NULL,
     updated_at      INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS gm_edges (
     id         TEXT PRIMARY KEY,
     from_id    TEXT NOT NULL,
     to_id      TEXT NOT NULL,
     type       TEXT NOT NULL,
     session_id TEXT NOT NULL DEFAULT '',
     created_at INTEGER NOT NULL
   )`,
  'CREATE INDEX IF NOT EXISTS gm_nodes_name ON gm_nodes (name)',
  'CREATE INDEX IF NOT EXISTS gm_nodes_type ON gm_nodes (type)',
  'CREATE INDEX IF NOT EXISTS gm_edges_from ON gm_edges (from_id)',
  'CREATE INDEX IF NOT EXISTS gm_edges_to ON gm_edges (to_id)',
]

const textRender = (_args, value) => [{ type: 'text', text: value.message }]
const textOut = { schema: { type:'object', additionalProperties:false, properties:{ ok:{ type:'boolean' }, message:{ type:'string' } }, required:['ok','message'] }, render: textRender }

/**
 * Open the graph database with a better-sqlite3-compatible surface.
 *
 * A `link:` installation never runs this package's install step, so the
 * declared native dependency is usually absent; `node:sqlite` ships with the
 * DSH runtime and supports the same prepared-statement calls plus FTS5.
 *
 * @returns {{ driver: string, prepare: Function, exec: Function, close: Function }}
 */
function openDatabase() {
  try {
    const Database = require('better-sqlite3')
    const handle = new Database(DB_PATH)
    handle.pragma('journal_mode = WAL')
    return {
      driver: 'better-sqlite3',
      prepare: (sql) => handle.prepare(sql),
      exec: (sql) => handle.exec(sql),
      close: () => handle.close(),
    }
  } catch (e) {
    console.warn(`[graph-memory-rebuilt] better-sqlite3 unavailable (${e.message}); using node:sqlite`)
  }
  const { DatabaseSync } = require('node:sqlite')
  const handle = new DatabaseSync(DB_PATH)
  handle.exec('PRAGMA journal_mode = WAL')
  return {
    driver: 'node:sqlite',
    prepare: (sql) => handle.prepare(sql),
    exec: (sql) => handle.exec(sql),
    close: () => handle.close(),
  }
}

function openDb() {
  if (db) return db
  try {
    mkdirSync(dirname(DB_PATH), { recursive: true })
    db = openDatabase()
    for (const statement of SCHEMA) db.exec(statement)
    driver = db.driver
    return db
  } catch (e) {
    console.error('[graph-memory-rebuilt] DB init failed:', e.message)
    db = null
    return null
  }
}

function getStats() {
  if (!db) return null
  const n = db.prepare('SELECT COUNT(*) as c FROM gm_nodes').get().c || 0
  const e = db.prepare('SELECT COUNT(*) as c FROM gm_edges').get().c || 0
  return { nodes: n, edges: e }
}

export function apply(ctx) {
  openDb()

  ctx.tools.register({
    name: 'gm_status',
    description: '查看知识图谱记忆插件状态',
    parameters: { type: 'object', properties: {} },
    output: textOut,
    execute: async () => {
      const d = openDb()
      if (!d) return { ok: false, message: 'Graph Memory: OFFLINE' }
      const s = getStats()
      return { ok: true, message: `Graph Memory active (rebuilt)\nStore: ${DB_PATH}\nDriver: ${driver}\nNodes: ${s.nodes}\nEdges: ${s.edges}` }
    }
  })

  ctx.tools.register({
    name: 'gm_stats',
    description: '查看知识图谱统计信息',
    parameters: { type: 'object', properties: {} },
    output: textOut,
    execute: async () => {
      const d = openDb()
      if (!d) return { ok: false, message: 'db not available' }
      const s = getStats()
      const types = d.prepare('SELECT type, COUNT(*) as c FROM gm_nodes GROUP BY type').all()
      const nodeTypes = {}; types.forEach(r => { nodeTypes[r.type] = r.c })
      const etypes = d.prepare('SELECT type, COUNT(*) as c FROM gm_edges GROUP BY type').all()
      const edgeTypes = {}; etypes.forEach(r => { edgeTypes[r.type] = r.c })
      return { ok: true, message: JSON.stringify({ nodes: s.nodes, edges: s.edges, nodeTypes, edgeTypes }) }
    }
  })

  ctx.tools.register({
    name: 'gm_search',
    description: '搜索知识图谱中的节点（按名称/描述/内容模糊匹配，按 PageRank 排序）',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索关键词' },
        limit: { type: 'number', description: '最多返回条数（默认 5）' }
      },
      required: ['query']
    },
    output: textOut,
    execute: async (args) => {
      const d = openDb()
      if (!d) return { ok: false, message: 'Database not available' }
      const q = `%${args.query}%`
      const limit = args.limit || 5
      const results = d.prepare('SELECT id, type, name, description, pagerank FROM gm_nodes WHERE name LIKE ? OR description LIKE ? OR content LIKE ? ORDER BY pagerank DESC LIMIT ?').all(q, q, q, limit)
      if (results.length === 0) return { ok: true, message: 'No results for: ' + args.query }
      return { ok: true, message: results.map(r => `[${r.type}] ${r.name} (pr:${(r.pagerank||0).toFixed(3)})\n  ${r.description || ''}`).join('\n\n') }
    }
  })

  ctx.tools.register({
    name: 'gm_record',
    description: '手动记录知识到图谱（TASK/SKILL/EVENT）',
    parameters: {
      type: 'object',
      properties: {
        type: { type: 'string', description: '类型：TASK / SKILL / EVENT', enum: ['TASK', 'SKILL', 'EVENT'] },
        name: { type: 'string', description: '名称' },
        content: { type: 'string', description: '内容描述' },
        relation: { type: 'string', description: '可选：关联到已有节点的名称' },
        relationType: { type: 'string', description: '关系类型：SOLVED_BY / USED_SKILL / PATCHES / REQUIRES / CONFLICTS_WITH' }
      },
      required: ['type', 'name', 'content']
    },
    output: textOut,
    execute: async (args) => {
      const d = openDb()
      if (!d) return { ok: false, message: 'Database not available' }
      const id = randomUUID()
      const now = Date.now()
      d.prepare('INSERT INTO gm_nodes (id, type, name, description, content, status, validated_count, pagerank, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, args.type, args.name, (args.content||'').slice(0,200), args.content||'', 'active', 1, 0.1, now, now)
      let msg = `Recorded [${args.type}] ${args.name} (id: ${id.slice(0,8)})`
      if (args.relation && args.relationType) {
        const rel = d.prepare('SELECT id FROM gm_nodes WHERE name = ? LIMIT 1').get(args.relation)
        if (rel) {
          d.prepare('INSERT INTO gm_edges (id, from_id, to_id, type, session_id, created_at) VALUES (?, ?, ?, ?, ?, ?)')
            .run(randomUUID(), id, rel.id, args.relationType, '', now)
          msg += `\nLinked to ${args.relation} via ${args.relationType}`
        }
      }
      return { ok: true, message: msg }
    }
  })

  ctx.effect(() => () => { if (db) { db.close(); db = null } })
}
