import type Database from 'better-sqlite3'
import { createHash, randomUUID } from 'node:crypto'
import type { CloudExecutor } from './cloud-task-runner'
import { cancelRemoteTask, runRemoteTask } from './remote-task-bridge'

/**
 * Connects a worker to the existing Agent bridge. The caller must provision an
 * isolated environment and a trusted local API; this adapter supplies neither.
 */
export function makeCloudAgentExecutor(options: { db: Database.Database; baseUrl: string; requestStop: (sessionId: string) => unknown; fetcher?: typeof fetch }): CloudExecutor {
  options.db.exec(`CREATE TABLE IF NOT EXISTS cloud_agent_bridge_ids (
    account_id TEXT NOT NULL, task_id TEXT NOT NULL, bridge_id TEXT NOT NULL UNIQUE, request_hash TEXT NOT NULL,
    interaction_unavailable INTEGER NOT NULL DEFAULT 0, execution_settled INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (account_id, task_id))`)
  options.db.transaction(() => {
    const columns = options.db.pragma('table_info(cloud_agent_bridge_ids)') as Array<{ name: string }>
    if (!columns.some(column => column.name === 'interaction_unavailable')) options.db.exec('ALTER TABLE cloud_agent_bridge_ids ADD COLUMN interaction_unavailable INTEGER NOT NULL DEFAULT 0')
    // Existing records have no evidence that the adapter settled safely.
    if (!columns.some(column => column.name === 'execution_settled')) options.db.exec('ALTER TABLE cloud_agent_bridge_ids ADD COLUMN execution_settled INTEGER NOT NULL DEFAULT 0')
  }).immediate()
  return async ({ task, signal, report }) => {
    if (signal.aborted) return { outcome: 'cancelled', result: '' }
    // A client-controlled task ID must not collide with another entry point's
    // remote task ID. Persist an unpredictable mapping before dispatch, so a
    // restart also cannot accidentally create a second execution.
    const requestHash = createHash('sha256').update(JSON.stringify([task.target_id, task.environment_id, task.prompt])).digest('hex')
    const mapping = options.db.transaction(() => {
      const prior = options.db.prepare('SELECT bridge_id, request_hash, interaction_unavailable, execution_settled FROM cloud_agent_bridge_ids WHERE account_id = ? AND task_id = ?').get(task.account_id, task.task_id) as { bridge_id: string; request_hash: string; interaction_unavailable: number; execution_settled: number } | undefined
      if (prior) {
        if (prior.request_hash !== requestHash) throw new Error('cloud_bridge_task_conflict')
        return { id: prior.bridge_id, uncertain: !!prior.interaction_unavailable || !prior.execution_settled }
      }
      const id = `cloud:${randomUUID()}`
      options.db.prepare('INSERT INTO cloud_agent_bridge_ids (account_id, task_id, bridge_id, request_hash) VALUES (?,?,?,?)').run(task.account_id, task.task_id, id, requestHash)
      return { id, uncertain: false }
    }).immediate()
    if (mapping.uncertain) return { outcome: 'interrupted', result: '' }
    const bridgeId = mapping.id
    let interactionUnavailable = false
    let stopFailed = false
    const stopRequests: Promise<void>[] = []
    // AbortSignal listeners cannot await; capture both synchronous and async
    // failures, then wait for the stop request before settling the task.
    const stop = () => {
      try {
        cancelRemoteTask(options.db, task.account_id, bridgeId, sessionId => {
          const result = options.requestStop(sessionId)
          stopRequests.push(Promise.resolve(result).then(() => {}, () => { stopFailed = true }))
        })
      } catch { stopFailed = true }
    }
    signal.addEventListener('abort', stop)
    try {
      const run = await runRemoteTask({
        db: options.db, accountId: task.account_id, taskId: bridgeId, prompt: task.prompt, baseUrl: options.baseUrl, fetcher: options.fetcher,
        onEvent: event => {
          if (event.type === 'started') {
            report('AI 已开始处理任务')
            if (signal.aborted) stop()
          }
          // There is no cloud-side question/approval response channel yet.
          // Do not silently leave the user waiting or let a timeout look like
          // a successfully completed task. Never include tool arguments here.
          if (event.type === 'sse' && (event.event === 'question' || (event.event === 'tool_call' && typeof event.payload === 'object' && event.payload !== null && (event.payload as Record<string, unknown>).status === 'pending'))) {
            if (!interactionUnavailable) {
              interactionUnavailable = true
              try {
                options.db.prepare('UPDATE cloud_agent_bridge_ids SET interaction_unavailable = 1 WHERE account_id = ? AND task_id = ?').run(task.account_id, task.task_id)
                report('任务需要用户操作，当前云端交互尚不可用，正在停止')
              } finally { stop() }
            }
          }
        },
      })
      // The bridge has settled; no later abort needs to send another stop.
      signal.removeEventListener('abort', stop)
      await Promise.all(stopRequests)
      // A duplicate running reservation can belong to a still-live process.
      // It is not proof that work stopped or that it is safe to repeat.
      if (interactionUnavailable || stopFailed || run.status === 'running' || run.status === 'paused' || run.status === 'interrupted') return { outcome: 'interrupted', result: '' }
      const row = run.status === 'completed' ? options.db.prepare("SELECT content FROM messages WHERE session_id = ? AND role = 'assistant' ORDER BY rowid DESC LIMIT 1").get(run.sessionId) as { content: string } | undefined : undefined
      // Until this write succeeds, a crash or storage error must fail closed on
      // every subsequent attempt, even if the bridge itself recorded 'done'.
      options.db.prepare('UPDATE cloud_agent_bridge_ids SET execution_settled = 1 WHERE account_id = ? AND task_id = ?').run(task.account_id, task.task_id)
      if (run.status === 'cancelled') return { outcome: 'cancelled', result: '' }
      if (run.status !== 'completed') return { outcome: 'failed', result: '' }
      return { outcome: 'completed', result: (row?.content || '').slice(0, 100_000) }
    } finally { signal.removeEventListener('abort', stop) }
  }
}
