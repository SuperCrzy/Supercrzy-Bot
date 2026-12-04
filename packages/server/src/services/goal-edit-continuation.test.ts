import { afterEach, beforeEach, expect, it, vi } from 'vitest'
vi.mock('../config', () => ({ config: { db: { path: ':memory:' } } }))
import { getDB, initDatabase } from './database'
import { createPersistentGoal, getOpenPersistentGoal, updateOpenGoal } from './persistent-goals'
import { GoalCoordinator } from './goal-coordinator'

beforeEach(() => {
  process.env.DB_PATH = ':memory:'
  initDatabase()
  getDB().prepare("INSERT INTO sessions (id, title) VALUES ('s', 'session')").run()
})
afterEach(() => { getDB().close(); delete process.env.DB_PATH })

it('applies a user edit to the next automatic turn without changing the current turn', async () => {
  const db = getDB(), goal = createPersistentGoal(db, 's', '原目标', '原验收')
  let finish!: () => void
  let entered!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  const release = new Promise<void>(resolve => { finish = resolve })
  const received: Array<{ objective: string; acceptance: string }> = []
  const coordinator = new GoalCoordinator(db, async ({ goal: current }) => {
    received.push({ objective: current.objective, acceptance: current.acceptance })
    if (received.length === 1) {
      entered()
      await release
      return { outcome: 'paused', summary: '第一轮已检查', progressFingerprint: 'a'.repeat(64) }
    }
    return { outcome: 'paused', summary: '第二轮已检查' }
  })
  const run = coordinator.start('s', goal.id, goal.version)!
  await started
  const active = getOpenPersistentGoal(db, 's')!
  expect(updateOpenGoal(db, 's', goal.id, active.version, '新目标', '新验收')).toBe(true)
  expect(received).toEqual([{ objective: '原目标', acceptance: '原验收' }])
  finish()
  await run.completion
  expect(received).toEqual([{ objective: '原目标', acceptance: '原验收' }, { objective: '新目标', acceptance: '新验收' }])
  expect(getOpenPersistentGoal(db, 's')).toMatchObject({ objective: '新目标', acceptance: '新验收', status: 'paused', last_result: '第二轮已检查' })
})
