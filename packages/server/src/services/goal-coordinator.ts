import type Database from 'better-sqlite3'
import { appendGoalEvent, claimGoalRun, deleteStoppedGoal, getOpenPersistentGoal, recordGoalProgress, requestGoalPause, settleGoalRun, type PersistentGoal } from './persistent-goals'

export type GoalRunResult = { outcome: 'paused' | 'waiting_user' | 'interrupted'; summary: string; progressFingerprint?: string }
export type GoalExecutionOptions = { model?: string; language?: string; maxGoalTurns?: number }
export type GoalRunner = (input: { goal: PersistentGoal; runId: string; signal: AbortSignal; emit: (event: string, payload: unknown) => void; options?: GoalExecutionOptions }) => Promise<GoalRunResult>

/** Coordinates one owned run. A runner must resolve only after its work actually stops. */
export class GoalCoordinator {
  private readonly running = new Map<string, { runId: string; controller: AbortController; stopped: Promise<void>; markStopped: () => void }>()
  constructor(private readonly db: Database.Database, private readonly runner: GoalRunner | { create: () => GoalRunner }) {}

  start(sessionId: string, goalId: string, version: number, options?: GoalExecutionOptions): { runId: string; completion: Promise<void> } | undefined {
    if (options?.maxGoalTurns !== undefined && (!Number.isSafeInteger(options.maxGoalTurns) || options.maxGoalTurns < 1 || options.maxGoalTurns > 10)) return undefined
    const goal = getOpenPersistentGoal(this.db, sessionId)
    if (!goal || goal.id !== goalId || goal.version !== version || this.running.has(goalId)) return undefined
    const runner = typeof this.runner === 'function' ? this.runner : this.runner.create()
    const runId = claimGoalRun(this.db, sessionId, goalId, version)
    if (!runId) return undefined
    const controller = new AbortController()
    let markStopped!: () => void
    const stopped = new Promise<void>(resolve => { markStopped = resolve })
    this.running.set(goalId, { runId, controller, stopped, markStopped })
    const emit = (event: string, payload: unknown) => {
      if (!appendGoalEvent(this.db, goalId, runId, event, payload)) throw new Error('goal_run_not_active')
    }
    const completion = Promise.resolve().then(async () => {
      let currentGoal = goal
      const seen = new Set<string>()
      const maxTurns = options?.maxGoalTurns ?? 3
      for (let turn = 0; turn < maxTurns; turn++) {
        if (controller.signal.aborted) { settleGoalRun(this.db, goalId, runId, 'paused', currentGoal.last_result); return }
        const result = await runner({ goal: currentGoal, runId, signal: controller.signal, emit, options })
        if (!['paused', 'waiting_user', 'interrupted'].includes(result?.outcome) || typeof result.summary !== 'string') throw new Error('invalid_runner_result')
        const canContinue = result.outcome === 'paused' && !controller.signal.aborted && typeof result.progressFingerprint === 'string' && /^[a-f0-9]{64}$/.test(result.progressFingerprint) && !seen.has(result.progressFingerprint)
        if (!canContinue || turn === maxTurns - 1) {
          settleGoalRun(this.db, goalId, runId, result.outcome, result.summary.slice(0, 20_000))
          return
        }
        seen.add(result.progressFingerprint!)
        if (!recordGoalProgress(this.db, goalId, runId, result.summary)) {
          settleGoalRun(this.db, goalId, runId, 'paused', result.summary.slice(0, 20_000))
          return
        }
        emit('goal_turn', { turn: turn + 1, summary: result.summary.slice(0, 2000) })
        const next = getOpenPersistentGoal(this.db, sessionId)
        if (!next || next.id !== goalId || next.current_run_id !== runId) return
        currentGoal = next
      }
    })
      .catch(error => {
        // An exception does not prove tools stopped safely or that work completed.
        const reason = error instanceof Error ? error.message : 'runner_failed'
        settleGoalRun(this.db, goalId, runId, 'interrupted', reason.slice(0, 1000))
      })
      .finally(() => {
        if (this.running.get(goalId)?.runId === runId) this.running.delete(goalId)
        markStopped()
      })
    return { runId, completion }
  }

  pause(sessionId: string, goalId: string, version: number): boolean {
    const owned = this.running.get(goalId)
    if (!owned) return false
    const runId = requestGoalPause(this.db, sessionId, goalId, version, Date.now(), owned.runId)
    if (!runId || runId !== owned.runId) return false
    owned.controller.abort()
    return true
  }

  /**
   * Stop whatever is running for this goal, then delete the row.
   *
   * A delete must not race a live runner: the runner still holds a signal and writes
   * events aimed at a row that would no longer exist. Abort, wait for the run to
   * settle, then delete. If the runner does not answer within the deadline the whole
   * delete is refused — a half-removed goal is worse than asking the user to retry.
   */
  async remove(sessionId: string, goalId: string): Promise<{ removed: boolean; stopped: boolean; changed?: boolean }> {
    const original = this.db.prepare('SELECT objective, acceptance FROM persistent_goals WHERE id = ? AND session_id = ?').get(goalId, sessionId) as { objective: string; acceptance: string } | undefined
    if (!original) return { removed: false, stopped: false }
    const owned = this.running.get(goalId)
    if (owned) {
      owned.controller.abort()
      const settledInTime = await Promise.race([
        owned.stopped.then(() => true),
        new Promise<boolean>(resolve => {
          const timer = setTimeout(() => resolve(false), 15_000)
          timer.unref?.()
        }),
      ])
      if (!settledInTime) return { removed: false, stopped: false }
    }
    const removed = deleteStoppedGoal(this.db, sessionId, goalId, original)
    const current = !removed ? this.db.prepare('SELECT objective, acceptance FROM persistent_goals WHERE id = ? AND session_id = ?').get(goalId, sessionId) as { objective: string; acceptance: string } | undefined : undefined
    if (current && (current.objective !== original.objective || current.acceptance !== original.acceptance)) return { removed: false, stopped: Boolean(owned), changed: true }
    return { removed, stopped: Boolean(owned) }
  }
}
