import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import Koa from 'koa'
import bodyParser from 'koa-bodyparser'
import request from 'supertest'
vi.mock('../config', () => ({ config: { db: { path: ':memory:' }, deepseek: { apiKey: '', baseUrl: 'https://example.invalid', defaultModel: 'test' }, workspaceDir: '' } }))
vi.mock('../services/agent', () => ({ runAgentLoop: vi.fn(), requestStop: vi.fn() }))
vi.mock('../services/account-store', () => ({ isSignedIn: () => true, readSession: () => ({ accountId: 'owner' }), onSessionChange: () => () => {} }))
vi.mock('../services/ai-browser', () => ({ closeBrowserForSession: vi.fn() }))
import { initDatabase, getDB } from '../services/database'
import { createPersistentGoal, claimGoalRun, updateOpenGoal } from '../services/persistent-goals'
import { persistentGoalsRouter } from './persistent-goals'
const app = new Koa(); app.use(bodyParser()); app.use(persistentGoalsRouter.routes())
beforeEach(() => { process.env.DB_PATH = ':memory:'; initDatabase(); getDB().prepare("INSERT INTO sessions (id, title) VALUES ('s', 'test')").run() })
afterEach(() => { getDB().close(); delete process.env.DB_PATH })
it('reports an owned run as still running instead of claiming its goal is missing', async () => {
  const db = getDB(), goal = createPersistentGoal(db, 's', '目标')
  claimGoalRun(db, 's', goal.id, goal.version)
  const response = await request(app.callback()).post(`/api/sessions/s/goal/${goal.id}/delete`)
  expect(response.status).toBe(409)
  expect(response.body.error).toBe('goal_still_running')
  expect(db.prepare('SELECT current_run_id FROM persistent_goals WHERE id = ?').get(goal.id)).toMatchObject({ current_run_id: expect.any(String) })
})

it('rejects an outdated reviewed version without deleting or stopping the goal', async () => {
  const db = getDB(), goal = createPersistentGoal(db, 's', '原目标')
  expect(updateOpenGoal(db, 's', goal.id, goal.version, '新目标', '')).toBe(true)
  const response = await request(app.callback()).post(`/api/sessions/s/goal/${goal.id}/delete`).send({ version: goal.version })
  expect(response.status).toBe(409)
  expect(response.body.error).toBe('goal_changed')
  expect(db.prepare('SELECT objective FROM persistent_goals WHERE id = ?').get(goal.id)).toEqual({ objective: '新目标' })
})
