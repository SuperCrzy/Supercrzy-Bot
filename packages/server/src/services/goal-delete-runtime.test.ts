import { afterEach, beforeEach, expect, it, vi } from 'vitest'
vi.mock('../config', () => ({ config: { db: { path: ':memory:' } } }))
import { getDB, initDatabase } from './database'
import { createPersistentGoal, getOpenPersistentGoal, updateOpenGoal } from './persistent-goals'
import { createGoalRuntime } from './goal-runtime'

beforeEach(() => { process.env.DB_PATH = ':memory:'; initDatabase(); getDB().prepare("INSERT INTO sessions (id, title) VALUES ('s', 'test')").run() })
afterEach(() => { vi.useRealTimers(); getDB().close(); delete process.env.DB_PATH })

it('signals the agent and waits for its handler to exit before deleting the goal', async () => {
  const db = getDB(), goal = createPersistentGoal(db, 's', '目标')
  let entered!: () => void, finish!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  const release = new Promise<void>(resolve => { finish = resolve })
  const requestStop = vi.fn()
  const runtime = createGoalRuntime(db, { currentAccount: () => 'owner', requestStop, handler: async ctx => {
    ctx.res.write('event: config\ndata: {}\n\n')
    entered()
    await release
    ctx.res.write('event: done\ndata: {"finished":false}\n\n')
  } })
  const run = runtime.start('s', goal.id, goal.version)!
  await started
  const removal = runtime.remove('s', goal.id)
  expect(requestStop).toHaveBeenCalledWith('s')
  expect(getOpenPersistentGoal(db, 's')?.current_run_id).toBe(run.runId)
  finish()
  await run.completion
  expect(await removal).toEqual({ removed: true, stopped: true })
  expect(getOpenPersistentGoal(db, 's')).toBeUndefined()
})

it('retains the active record when the agent does not stop before the deadline', async () => {
  vi.useFakeTimers()
  const db = getDB(), goal = createPersistentGoal(db, 's', '目标')
  let entered!: () => void, finish!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  const release = new Promise<void>(resolve => { finish = resolve })
  const runtime = createGoalRuntime(db, { currentAccount: () => 'owner', requestStop: vi.fn(), handler: async ctx => {
    ctx.res.write('event: config\ndata: {}\n\n')
    entered()
    await release
    ctx.res.write('event: done\ndata: {"finished":false}\n\n')
  } })
  const run = runtime.start('s', goal.id, goal.version)!
  await started
  const removal = runtime.remove('s', goal.id)
  await vi.advanceTimersByTimeAsync(15_000)
  expect(await removal).toEqual({ removed: false, stopped: false })
  expect(getOpenPersistentGoal(db, 's')?.current_run_id).toBe(run.runId)
  finish()
  await run.completion
  expect(getOpenPersistentGoal(db, 's')).toMatchObject({ status: 'paused', current_run_id: null })
})

it('preserves a goal edited while deletion waits for the running handler', async () => {
  const db = getDB(), goal = createPersistentGoal(db, 's', '原目标')
  let entered!: () => void, finish!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  const release = new Promise<void>(resolve => { finish = resolve })
  const runtime = createGoalRuntime(db, { currentAccount: () => 'owner', requestStop: vi.fn(), handler: async ctx => {
    ctx.res.write('event: config\ndata: {}\n\n'); entered(); await release
    ctx.res.write('event: done\ndata: {"finished":false}\n\n')
  } })
  const run = runtime.start('s', goal.id, goal.version)!
  await started
  const removal = runtime.remove('s', goal.id)
  const active = getOpenPersistentGoal(db, 's')!
  expect(updateOpenGoal(db, 's', goal.id, active.version, '修改后的目标', '新验收')).toBe(true)
  finish()
  await run.completion
  expect(await removal).toEqual({ removed: false, stopped: true, changed: true })
  expect(getOpenPersistentGoal(db, 's')).toMatchObject({ objective: '修改后的目标', acceptance: '新验收', status: 'paused' })
})
