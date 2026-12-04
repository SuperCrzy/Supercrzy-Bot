import { afterEach, beforeEach, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CloudTaskStore } from './cloud-task-store'

let db: Database.Database, store: CloudTaskStore
beforeEach(() => { db = new Database(':memory:'); db.pragma('foreign_keys = ON'); store = new CloudTaskStore(db) })
afterEach(() => db.close())
const task = { accountId: 'a', taskId: 'task', targetId: 'cloud-1', environmentId: 'env-1', prompt: '研究资料' }

it('deduplicates requests but rejects reusing an id for a different destination or prompt', () => {
  expect(store.enqueue(task, 100).duplicate).toBe(false)
  expect(store.enqueue(task, 101).duplicate).toBe(true)
  expect(() => store.enqueue({ ...task, targetId: 'cloud-2' }, 102)).toThrow('task_id_conflict')
  expect(store.events('a', 'task').map(event => event.kind)).toEqual(['queued'])
})
it('claims only the requested account and target and prevents duplicate claims', () => {
  store.enqueue(task, 100)
  expect(store.claim('b', 'cloud-1', 2_000, 101)).toBeUndefined()
  expect(store.claim('a', 'cloud-2', 2_000, 101)).toBeUndefined()
  const lease = store.claim('a', 'cloud-1', 2_000, 101)!
  expect(lease.task.environment_id).toBe('env-1')
  expect(store.claim('a', 'cloud-1', 2_000, 102)).toBeUndefined()
  expect(store.finish('b', 'task', lease.token, 'completed', 'result', 200)).toBe(false)
  expect(store.finish('a', 'task', 'wrong', 'completed', 'result', 200)).toBe(false)
  expect(store.finish('a', 'task', lease.token, 'completed', 'result', 200)).toBe(true)
  expect(store.get('a', 'task')?.result).toBe('result')
})
it('runs independent environments in parallel but serializes tasks in the same environment', () => {
  store.enqueue(task, 100)
  store.enqueue({ ...task, taskId: 'same' }, 101)
  store.enqueue({ ...task, taskId: 'other', environmentId: 'env-2' }, 102)
  const first = store.claim('a', 'cloud-1', 2_000, 200)!
  const second = store.claim('a', 'cloud-1', 2_000, 201)!
  expect([first.task.task_id, second.task.task_id]).toEqual(['task', 'other'])
  expect(store.claim('a', 'cloud-1', 2_000, 202)).toBeUndefined()
  expect(store.finish('a', 'task', first.token, 'completed', '', 203)).toBe(true)
  expect(store.claim('a', 'cloud-1', 2_000, 204)?.task.task_id).toBe('same')
})
it('marks an expired execution interrupted without replaying or accepting its stale worker', () => {
  store.enqueue(task, 100)
  const lease = store.claim('a', 'cloud-1', 1_000, 200)!
  expect(store.heartbeat('a', 'task', lease.token, 1_000, 1_200)).toBe(false)
  expect(store.claim('a', 'cloud-1', 1_000, 1_200)).toBeUndefined()
  expect(store.get('a', 'task')?.status).toBe('interrupted')
  expect(store.finish('a', 'task', lease.token, 'completed', 'late', 1_201)).toBe(false)
  expect(store.events('a', 'task').map(event => event.kind)).toEqual(['queued', 'started', 'interrupted'])
})
it('quarantines an expired environment instead of letting a new task share it with a possibly live worker', () => {
  store.enqueue(task, 100)
  store.enqueue({ ...task, taskId: 'next' }, 101)
  store.enqueue({ ...task, taskId: 'separate', environmentId: 'env-2' }, 102)
  const old = store.claim('a', 'cloud-1', 1_000, 200)!
  const next = store.claim('a', 'cloud-1', 1_000, 1_200)!
  expect(next.task.task_id).toBe('separate')
  expect(store.get('a', 'task')?.status).toBe('interrupted')
  expect(store.get('a', 'next')?.status).toBe('queued')
  expect(store.finish('a', 'task', old.token, 'completed', 'late', 1_201)).toBe(false)
  expect(store.claim('a', 'cloud-1', 1_000, 1_202)).toBeUndefined()
})
it('distinguishes a cancellation request from an execution actually stopping', () => {
  store.enqueue(task, 100)
  const lease = store.claim('a', 'cloud-1', 2_000, 101)!
  expect(store.requestCancel('b', 'task', 102)).toBe('unavailable')
  expect(store.requestCancel('a', 'task', 102)).toBe('requested')
  expect(store.requestCancel('a', 'task', 103)).toBe('requested')
  expect(store.get('a', 'task')).toMatchObject({ status: 'running', cancel_requested: 1 })
  expect(store.finish('a', 'task', lease.token, 'cancelled', '', 104)).toBe(true)
  expect(store.events('a', 'task').map(event => event.kind)).toEqual(['queued', 'started', 'cancel_requested', 'cancelled'])
})
it('does not claim a cancellation was delivered after the worker lease expired', () => {
  store.enqueue(task, 100)
  store.claim('a', 'cloud-1', 1_000, 200)
  expect(store.requestCancel('a', 'task', 1_200)).toBe('unavailable')
  expect(store.get('a', 'task')?.status).toBe('interrupted')
})
it('restores events and state after closing and reopening an isolated database', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-task-store-')), path = join(dir, 'tasks.sqlite')
  try {
    const first = new Database(path), a = new CloudTaskStore(first)
    a.enqueue(task, 100)
    const lease = a.claim('a', 'cloud-1', 2_000, 101)!
    a.finish('a', 'task', lease.token, 'completed', '完成', 102)
    const firstPage = a.events('a', 'task', 0, 1)
    first.close()
    const second = new Database(path), b = new CloudTaskStore(second)
    try {
      expect(b.get('a', 'task')).toMatchObject({ status: 'completed', result: '完成' })
      expect(b.get('b', 'task')).toBeUndefined()
      expect(b.events('a', 'task', firstPage[0].sequence).map(event => event.kind)).toEqual(['started', 'completed'])
      expect(b.events('b', 'task')).toEqual([])
    } finally { second.close() }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
