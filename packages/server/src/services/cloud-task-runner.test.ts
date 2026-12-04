import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { CloudTaskStore } from './cloud-task-store'
import { runCloudWorker, runNextCloudTask } from './cloud-task-runner'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let db: Database.Database, store: CloudTaskStore
const task = { accountId: 'a', taskId: 'task', targetId: 'cloud', environmentId: 'env', prompt: '整理资料' }
beforeEach(() => { vi.useFakeTimers(); db = new Database(':memory:'); db.pragma('foreign_keys = ON'); store = new CloudTaskStore(db); store.enqueue(task) })
afterEach(() => { vi.useRealTimers(); db.close() })
it('records a completed task and leaves other targets untouched', async () => {
  const execute = vi.fn(async () => ({ outcome: 'completed' as const, result: '完成' }))
  expect(await runNextCloudTask({ store, accountId: 'a', targetId: 'other', execute })).toEqual({ claimed: false })
  expect(await runNextCloudTask({ store, accountId: 'a', targetId: 'cloud', execute })).toEqual({ claimed: true, recorded: true, outcome: 'completed' })
  expect(store.get('a', 'task')).toMatchObject({ status: 'completed', result: '完成' })
})
it('records ordered progress and rejects progress after the lease ends', async () => {
  let reportLater!: (message: string) => boolean
  await runNextCloudTask({ store, accountId: 'a', targetId: 'cloud', execute: async ({ report }) => {
    reportLater = report
    expect(report('正在打开页面')).toBe(true)
    return { outcome: 'completed', result: '完成' }
  } })
  expect(reportLater('迟到的进度')).toBe(false)
  const events = store.events('a', 'task')
  expect(events.map(event => event.kind)).toEqual(['queued', 'started', 'progress', 'completed'])
  expect(JSON.parse(events[2].payload)).toEqual({ message: '正在打开页面' })
  expect(store.events('a', 'task', events[2].sequence).map(event => event.kind)).toEqual(['completed'])
})
it('rejects progress from another account, a stale token or an expired lease', () => {
  const lease = store.claim('a', 'cloud', 1_000, 100)!
  expect(store.progress('b', 'task', lease.token, 'foreign', 200)).toBe(false)
  expect(store.progress('a', 'task', 'stale', 'stale', 200)).toBe(false)
  expect(store.progress('a', 'task', lease.token, 'expired', 1_100)).toBe(false)
  expect(() => store.progress('a', 'task', lease.token, 'x'.repeat(501), 200)).toThrow('invalid_cloud_progress')
  expect(store.events('a', 'task').map(event => event.kind)).toEqual(['queued', 'started'])
})
it('signals cancellation but records it only after the executor reports it stopped', async () => {
  let finish!: () => void
  const ready = new Promise<void>(resolve => { finish = resolve })
  const running = runNextCloudTask({ store, accountId: 'a', targetId: 'cloud', execute: async ({ signal }) => {
    await new Promise<void>(resolve => signal.addEventListener('abort', () => { finish(); resolve() }, { once: true }))
    return { outcome: 'cancelled', result: '' }
  } })
  expect(store.requestCancel('a', 'task')).toBe('requested')
  expect(store.get('a', 'task')?.status).toBe('running')
  await vi.advanceTimersByTimeAsync(1_000)
  await ready
  expect(await running).toMatchObject({ recorded: true, outcome: 'cancelled' })
  expect(store.get('a', 'task')?.status).toBe('cancelled')
})
it('does not report cancellation if an executor ignores the signal and completes', async () => {
  let finish!: () => void
  const release = new Promise<void>(resolve => { finish = resolve })
  const running = runNextCloudTask({ store, accountId: 'a', targetId: 'cloud', execute: async () => { await release; return { outcome: 'completed', result: '已完成' } } })
  expect(store.requestCancel('a', 'task')).toBe('requested')
  await vi.advanceTimersByTimeAsync(1_000)
  expect(store.get('a', 'task')?.status).toBe('running')
  finish()
  expect(await running).toMatchObject({ outcome: 'completed', recorded: true })
  expect(store.get('a', 'task')?.status).toBe('completed')
})
it('treats an unexpected executor error as interrupted, not safely retryable', async () => {
  const result = await runNextCloudTask({ store, accountId: 'a', targetId: 'cloud', execute: async () => { throw new Error('connection lost') } })
  expect(result).toMatchObject({ outcome: 'interrupted', recorded: true })
  expect(store.get('a', 'task')?.status).toBe('interrupted')
  expect(await runNextCloudTask({ store, accountId: 'a', targetId: 'cloud', execute: vi.fn() })).toEqual({ claimed: false })
})
it('continues on an independent worker connection after the submitting connection closes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-runner-')), path = join(dir, 'tasks.sqlite')
  try {
    const submitter = new Database(path), submitted = new CloudTaskStore(submitter)
    submitted.enqueue(task)
    const workerDb = new Database(path), worker = new CloudTaskStore(workerDb)
    let finish!: () => void
    const release = new Promise<void>(resolve => { finish = resolve })
    const running = runNextCloudTask({ store: worker, accountId: 'a', targetId: 'cloud', execute: async () => { await release; return { outcome: 'completed', result: '云端结果' } } })
    submitter.close()
    finish()
    expect(await running).toMatchObject({ claimed: true, recorded: true })
    workerDb.close()
    const reopened = new Database(path)
    try { expect(new CloudTaskStore(reopened).get('a', 'task')).toMatchObject({ status: 'completed', result: '云端结果' }) }
    finally { reopened.close() }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
it('runs queued tasks sequentially and stops polling promptly when shut down', async () => {
  store.enqueue({ ...task, taskId: 'second' })
  const shutdown = new AbortController()
  const seen: string[] = []
  const worker = runCloudWorker({ store, accountId: 'a', targetId: 'cloud', shutdown: shutdown.signal, execute: async ({ task }) => { seen.push(task.task_id); return { outcome: 'completed', result: '完成' } } })
  await vi.advanceTimersByTimeAsync(0)
  expect(seen).toEqual(['task', 'second'])
  expect(store.get('a', 'second')?.status).toBe('completed')
  shutdown.abort()
  await worker
})
it('requests running work to stop on shutdown but does not call it a user cancellation', async () => {
  const shutdown = new AbortController()
  let finish!: () => void
  const stopped = new Promise<void>(resolve => { finish = resolve })
  const worker = runCloudWorker({ store, accountId: 'a', targetId: 'cloud', shutdown: shutdown.signal, execute: async ({ signal }) => {
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    await stopped
    return { outcome: 'cancelled', result: '' }
  } })
  shutdown.abort()
  expect(store.get('a', 'task')?.status).toBe('running')
  finish()
  await worker
  expect(store.get('a', 'task')?.status).toBe('interrupted')
})
