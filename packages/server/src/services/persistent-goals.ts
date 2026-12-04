import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'

export interface PersistentGoal {
  id: string
  session_id: string
  objective: string
  acceptance: string
  /** Who opened the goal: the user (via the bar or /goal) or the agent, as a proposal. */
  source: 'user' | 'ai'
  status: 'paused' | 'active' | 'pausing' | 'waiting_user' | 'interrupted' | 'completed' | 'cancelled'
  elapsed_ms: number
  current_run_id: string | null
  last_result: string
  version: number
  created_at: number
  updated_at: number
}

/** Creates a stopped goal; execution must be started by a separate coordinator. */
export function createPersistentGoal(db: Database.Database, sessionId: string, objective: string, acceptance = '', source: 'user' | 'ai' = 'user'): PersistentGoal {
  const text = typeof objective === 'string' ? objective.trim() : ''
  const criteria = typeof acceptance === 'string' ? acceptance.trim() : ''
  if (!sessionId || !text || text.length > 20_000 || criteria.length > 20_000) throw new Error('invalid_goal')
  const origin: 'user' | 'ai' = source === 'ai' ? 'ai' : 'user'
  return db.transaction(() => {
    if (!db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(sessionId)) throw new Error('session_not_found')
    if (getOpenPersistentGoal(db, sessionId)) throw new Error('goal_already_exists')
    const id = randomUUID(), now = Date.now()
    db.prepare(`INSERT INTO persistent_goals (id, session_id, objective, acceptance, source, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'paused', ?, ?)`).run(id, sessionId, text, criteria, origin, now, now)
    return db.prepare('SELECT * FROM persistent_goals WHERE id = ?').get(id) as PersistentGoal
  })()
}

export function getOpenPersistentGoal(db: Database.Database, sessionId: string): PersistentGoal | undefined {
  try {
    return db.prepare("SELECT * FROM persistent_goals WHERE session_id = ? AND status NOT IN ('completed', 'cancelled')").get(sessionId) as PersistentGoal | undefined
  } catch (error) {
    // Called from the chat entry point, which must survive a database that predates
    // this table — an older install, a restored backup, or a test harness that builds
    // its own schema. A missing goals table means "no goal", not "chat is broken".
    if (error instanceof Error && (error as Error & { code?: string }).code === 'SQLITE_ERROR' && /no such table: (?:main\.)?persistent_goals\b/i.test(error.message)) return undefined
    throw error
  }
}

/** Most recent closed goal is historical context, not an active instruction. */
export function getLatestClosedPersistentGoal(db: Database.Database, sessionId: string): PersistentGoal | undefined {
  try {
    return db.prepare("SELECT * FROM persistent_goals WHERE session_id = ? AND status IN ('completed', 'cancelled') ORDER BY updated_at DESC, rowid DESC LIMIT 1").get(sessionId) as PersistentGoal | undefined
  } catch (error) {
    if (error instanceof Error && (error as Error & { code?: string }).code === 'SQLITE_ERROR' && /no such table: (?:main\.)?persistent_goals\b/i.test(error.message)) return undefined
    throw error
  }
}

/**
 * Edit a goal that has not finished yet, at the exact version the user reviewed.
 *
 * A running goal is editable: the coordinator re-reads the row between turns, so the
 * new wording applies from the next turn while the current one finishes normally. That
 * is also why the version guard matters — settlement bumps the version too, so a stale
 * edit is refused instead of overwriting text the user has not seen.
 */
export function updateOpenGoal(db: Database.Database, sessionId: string, id: string, version: number, objective: string, acceptance: string): boolean {
  const text = objective.trim(), criteria = acceptance.trim()
  if (!Number.isSafeInteger(version) || version < 1 || !text || text.length > 20_000 || criteria.length > 20_000) throw new Error('invalid_goal')
  return db.prepare(`UPDATE persistent_goals SET objective = ?, acceptance = ?, version = version + 1, updated_at = ?
    WHERE id = ? AND session_id = ? AND version = ? AND status IN ('paused', 'interrupted', 'waiting_user', 'active')`)
    .run(text, criteria, Date.now(), id, sessionId, version).changes === 1
}

/** Reject stale emitters and oversized events rather than silently losing approvals. */
export function appendGoalEvent(db: Database.Database, goalId: string, runId: string, event: string, payload: unknown): boolean {
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(event)) throw new Error('invalid_event')
  const json = JSON.stringify(payload)
  if (typeof json !== 'string' || Buffer.byteLength(json, 'utf8') > 128 * 1024) throw new Error('invalid_event_payload')
  const result = db.prepare(`INSERT INTO persistent_goal_events (goal_id, run_id, event, payload, created_at)
    SELECT id, ?, ?, ?, ? FROM persistent_goals WHERE id = ? AND current_run_id = ? AND status IN ('active', 'pausing')`)
    .run(runId, event, json, Date.now(), goalId, runId)
  return result.changes === 1
}

