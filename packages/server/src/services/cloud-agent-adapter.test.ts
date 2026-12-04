import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { CloudTaskStore } from './cloud-task-store'
import { runNextCloudTask } from './cloud-task-runner'
import { makeCloudAgentExecutor } from './cloud-agent-adapter'
import { reserveRemoteTask } from './remote-task-bridge'

let db: Database.Database, store: CloudTaskStore
beforeEach(() => {
  db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  db.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT NOT NULL, updated_at TEXT DEFAULT (datetime('now'))); CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id), role TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT DEFAULT (datetime('now')))")
  store = new CloudTaskStore(db)
  store.enqueue({ accountId: 'a', taskId: 'one', targetId: 'cloud', environmentId: 'env', prompt: '整理资料' })
})
afterEach(() => db.close())
it('runs the real bridge, persists its answer and reports progress without copying model contents into progress', async () => {
  const fetcher = vi.fn(async () => new Response('event: content\ndata: {"content":"已整理"}\n\nevent: done\ndata: {"finished":true}\n\n'))
  const execute = makeCloudAgentExecutor({ db, baseUrl: 'http://127.0.0.1:3000', requestStop: vi.fn(), fetcher })
  expect(await runNextCloudTask({ store, accountId: 'a', targetId: 'cloud', execute })).toMatchObject({ outcome: 'completed', recorded: true })
  expect(store.get('a', 'one')).toMatchObject({ status: 'completed', result: '已整理' })
  expect(store.events('a', 'one').map(event => event.kind)).toEqual(['queued', 'started', 'progress', 'completed'])
  expect(fetcher).toHaveBeenCalledOnce()
})
it('does not reuse a user-controlled remote task ID and keeps its own mapping stable', async () => {
  reserveRemoteTask(db, { accountId: 'a', taskId: 'cloud:one', prompt: '整理资料' })
  const fetcher = vi.fn(async () => new Response('event: content\ndata: {"content":"云端结果"}\n\nevent: done\ndata: {"finished":true}\n\n'))
  const execute = makeCloudAgentExecutor({ db, baseUrl: 'http://127.0.0.1:3000', requestStop: vi.fn(), fetcher })
  const lease = store.claim('a', 'cloud', 15_000)!
  const input = { task: lease.task, signal: new AbortController().signal, report: () => true }
  expect(await execute(input)).toEqual({ outcome: 'completed', result: '云端结果' })
  expect(await execute(input)).toEqual({ outcome: 'completed', result: '云端结果' })
  expect(fetcher).toHaveBeenCalledOnce()
  const mapping = db.prepare("SELECT bridge_id FROM cloud_agent_bridge_ids WHERE account_id = 'a' AND task_id = 'one'").get() as { bridge_id: string }
  expect(mapping.bridge_id).not.toBe('cloud:one')
  expect(db.prepare('SELECT status FROM remote_bridge_runs WHERE task_id = ?').get('cloud:one')).toEqual({ status: 'running' })
  await expect(execute({ ...input, task: { ...input.task, environment_id: 'different' } })).rejects.toThrow('cloud_bridge_task_conflict')
})
it('treats a disconnected Agent stream as interrupted instead of retrying', async () => {
  const fetcher = vi.fn(async () => new Response('event: content_chunk\ndata: {"text":"partial"}\n\n'))
  const execute = makeCloudAgentExecutor({ db, baseUrl: 'http://127.0.0.1:3000', requestStop: vi.fn(), fetcher })
  expect(await runNextCloudTask({ store, accountId: 'a', targetId: 'cloud', execute })).toMatchObject({ outcome: 'interrupted', recorded: true })
  expect(store.get('a', 'one')?.status).toBe('interrupted')
  expect(fetcher).toHaveBeenCalledOnce()
})
it('fails closed on retry when the post-execution durability write fails', async () => {
  const fetcher = vi.fn(async () => new Response('event: done\ndata: {"finished":true}\n\n'))
  const execute = makeCloudAgentExecutor({ db, baseUrl: 'http://127.0.0.1:3000', requestStop: vi.fn(), fetcher })
  const lease = store.claim('a', 'cloud', 15_000)!
  const input = { task: lease.task, signal: new AbortController().signal, report: () => true }
  db.exec("CREATE TRIGGER fail_settlement BEFORE UPDATE OF execution_settled ON cloud_agent_bridge_ids BEGIN SELECT RAISE(FAIL, 'disk write failed'); END")
  await expect(execute(input)).rejects.toThrow('disk write failed')
  db.exec('DROP TRIGGER fail_settlement')
  expect(await execute(input)).toEqual({ outcome: 'interrupted', result: '' })
  expect(fetcher).toHaveBeenCalledOnce()
})
it.each([
  ['question', 'event: question\ndata: {"id":"q1","question":"sensitive"}\n\n'],
  ['approval', 'event: tool_call\ndata: {"id":"t1","status":"pending","arguments":"secret"}\n\n'],
])('stops rather than claiming success when cloud %s has no response channel', async (_kind, frame) => {
  const fetcher = vi.fn(async () => new Response(`${frame}event: done\ndata: {"finished":true}\n\n`))
  const requestStop = vi.fn()
  const execute = makeCloudAgentExecutor({ db, baseUrl: 'http://127.0.0.1:3000', requestStop, fetcher })
  expect(await runNextCloudTask({ store, accountId: 'a', targetId: 'cloud', execute })).toMatchObject({ outcome: 'interrupted', recorded: true })
  expect(requestStop).toHaveBeenCalledOnce()
  const events = store.events('a', 'one')
  expect(events.map(event => event.kind)).toEqual(['queued', 'started', 'progress', 'progress', 'interrupted'])
  expect(JSON.stringify(events)).not.toContain('secret')
  expect(JSON.stringify(events)).not.toContain('sensitive')
  const task = store.get('a', 'one')!
  expect(await execute({ task, signal: new AbortController().signal, report: () => true })).toEqual({ outcome: 'interrupted', result: '' })
  expect(fetcher).toHaveBeenCalledOnce()
})
it('signals the actual Agent on cancellation and waits for its terminal response', async () => {
  let respond!: (response: Response) => void
  const fetcher = vi.fn(() => new Promise<Response>(resolve => { respond = resolve }))
  const requestStop = vi.fn()
  const execute = makeCloudAgentExecutor({ db, baseUrl: 'http://127.0.0.1:3000', requestStop, fetcher })
  vi.useFakeTimers()
  try {
    const running = runNextCloudTask({ store, accountId: 'a', targetId: 'cloud', execute })
    expect(store.requestCancel('a', 'one')).toBe('requested')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(requestStop).toHaveBeenCalledOnce()
    expect(store.get('a', 'one')?.status).toBe('running')
    respond(new Response('event: task_state\ndata: {"status":"cancelled"}\n\nevent: done\ndata: {"finished":true}\n\n'))
    expect(await running).toMatchObject({ outcome: 'cancelled', recorded: true })
  } finally { vi.useRealTimers() }
})

