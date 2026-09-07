/**
 * dsh-memory-evolve — evolve logger
 * Structured JSONL log for all memory evolution operations.
 * Fire-and-forget: failures are silent (console.warn), never block the caller.
 *
 * Log path: ~/.memory-fortress/logs/evolve.log
 * Format:    one JSON object per line (JSONL)
 * Fields:    { ts, track, action, target, detail, session_id }
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const LOG_DIR = join(homedir(), '.memory-fortress', 'logs')
const LOG_FILE = join(LOG_DIR, 'evolve.log')

let _ready = false
try {
  mkdirSync(LOG_DIR, { recursive: true })
  _ready = true
} catch (_) {
  // can't create log dir — all writes will be silently skipped
}

/**
 * Append one structured log entry.
 * @param {string} track  - "todo" | "skill" | "project_key" | "session_summary" | "archive"
 * @param {string} action - "add" | "update" | "archive" | "promote" | "quarantine" | "approve" | "expire" | "done"
 * @param {string} target - entry identifier or summary
 * @param {string} detail - short description of the change
 * @param {string} [sessionId] - current session ID (optional)
 */
export function evolveLog(track, action, target, detail, sessionId) {
  if (!_ready) return
  try {
    var entry = {
      ts: new Date().toISOString(),
      track: track,
      action: action,
      target: String(target).slice(0, 200),
      detail: String(detail).slice(0, 500)
    }
    if (sessionId) entry.session_id = sessionId
    appendFileSync(LOG_FILE, JSON.stringify(entry) + '\n', 'utf-8')
  } catch (e) {
    // fire-and-forget: never block the caller
    if (typeof console !== 'undefined' && console.warn) {
      console.warn('[evolve-logger] write failed:', e.message)
    }
  }
}