export function listGoalEvents(db: Database.Database, sessionId: string, goalId: string, after: number) {
  if (!Number.isSafeInteger(after) || after < 0) throw new Error('invalid_cursor')
  const rows = db.prepare(`SELECT e.sequence, e.run_id, e.event, e.payload, e.created_at FROM persistent_goal_events e
    JOIN persistent_goals g ON g.id = e.goal_id WHERE g.session_id = ? AND g.id = ? AND e.sequence > ? ORDER BY e.sequence LIMIT 100`)
    .all(sessionId, goalId, after) as Array<{ sequence: number; run_id: string; event: string; payload: string; created_at: number }>
  return rows.map(row => ({ ...row, payload: JSON.parse(row.payload) }))
}

/** Recent execution attempts, scoped to the goal's session. A finished run is
 * only a finished attempt; it does not mean the user marked the goal complete. */
export function listGoalRuns(db: Database.Database, sessionId: string, goalId: string) {
  const runs = db.prepare(`SELECT r.id, r.status, r.started_at, r.ended_at, r.result
    FROM persistent_goal_runs r JOIN persistent_goals g ON g.id = r.goal_id
    WHERE g.session_id = ? AND g.id = ? ORDER BY r.started_at DESC, r.rowid DESC LIMIT 20`).all(sessionId, goalId) as Array<{ id: string; status: string; started_at: number; ended_at: number | null; result: string | null }>
  const progress = db.prepare(`SELECT payload, created_at FROM persistent_goal_events
    WHERE goal_id = ? AND run_id = ? AND event = 'goal_turn' ORDER BY sequence LIMIT 20`)
  const usage = db.prepare(`SELECT SUM(CASE WHEN json_valid(payload) THEN CASE WHEN json_type(payload, '$.totalTokens') IN ('integer', 'real') AND json_extract(payload, '$.totalTokens') > 0 THEN json_extract(payload, '$.totalTokens') END END) AS reported_tokens
    FROM persistent_goal_events WHERE goal_id = ? AND run_id = ? AND event = 'usage'`)
  return runs.map(run => ({ ...run, reported_tokens: (usage.get(goalId, run.id) as { reported_tokens: number | null }).reported_tokens, turns: (progress.all(goalId, run.id) as Array<{ payload: string; created_at: number }>).flatMap(row => {
    try {
      const value = JSON.parse(row.payload)
      return Number.isSafeInteger(value.turn) && value.turn > 0 && typeof value.summary === 'string'
        ? [{ turn: value.turn, summary: value.summary.slice(0, 2000), created_at: row.created_at }] : []
    } catch { return [] }
  }) }))
}

/** Only a stopped goal may be cancelled here; running goals need the coordinator. */
export function cancelStoppedGoal(db: Database.Database, sessionId: string, id: string, version: number): boolean {
  if (!Number.isSafeInteger(version) || version < 1) throw new Error('invalid_version')
  const result = db.prepare(`UPDATE persistent_goals SET status = 'cancelled', version = version + 1, updated_at = ?
    WHERE id = ? AND session_id = ? AND version = ? AND status IN ('paused', 'interrupted', 'waiting_user') AND current_run_id IS NULL`)
    .run(Date.now(), id, sessionId, version)
  return result.changes === 1
}

/**
 * Remove a goal and everything attached to it.
 *
 * This is a delete, not a status change: a cancelled goal stays visible in history,
 * a removed one must disappear with its runs and events (both declare
 * ON DELETE CASCADE). A goal whose run is still owned is refused here — the
 * coordinator has to stop that run first, it is the only place that holds the
 * controller.
 *
 * During a running delete, preserve text changed after the delete was requested.
 * The version itself can legitimately advance when the run settles.
 */
export function deleteStoppedGoal(db: Database.Database, sessionId: string, id: string, expected?: { objective: string; acceptance: string }): boolean {
  if (expected) return db.prepare('DELETE FROM persistent_goals WHERE id = ? AND session_id = ? AND current_run_id IS NULL AND objective = ? AND acceptance = ?')
    .run(id, sessionId, expected.objective, expected.acceptance).changes === 1
  return db.prepare('DELETE FROM persistent_goals WHERE id = ? AND session_id = ? AND current_run_id IS NULL')
    .run(id, sessionId).changes === 1
}

/** Completion is an explicit user decision, never inferred from an Agent turn. */
export function completeStoppedGoal(db: Database.Database, sessionId: string, id: string, version: number): boolean {
  if (!Number.isSafeInteger(version) || version < 1) throw new Error('invalid_version')
  return db.prepare(`UPDATE persistent_goals SET status = 'completed', version = version + 1, updated_at = ?
    WHERE id = ? AND session_id = ? AND version = ? AND status IN ('paused', 'interrupted', 'waiting_user') AND current_run_id IS NULL`)
    .run(Date.now(), id, sessionId, version).changes === 1
}