it('keeps the task interrupted if its stop callback throws and waits for settlement', async () => {
  let respond!: (response: Response) => void
  const fetcher = vi.fn(() => new Promise<Response>(resolve => { respond = resolve }))
  const requestStop = vi.fn(() => { throw new Error('stop failed') })
  const execute = makeCloudAgentExecutor({ db, baseUrl: 'http://127.0.0.1:3000', requestStop, fetcher })
  vi.useFakeTimers()
  try {
    const running = runNextCloudTask({ store, accountId: 'a', targetId: 'cloud', execute })
    expect(store.requestCancel('a', 'one')).toBe('requested')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(requestStop).toHaveBeenCalledOnce()
    expect(store.get('a', 'one')?.status).toBe('running')
    respond(new Response('event: done\ndata: {"finished":true}\n\n'))
    expect(await running).toMatchObject({ outcome: 'interrupted', recorded: true })
    expect(store.get('a', 'one')?.status).toBe('interrupted')
  } finally { vi.useRealTimers() }
})

it('waits for an async stop failure before settling the task', async () => {
  let respond!: (response: Response) => void
  let failStop!: (error: Error) => void
  const fetcher = vi.fn(() => new Promise<Response>(resolve => { respond = resolve }))
  const requestStop = vi.fn(() => new Promise<void>((_resolve, reject) => { failStop = reject }))
  const execute = makeCloudAgentExecutor({ db, baseUrl: 'http://127.0.0.1:3000', requestStop, fetcher })
  vi.useFakeTimers()
  try {
    const running = runNextCloudTask({ store, accountId: 'a', targetId: 'cloud', execute })
    expect(store.requestCancel('a', 'one')).toBe('requested')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(requestStop).toHaveBeenCalledOnce()
    respond(new Response('event: done\ndata: {"finished":true}\n\n'))
    await vi.advanceTimersByTimeAsync(0)
    expect(store.get('a', 'one')?.status).toBe('running')
    failStop(new Error('async stop failed'))
    expect(await running).toMatchObject({ outcome: 'interrupted', recorded: true })
  } finally { vi.useRealTimers() }
})
