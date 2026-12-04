import { createHash, randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'

type Db = Database.Database
type State = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted'
type Task = { account_id: string; task_id: string; target_id: string; environment_id: string; prompt: string; request_hash: string; status: State; lease_token: string | null; lease_until: number | null; cancel_requested: number; result: string | null; created_at: number; updated_at: number }
export type CloudTaskInput = { accountId: string; taskId: string; targetId: string; environmentId: string; prompt: string }
export type CloudTaskLease = { task: Task; token: string }

/** Durable execution records. Access is always scoped by account and target. */
export class CloudTaskStore {
  constructor(private readonly db: Db) {
    db.exec(`CREATE TABLE IF NOT EXISTS cloud_execution_tasks (
      account_id TEXT NOT NULL, task_id TEXT NOT NULL, target_id TEXT NOT NULL, environment_id TEXT NOT NULL,
      prompt TEXT NOT NULL, request_hash TEXT NOT NULL, status TEXT NOT NULL, lease_token TEXT, lease_until INTEGER,
      cancel_requested INTEGER NOT NULL DEFAULT 0, result TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY (account_id, task_id));
      CREATE INDEX IF NOT EXISTS cloud_execution_queue ON cloud_execution_tasks(account_id, target_id, status, created_at);
      CREATE INDEX IF NOT EXISTS cloud_execution_environment ON cloud_execution_tasks(account_id, environment_id, status);
      CREATE TABLE IF NOT EXISTS cloud_execution_events (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL, task_id TEXT NOT NULL,
        kind TEXT NOT NULL, payload TEXT NOT NULL, created_at INTEGER NOT NULL,
        FOREIGN KEY(account_id, task_id) REFERENCES cloud_execution_tasks(account_id, task_id) ON DELETE CASCADE);
      CREATE INDEX IF NOT EXISTS cloud_execution_event_task ON cloud_execution_events(account_id, task_id, sequence);`)
  }

  private event(accountId: string, taskId: string, kind: string, payload: object, now: number) {
    this.db.prepare('INSERT INTO cloud_execution_events (account_id,task_id,kind,payload,created_at) VALUES (?,?,?,?,?)').run(accountId, taskId, kind, JSON.stringify(payload), now)
  }

  get(accountId: string, taskId: string): Task | undefined {
    return this.db.prepare('SELECT * FROM cloud_execution_tasks WHERE account_id = ? AND task_id = ?').get(accountId, taskId) as Task | undefined
  }

  /** Stable newest-first pagination, scoped to the authenticated account. */
  list(accountId: string, before?: number, limit = 50): Array<{ cursor: number; task: Task }> {
    if ((before !== undefined && (!Number.isSafeInteger(before) || before < 1)) || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('invalid_task_cursor')
    const rows = this.db.prepare('SELECT rowid AS cursor, * FROM cloud_execution_tasks WHERE account_id = ? AND (? IS NULL OR rowid < ?) ORDER BY rowid DESC LIMIT ?').all(accountId, before ?? null, before ?? null, limit) as Array<Task & { cursor: number }>
    return rows.map(({ cursor, ...task }) => ({ cursor, task }))
  }

  enqueue(input: CloudTaskInput, now = Date.now()): { task: Task; duplicate: boolean } {
    if (![input.accountId, input.taskId, input.targetId, input.environmentId].every(value => typeof value === 'string' && value.trim().length > 0 && value.length <= 200) || typeof input.prompt !== 'string' || !input.prompt.trim() || input.prompt.length > 32_000) throw new Error('invalid_cloud_task')
    const hash = createHash('sha256').update(JSON.stringify([input.targetId, input.environmentId, input.prompt])).digest('hex')
    return this.db.transaction(() => {
      const prior = this.get(input.accountId, input.taskId)
      if (prior) {
        if (prior.request_hash !== hash) throw new Error('task_id_conflict')
        return { task: prior, duplicate: true }
      }
      this.db.prepare("INSERT INTO cloud_execution_tasks (account_id,task_id,target_id,environment_id,prompt,request_hash,status,created_at,updated_at) VALUES (?,?,?,?,?,?,'queued',?,?)")
        .run(input.accountId, input.taskId, input.targetId, input.environmentId, input.prompt, hash, now, now)
      this.event(input.accountId, input.taskId, 'queued', { targetId: input.targetId, environmentId: input.environmentId }, now)
      return { task: this.get(input.accountId, input.taskId)!, duplicate: false }
    }).immediate()
  }

  /** Expired work is interrupted, never automatically replayed after unknown side effects. */
  interruptExpired(accountId: string, targetId: string, now = Date.now()): number {
    return this.db.transaction(() => {
      const rows = this.db.prepare("SELECT task_id FROM cloud_execution_tasks WHERE account_id = ? AND target_id = ? AND status = 'running' AND lease_until <= ?").all(accountId, targetId, now) as Array<{ task_id: string }>
      const update = this.db.prepare("UPDATE cloud_execution_tasks SET status = 'interrupted', lease_token = NULL, lease_until = NULL, updated_at = ? WHERE account_id = ? AND task_id = ? AND status = 'running'")
      for (const row of rows) { update.run(now, accountId, row.task_id); this.event(accountId, row.task_id, 'interrupted', { reason: 'lease_expired' }, now) }
      return rows.length
    }).immediate()
  }

  claim(accountId: string, targetId: string, leaseMs: number, now = Date.now()): CloudTaskLease | undefined {
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 1_000 || leaseMs > 300_000) throw new Error('invalid_lease')
    this.interruptExpired(accountId, targetId, now)
    return this.db.transaction(() => {
      // A lost lease is not proof that the old process stopped. Quarantine an
      // interrupted environment until infrastructure can prove it was reset;
      // a different environment ID may proceed independently.
      const row = this.db.prepare("SELECT q.task_id FROM cloud_execution_tasks q WHERE q.account_id = ? AND q.target_id = ? AND q.status = 'queued' AND NOT EXISTS (SELECT 1 FROM cloud_execution_tasks r WHERE r.account_id = q.account_id AND r.environment_id = q.environment_id AND r.status IN ('running', 'interrupted')) ORDER BY q.created_at, q.rowid LIMIT 1").get(accountId, targetId) as { task_id: string } | undefined
      if (!row) return undefined
      const token = randomUUID()
      const updated = this.db.prepare("UPDATE cloud_execution_tasks SET status = 'running', lease_token = ?, lease_until = ?, updated_at = ? WHERE account_id = ? AND task_id = ? AND status = 'queued'").run(token, now + leaseMs, now, accountId, row.task_id)
      if (!updated.changes) return undefined
      this.event(accountId, row.task_id, 'started', {}, now)
      return { task: this.get(accountId, row.task_id)!, token }
    }).immediate()
  }

  heartbeat(accountId: string, taskId: string, token: string, leaseMs: number, now = Date.now()): boolean {
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 1_000 || leaseMs > 300_000) throw new Error('invalid_lease')
    return this.db.prepare("UPDATE cloud_execution_tasks SET lease_until = ?, updated_at = ? WHERE account_id = ? AND task_id = ? AND status = 'running' AND lease_token = ? AND lease_until > ?").run(now + leaseMs, now, accountId, taskId, token, now).changes === 1
  }

  /** Only the current, unexpired worker may append bounded progress. */
  progress(accountId: string, taskId: string, token: string, message: string, now = Date.now()): boolean {
    if (typeof message !== 'string' || !message.trim() || message.length > 500) throw new Error('invalid_cloud_progress')
    return this.db.transaction(() => {
      const task = this.get(accountId, taskId)
      if (!task || task.status !== 'running' || task.lease_token !== token || task.lease_until === null || task.lease_until <= now) return false
      const count = this.db.prepare("SELECT COUNT(*) AS count FROM cloud_execution_events WHERE account_id = ? AND task_id = ? AND kind = 'progress'").get(accountId, taskId) as { count: number }
      if (count.count >= 1_000) return false
      this.event(accountId, taskId, 'progress', { message }, now)
      return true
    }).immediate()
  }

  requestCancel(accountId: string, taskId: string, now = Date.now()): 'cancelled' | 'requested' | 'unavailable' {
    return this.db.transaction(() => {
      const task = this.get(accountId, taskId)
      if (!task) return 'unavailable' as const
      if (task.status === 'queued') {
        this.db.prepare("UPDATE cloud_execution_tasks SET status = 'cancelled', updated_at = ? WHERE account_id = ? AND task_id = ? AND status = 'queued'").run(now, accountId, taskId)
        this.event(accountId, taskId, 'cancelled', {}, now)
        return 'cancelled' as const
      }
      if (task.status !== 'running') return 'unavailable' as const
      if (task.lease_until === null || task.lease_until <= now) {
        this.db.prepare("UPDATE cloud_execution_tasks SET status = 'interrupted', lease_token = NULL, lease_until = NULL, updated_at = ? WHERE account_id = ? AND task_id = ? AND status = 'running'").run(now, accountId, taskId)
        this.event(accountId, taskId, 'interrupted', { reason: 'lease_expired' }, now)
        return 'unavailable' as const
      }
      if (!task.cancel_requested) {
        this.db.prepare('UPDATE cloud_execution_tasks SET cancel_requested = 1, updated_at = ? WHERE account_id = ? AND task_id = ?').run(now, accountId, taskId)
        this.event(accountId, taskId, 'cancel_requested', {}, now)
      }
      return 'requested' as const
    }).immediate()
  }

  finish(accountId: string, taskId: string, token: string, outcome: 'completed' | 'failed' | 'cancelled' | 'interrupted', result: string, now = Date.now()): boolean {
    if (!['completed', 'failed', 'cancelled', 'interrupted'].includes(outcome) || typeof result !== 'string' || result.length > 100_000) throw new Error('invalid_cloud_result')
    return this.db.transaction(() => {
      const changed = this.db.prepare("UPDATE cloud_execution_tasks SET status = ?, result = ?, lease_token = NULL, lease_until = NULL, updated_at = ? WHERE account_id = ? AND task_id = ? AND status = 'running' AND lease_token = ? AND lease_until > ?").run(outcome, result, now, accountId, taskId, token, now).changes
      if (changed) this.event(accountId, taskId, outcome, {}, now)
      return changed === 1
    }).immediate()
  }

  events(accountId: string, taskId: string, after = 0, limit = 100): Array<{ sequence: number; kind: string; payload: string; created_at: number }> {
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new Error('invalid_event_cursor')
    return this.db.prepare('SELECT sequence,kind,payload,created_at FROM cloud_execution_events WHERE account_id = ? AND task_id = ? AND sequence > ? ORDER BY sequence LIMIT ?').all(accountId, taskId, after, limit) as Array<{ sequence: number; kind: string; payload: string; created_at: number }>
  }
}
