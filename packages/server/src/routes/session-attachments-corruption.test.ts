import { afterEach, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import Koa from 'koa'
import request from 'supertest'
const state = vi.hoisted(() => ({ db: null as any }))
vi.mock('../services/database', () => ({ getDB: () => state.db }))
import { sessionRouter } from './session'
afterEach(() => state.db?.close())
it('marks corrupt attachment metadata without changing the stored data', async () => {
  state.db = new Database(':memory:')
  state.db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY);
    CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, attachments TEXT, created_at TEXT);
    INSERT INTO sessions VALUES ('s');
    INSERT INTO messages VALUES ('first','s','user','old','{broken','2026-01-01'),('last','s','assistant','answer',NULL,'2026-01-02');`)
  const app = new Koa().use(sessionRouter.routes())
  const response = await request(app.callback()).get('/api/sessions/s')
  expect(response.status).toBe(200)
  expect(response.body.messages[0]).toMatchObject({ attachments: [], attachmentsCorrupt: true })
  expect(response.body.messages[1]).not.toHaveProperty('attachmentsCorrupt')
  expect(state.db.prepare("SELECT attachments FROM messages WHERE id = 'first'").get()).toEqual({ attachments: '{broken' })
})