/** Atomically claims one execution; duplicate clicks and workers cannot both run it. */
export function claimGoalRun(db: Database.Database, sessionId: string, goalId: string, version: number, now = Date.now()): string | undefined {
  if (!Number.isSafeInteger(version) || version < 1) throw new Error('invalid_version')
  return db.transaction(() => {
    const runId = randomUUID()
    const claim = db.prepare(`UPDATE persistent_goals SET status = 'active', current_run_id = ?, version = version + 1, updated_at = ?
      WHERE id = ? AND session_id = ? AND version = ? AND status IN ('paused', 'interrupted', 'waiting_user') AND current_run_id IS NULL`)
      .run(runId, now, goalId, sessionId, version)
    if (claim.changes !== 1) return undefined
    db.prepare("INSERT INTO persistent_goal_runs (id, goal_id, status, started_at, owner_pid) VALUES (?, ?, 'running', ?, ?)").run(runId, goalId, now, process.pid)
    return runId
  })()
}

/** Reconcile only runs whose owning local process is definitely gone. */
export function goalOwnerIsAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH' }
}

export function reconcileDeadGoalRuns(db: Database.Database, ownerIsAlive: (pid: number) => boolean, now = Date.now(), goalId?: string): number {
  const runs = db.prepare("SELECT id, goal_id, owner_pid FROM persistent_goal_runs WHERE status = 'running' AND owner_pid IS NOT NULL AND (? IS NULL OR goal_id = ?)").all(goalId ?? null, goalId ?? null) as Array<{ id: string; goal_id: string; owner_pid: number }>
  let count = 0
  for (const run of runs) {
    if (!Number.isSafeInteger(run.owner_pid) || run.owner_pid <= 0) continue
    let alive = true
    try { alive = ownerIsAlive(run.owner_pid) } catch { /* unknown is not proof of death */ }
    if (alive) continue
    db.transaction(() => {
      const reason = '执行进程已结束，请检查进度后再恢复。'
      const updated = db.prepare(`UPDATE persistent_goals SET status = 'interrupted', current_run_id = NULL,
        last_result = CASE WHEN trim(coalesce(last_result, '')) != ''
          THEN ? || char(10) || char(10) || '此前保存的结果（可能来自之前的运行，请重新核实）：' || char(10) || substr(last_result, 1, 19000)
          ELSE ? END, version = version + 1, updated_at = ?
        WHERE id = ? AND current_run_id = ? AND status IN ('active', 'pausing')`).run(reason, reason, now, run.goal_id, run.id)
      if (updated.changes !== 1) return
      db.prepare("UPDATE persistent_goal_runs SET status = 'interrupted', ended_at = ?, result = ? WHERE id = ? AND status = 'running'").run(now, reason, run.id)
      count++
    })()
  }
  return count
}

/** Mark a running goal as pausing; the caller must also signal its executor. */
export function requestGoalPause(db: Database.Database, sessionId: string, goalId: string, version: number, now = Date.now(), expectedRunId?: string): string | undefined {
  if (!Number.isSafeInteger(version) || version < 1) throw new Error('invalid_version')
  return db.transaction(() => {
    const goal = db.prepare("SELECT current_run_id FROM persistent_goals WHERE id = ? AND session_id = ? AND version = ? AND status = 'active'")
      .get(goalId, sessionId, version) as { current_run_id: string | null } | undefined
    if (!goal?.current_run_id || (expectedRunId && goal.current_run_id !== expectedRunId)) return undefined
    const changed = db.prepare("UPDATE persistent_goals SET status = 'pausing', version = version + 1, updated_at = ? WHERE id = ? AND version = ? AND status = 'active'")
      .run(now, goalId, version)
    return changed.changes === 1 ? goal.current_run_id : undefined
  })()
}

/** Update the continuation context only while this exact run is still active. */
export function recordGoalProgress(db: Database.Database, goalId: string, runId: string, summary: string): boolean {
  const changed = db.prepare("UPDATE persistent_goals SET last_result = ?, version = version + 1, updated_at = ? WHERE id = ? AND current_run_id = ? AND status = 'active'")
    .run(summary.slice(0, 20_000), Date.now(), goalId, runId)
  return changed.changes === 1
}

/** Record a settled run, accepting only the run that still owns the goal. */
export function settleGoalRun(db: Database.Database, goalId: string, runId: string, outcome: 'paused' | 'waiting_user' | 'interrupted', result: string, now = Date.now()): boolean {
  return db.transaction(() => {
    const run = db.prepare("SELECT started_at FROM persistent_goal_runs WHERE id = ? AND goal_id = ? AND status = 'running'").get(runId, goalId) as { started_at: number } | undefined
    if (!run) return false
    const elapsed = Math.max(0, now - run.started_at)
    const updated = db.prepare(`UPDATE persistent_goals SET status = CASE WHEN status = 'pausing' AND ? != 'interrupted' THEN 'paused' ELSE ? END, current_run_id = NULL, elapsed_ms = elapsed_ms + ?,
      last_result = ?, version = version + 1, updated_at = ? WHERE id = ? AND current_run_id = ? AND status IN ('active', 'pausing')`)
      .run(outcome, outcome, elapsed, result, now, goalId, runId)
    if (updated.changes !== 1) return false
    db.prepare("UPDATE persistent_goal_runs SET status = ?, ended_at = ?, result = ? WHERE id = ? AND status = 'running'")
      .run(outcome === 'interrupted' ? 'interrupted' : 'finished', now, result, runId)
    return true
  })()
}
