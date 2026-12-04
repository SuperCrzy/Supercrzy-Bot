import { afterEach, beforeEach, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import Koa from 'koa'
import bodyParser from 'koa-bodyparser'
import request from 'supertest'
import { CloudTaskStore } from '../services/cloud-task-store'
import { runNextCloudTask } from '../services/cloud-task-runner'
import { createCloudTasksRouter } from './cloud-tasks'

let db: Database.Database, store: CloudTaskStore, app: Koa
beforeEach(() => {
  db = new Database(':memory:'); db.pragma('foreign_keys = ON'); store = new CloudTaskStore(db)
  const router = createCloudTasksRouter({
    store,
    authenticate: ctx => ctx.get('Authorization') === 'Bearer test-a' ? 'account-a' : ctx.get('Authorization') === 'Bearer test-b' ? 'account-b' : null,
    resolveTarget: (account, target) => account === 'account-a' && target === 'cloud-a' ? { environmentId: 'env-a', ready: true } : account === 'account-a' && target === 'offline' ? { environmentId: 'env-offline', ready: false } : null,
  })
  app = new Koa(); app.use(bodyParser()); app.use(router.routes())
})
afterEach(() => db.close())
const body = { taskId: 'task-1', targetId: 'cloud-a', prompt: '整理资料' }
const endpoint = '/api/cloud-tasks'
it('recovers a bounded task list after reconnect, without leaking other accounts or results', async () => {
  for (let i = 0; i < 52; i++) store.enqueue({ accountId: 'account-a', taskId: `task-${i}`, targetId: 'cloud-a', environmentId: `env-${i}`, prompt: 'private prompt' }, i)
  store.enqueue({ accountId: 'account-b', taskId: 'foreign', targetId: 'cloud-a', environmentId: 'foreign', prompt: 'private' }, 100)
  const page = await request(app.callback()).get(endpoint).set('Authorization', 'Bearer test-a')
  expect(page.status).toBe(200)
  expect(page.body.tasks).toHaveLength(50)
  expect(page.body.tasks[0].id).toBe('task-51')
  expect(page.body.tasks[0]).not.toHaveProperty('result')
  expect(page.body.tasks[0]).not.toHaveProperty('prompt')
  const next = await request(app.callback()).get(`${endpoint}?before=${page.body.nextBefore}`).set('Authorization', 'Bearer test-a')
  expect(next.body.tasks.map((task: any) => task.id)).toEqual(['task-1', 'task-0'])
  expect(next.body.nextBefore).toBeNull()
  expect((await request(app.callback()).get(`${endpoint}?before=0`).set('Authorization', 'Bearer test-a')).status).toBe(400)
  expect((await request(app.callback()).get(endpoint)).status).toBe(401)
})
it('marks expired workers interrupted when rediscovering tasks', async () => {
  store.enqueue({ accountId: 'account-a', taskId: 'old-list', targetId: 'cloud-a', environmentId: 'env-a', prompt: 'old' }, 100)
  store.claim('account-a', 'cloud-a', 1_000, 200)
  const response = await request(app.callback()).get(endpoint).set('Authorization', 'Bearer test-a')
  expect(response.body.tasks[0].status).toBe('interrupted')
})
it('requires authentication and rejects unavailable or unowned targets', async () => {
  expect((await request(app.callback()).post(endpoint).send(body)).status).toBe(401)
  expect((await request(app.callback()).post(endpoint).set('Authorization', 'Bearer test-b').send(body)).status).toBe(404)
  expect((await request(app.callback()).post(endpoint).set('Authorization', 'Bearer test-a').send({ ...body, targetId: 'offline' })).status).toBe(503)
  expect(store.get('account-a', 'task-1')).toBeUndefined()
})
it('returns the original receipt on retry even when the target no longer resolves', async () => {
  store.enqueue({ accountId: 'account-a', taskId: 'lost-receipt', targetId: 'removed', environmentId: 'original-env', prompt: '整理资料' })
  const retry = await request(app.callback()).post(endpoint).set('Authorization', 'Bearer test-a').send({ taskId: 'lost-receipt', targetId: 'removed', prompt: '整理资料' })
  expect(retry.status).toBe(200)
  expect(retry.body).toMatchObject({ duplicate: true, task: { id: 'lost-receipt', environmentId: 'original-env', status: 'queued' } })
  expect((await request(app.callback()).post(endpoint).set('Authorization', 'Bearer test-a').send({ taskId: 'lost-receipt', targetId: 'removed', prompt: '不同内容' })).status).toBe(409)
  expect((await request(app.callback()).post(endpoint).set('Authorization', 'Bearer test-b').send({ taskId: 'lost-receipt', targetId: 'removed', prompt: '整理资料' })).status).toBe(404)
  expect(store.events('account-a', 'lost-receipt').map(event => event.kind)).toEqual(['queued'])
})
it('recovers a receipt committed while target lookup is in flight', async () => {
  const router = createCloudTasksRouter({
    store, authenticate: () => 'account-a',
    resolveTarget: async () => {
      store.enqueue({ accountId: 'account-a', taskId: 'race', targetId: 'cloud-a', environmentId: 'env-a', prompt: '整理资料' })
      return null
    },
  })
  const other = new Koa().use(bodyParser()).use(router.routes())
  const response = await request(other.callback()).post(endpoint).send({ taskId: 'race', targetId: 'cloud-a', prompt: '整理资料' })
  expect(response.status).toBe(200)
  expect(response.body).toMatchObject({ duplicate: true, task: { id: 'race', environmentId: 'env-a' } })
})
it('returns interrupted on retry when the original worker lease expired', async () => {
  store.enqueue({ accountId: 'account-a', taskId: 'retry-expired', targetId: 'cloud-a', environmentId: 'env-a', prompt: '整理资料' }, 100)
  const lease = store.claim('account-a', 'cloud-a', 1_000, 200)!
  const response = await request(app.callback()).post(endpoint).set('Authorization', 'Bearer test-a').send({ taskId: 'retry-expired', targetId: 'cloud-a', prompt: '整理资料' })
  expect(response.status).toBe(200)
  expect(response.body).toMatchObject({ duplicate: true, task: { status: 'interrupted' } })
  expect(store.finish('account-a', 'retry-expired', lease.token, 'completed', 'late')).toBe(false)
  expect(store.events('account-a', 'retry-expired').map(event => event.kind)).toEqual(['queued', 'started', 'interrupted'])
})
it('uses the authenticated owner and server-selected environment, not client-supplied values', async () => {
  const response = await request(app.callback()).post(endpoint).set('Authorization', 'Bearer test-a').send({ ...body, accountId: 'account-b', environmentId: 'foreign' })
  expect(response.status).toBe(202)
  expect(response.body.task).toMatchObject({ targetId: 'cloud-a', environmentId: 'env-a', status: 'queued' })
  expect(response.body.task).not.toHaveProperty('lease_token')
  expect(store.get('account-b', 'task-1')).toBeUndefined()
  expect((await request(app.callback()).get(`${endpoint}/task-1`).set('Authorization', 'Bearer test-b')).status).toBe(404)
  expect((await request(app.callback()).post(`${endpoint}/task-1/cancel`).set('Authorization', 'Bearer test-b')).status).toBe(404)
})
it('deduplicates, exposes account-scoped events, and reports cancellation accurately', async () => {
  const first = await request(app.callback()).post(endpoint).set('Authorization', 'Bearer test-a').send(body)
  expect(first.status).toBe(202)
  expect((await request(app.callback()).post(endpoint).set('Authorization', 'Bearer test-a').send(body)).body.duplicate).toBe(true)
  expect((await request(app.callback()).post(endpoint).set('Authorization', 'Bearer test-a').send({ ...body, prompt: '不同内容' })).status).toBe(409)
  const run = store.claim('account-a', 'cloud-a', 5_000)!
  const cancel = await request(app.callback()).post(`${endpoint}/task-1/cancel`).set('Authorization', 'Bearer test-a')
  expect(cancel.status).toBe(202)
  expect(cancel.body.result).toBe('requested')
  expect(store.get('account-a', 'task-1')?.status).toBe('running')
  expect(store.finish('account-a', 'task-1', run.token, 'cancelled', '')).toBe(true)
  const events = await request(app.callback()).get(`${endpoint}/task-1/events`).set('Authorization', 'Bearer test-a')
  expect(events.body.events.map((event: any) => event.kind)).toEqual(['queued', 'started', 'cancel_requested', 'cancelled'])
  expect(events.headers['cache-control']).toBe('no-store')
  expect((await request(app.callback()).get(`${endpoint}/task-1/events?after=-1`).set('Authorization', 'Bearer test-a')).status).toBe(400)
})
it('shows a lost worker as interrupted and keeps its environment quarantined', async () => {
  store.enqueue({ accountId: 'account-a', taskId: 'old', targetId: 'cloud-a', environmentId: 'env-a', prompt: 'old' }, 100)
  const old = store.claim('account-a', 'cloud-a', 1_000, 200)!
  store.enqueue({ accountId: 'account-a', taskId: 'next', targetId: 'cloud-a', environmentId: 'env-a', prompt: 'next' }, 201)
  const response = await request(app.callback()).get(`${endpoint}/old`).set('Authorization', 'Bearer test-a')
  expect(response.body.task.status).toBe('interrupted')
  expect(store.claim('account-a', 'cloud-a', 1_000)).toBeUndefined()
  expect(store.finish('account-a', 'old', old.token, 'completed', 'late')).toBe(false)
  const events = await request(app.callback()).get(`${endpoint}/old/events`).set('Authorization', 'Bearer test-a')
  expect(events.body.events.at(-1).kind).toBe('interrupted')
})
it('lets a worker finish after the submitting HTTP request has ended', async () => {
  const submitted = await request(app.callback()).post(endpoint).set('Authorization', 'Bearer test-a').send(body)
  expect(submitted.status).toBe(202)
  const run = await runNextCloudTask({ store, accountId: 'account-a', targetId: 'cloud-a', execute: async ({ task, report }) => { report('正在读取页面'); return { outcome: 'completed', result: `处理：${task.prompt}` } } })
  expect(run).toMatchObject({ claimed: true, recorded: true, outcome: 'completed' })
  const result = await request(app.callback()).get(`${endpoint}/task-1`).set('Authorization', 'Bearer test-a')
  expect(result.body.task).toMatchObject({ status: 'completed', result: '处理：整理资料' })
  const events = await request(app.callback()).get(`${endpoint}/task-1/events`).set('Authorization', 'Bearer test-a')
  expect(events.body.events.map((event: any) => event.kind)).toEqual(['queued', 'started', 'progress', 'completed'])
  expect(events.body.events[2].payload).toEqual({ message: '正在读取页面' })
  expect((await request(app.callback()).get(`${endpoint}/task-1/events`).set('Authorization', 'Bearer test-b')).status).toBe(404)
  expect((await request(app.callback()).get(`${endpoint}/task-1`).set('Authorization', 'Bearer test-b')).status).toBe(404)
})
