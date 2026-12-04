import type { CloudTaskLease, CloudTaskStore } from './cloud-task-store'

export type CloudExecutionResult = { outcome: 'completed' | 'failed' | 'cancelled' | 'interrupted'; result: string }
export type CloudExecutor = (input: { task: CloudTaskLease['task']; signal: AbortSignal; report: (message: string) => boolean }) => Promise<CloudExecutionResult>

/** Runs one claimed task. The executor must settle only when its work has stopped. */
export async function runNextCloudTask(options: { store: CloudTaskStore; accountId: string; targetId: string; execute: CloudExecutor; leaseMs?: number; pollMs?: number; shutdown?: AbortSignal }): Promise<{ claimed: boolean; recorded?: boolean; outcome?: CloudExecutionResult['outcome'] }> {
  const leaseMs = options.leaseMs ?? 15_000, pollMs = options.pollMs ?? 1_000
  if (!Number.isSafeInteger(pollMs) || pollMs < 100 || pollMs > leaseMs / 3) throw new Error('invalid_poll_interval')
  if (options.shutdown?.aborted) return { claimed: false }
  const lease = options.store.claim(options.accountId, options.targetId, leaseMs)
  if (!lease) return { claimed: false }
  const controller = new AbortController()
  let shutdownRequested = false
  const shutdown = () => { shutdownRequested = true; controller.abort() }
  options.shutdown?.addEventListener('abort', shutdown, { once: true })
  if (options.shutdown?.aborted) shutdown()
  const timer = setInterval(() => {
    try {
      const current = options.store.get(options.accountId, lease.task.task_id)
      if (!current || current.status !== 'running' || current.lease_token !== lease.token || !options.store.heartbeat(options.accountId, lease.task.task_id, lease.token, leaseMs)) { controller.abort(); return }
      if (current.cancel_requested) controller.abort()
    } catch { controller.abort() }
  }, pollMs)
  timer.unref?.()
  try {
    let result: CloudExecutionResult
    try { result = await options.execute({ task: lease.task, signal: controller.signal, report: message => options.store.progress(options.accountId, lease.task.task_id, lease.token, message) }) }
    catch (error) { result = { outcome: 'interrupted', result: (error instanceof Error ? error.message : 'execution_interrupted').slice(0, 1_000) } }
    // Worker shutdown is not a user cancellation. Only settle after the
    // executor returns; it may ignore the signal and legitimately complete.
    if (shutdownRequested && result.outcome === 'cancelled') result = { outcome: 'interrupted', result: result.result }
    const recorded = options.store.finish(options.accountId, lease.task.task_id, lease.token, result.outcome, result.result)
    return { claimed: true, recorded, outcome: result.outcome }
  } finally { clearInterval(timer); options.shutdown?.removeEventListener('abort', shutdown) }
}

/** Sequential worker loop; the caller provides isolation and process lifecycle. */
export async function runCloudWorker(options: { store: CloudTaskStore; accountId: string; targetId: string; execute: CloudExecutor; shutdown: AbortSignal; idleMs?: number; leaseMs?: number; pollMs?: number }): Promise<void> {
  const idleMs = options.idleMs ?? 1_000
  if (!Number.isSafeInteger(idleMs) || idleMs < 100 || idleMs > 60_000) throw new Error('invalid_idle_interval')
  while (!options.shutdown.aborted) {
    const result = await runNextCloudTask(options)
    if (options.shutdown.aborted) return
    if (!result.claimed) await new Promise<void>(resolve => {
      const done = () => { clearTimeout(timer); options.shutdown.removeEventListener('abort', done); resolve() }
      const timer = setTimeout(done, idleMs)
      options.shutdown.addEventListener('abort', done, { once: true })
      if (options.shutdown.aborted) done()
    })
  }
}
