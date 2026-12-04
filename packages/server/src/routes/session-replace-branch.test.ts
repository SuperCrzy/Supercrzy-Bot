import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import Koa from 'koa'
import bodyParser from 'koa-bodyparser'
import request from 'supertest'
import { createHash } from 'node:crypto'
const state = vi.hoisted(() => ({ db: null as any }))
vi.mock('../services/database', () => ({ getDB: () => state.db }))
import { sessionRouter } from './session'
const app = new Koa(); app.use(bodyParser()); app.use(sessionRouter.routes())
beforeEach(() => {
  state.db = new Database(':memory:')
  state.db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, updated_at TEXT);
    CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, attachments TEXT, created_at TEXT DEFAULT (datetime('now')));
    CREATE TABLE uploads (id TEXT PRIMARY KEY, session_id TEXT);
    INSERT INTO sessions (id) VALUES ('s');
    INSERT INTO messages (id,session_id,role,content,created_at) VALUES ('first','s','user','old','2026-01-01'),('last','s','assistant','answer','2026-01-02');`)
})
afterEach(() => state.db.close())
const rev = (role: string, content: string) => createHash('sha256').update(JSON.stringify([role, content, null])).digest('hex')
const body = { fromId: 'first', expectedTailId: 'last', expectedIds: ['first', 'last'], expectedRevisions: [rev('user', 'old'), rev('assistant', 'answer')], message: { id: 'new', content: 'new message' } }
it('replaces the branch and retains the original chronological position', async () => {
  const response = await request(app.callback()).post('/api/sessions/s/messages/replace-branch').send(body)
  expect(response.status).toBe(201)
  expect(state.db.prepare('SELECT id, content, created_at FROM messages ORDER BY created_at, rowid').all()).toEqual([{ id: 'new', content: 'new message', created_at: '2026-01-01' }])
})
it('rolls back the deletion when inserting the replacement fails', async () => {
  state.db.exec("CREATE TRIGGER reject_new BEFORE INSERT ON messages WHEN NEW.id = 'new' BEGIN SELECT RAISE(FAIL, 'failure'); END")
  const response = await request(app.callback()).post('/api/sessions/s/messages/replace-branch').send(body)
  expect(response.status).toBe(500)
  expect(state.db.prepare('SELECT id FROM messages ORDER BY rowid').all()).toEqual([{ id: 'first' }, { id: 'last' }])
})
it('refuses a stale tail instead of deleting new messages', async () => {
  state.db.prepare("INSERT INTO messages (id,session_id,role,content,created_at) VALUES ('later','s','user','later','2026-01-03')").run()
  const response = await request(app.callback()).post('/api/sessions/s/messages/replace-branch').send(body)
  expect(response.status).toBe(409)
  expect(state.db.prepare('SELECT count(*) AS n FROM messages').get()).toEqual({ n: 3 })
})
it('refuses an unseen change within the branch even if the tail is unchanged', async () => {
  state.db.prepare("INSERT INTO messages (id,session_id,role,content,created_at) VALUES ('middle','s','user','unseen','2026-01-01 12:00:00')").run()
  const response = await request(app.callback()).post('/api/sessions/s/messages/replace-branch').send(body)
  expect(response.status).toBe(409)
  expect(state.db.prepare('SELECT count(*) AS n FROM messages').get()).toEqual({ n: 3 })
})
it('refuses changed content with the same message id', async () => {
  state.db.prepare("UPDATE messages SET content = 'changed elsewhere' WHERE id = 'last'").run()
  const response = await request(app.callback()).post('/api/sessions/s/messages/replace-branch').send(body)
  expect(response.status).toBe(409)
  expect(state.db.prepare("SELECT content FROM messages WHERE id = 'last'").get()).toEqual({ content: 'changed elsewhere' })
})
it('issues revisions with session history and detects later attachment changes', async () => {
  const history = await request(app.callback()).get('/api/sessions/s')
  expect(history.status).toBe(200)
  const expectedRevisions = history.body.messages.map((message: any) => message.branchRevision)
  expect(expectedRevisions).toEqual(body.expectedRevisions)
  state.db.prepare("UPDATE messages SET attachments = ? WHERE id = 'first'").run(JSON.stringify([{ id: 'new-file' }]))
  const response = await request(app.callback()).post('/api/sessions/s/messages/replace-branch').send({ ...body, expectedRevisions })
  expect(response.status).toBe(409)
  expect(state.db.prepare('SELECT count(*) AS n FROM messages').get()).toEqual({ n: 2 })
})
