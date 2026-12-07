import { afterEach, expect, it, vi } from 'vitest'
import { effectScope, ref } from 'vue'
import { isQueueAttachment, selectQueueBatch, useSessionQueue } from './useSessionQueue'

afterEach(() => vi.unstubAllGlobals())
it('restores unsent messages only for the same account and session after remount', () => {
  const storage = new Map<string, string>()
  vi.stubGlobal('sessionStorage', { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v), removeItem: (k: string) => storage.delete(k) })
  const session = ref<string | null>('a'), account = ref('user-1')
  const first = effectScope(), queue = first.run(() => useSessionQueue(() => session.value, () => account.value))!
  queue.value.push({ id: 'm', text: '待发送内容' })
  first.stop()
  const second = effectScope(), restored = second.run(() => useSessionQueue(() => session.value, () => account.value))!
  expect(restored.value).toEqual([{ id: 'm', text: '待发送内容' }])
  account.value = 'user-2'
  expect(restored.value).toEqual([])
  account.value = 'user-1'; session.value = 'b'
  expect(restored.value).toEqual([])
  session.value = 'a'
  expect(restored.value).toEqual([{ id: 'm', text: '待发送内容' }])
  restored.value.splice(0)
  second.stop()
  const third = effectScope(), cleared = third.run(() => useSessionQueue(() => session.value, () => account.value))!
  expect(cleared.value).toEqual([])
  third.stop()
})
it('keeps queue switching usable when browser storage throws', () => {
  vi.stubGlobal('sessionStorage', { getItem: () => { throw new Error('denied') }, setItem: () => { throw new Error('denied') }, removeItem: () => { throw new Error('denied') } })
  const session = ref<string | null>('a'), scope = effectScope()
  const queue = scope.run(() => useSessionQueue(() => session.value, () => 'user'))!
  queue.value.push({ id: 'm', text: 'draft' })
  session.value = 'b'; session.value = 'a'
  expect(queue.value).toEqual([{ id: 'm', text: 'draft' }])
  scope.stop()
})
it('removes confirmed messages from their original account and session after switching', () => {
  const storage = new Map<string, string>()
  vi.stubGlobal('sessionStorage', { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v), removeItem: (k: string) => storage.delete(k) })
  const session = ref<string | null>('a'), account = ref('user-1'), scope = effectScope()
  const queue = scope.run(() => useSessionQueue(() => session.value, () => account.value))!
  queue.value.push({ id: 'sent', text: 'confirmed' }, { id: 'keep', text: 'still pending' })
  session.value = 'b'
  queue.value.push({ id: 'other', text: 'other session' })
  queue.removeForSession('a', 'user-1', ['sent'])
  expect(queue.value).toEqual([{ id: 'other', text: 'other session' }])
  session.value = 'a'
  expect(queue.value).toEqual([{ id: 'keep', text: 'still pending' }])
  scope.stop()
  const reloaded = effectScope(), restored = reloaded.run(() => useSessionQueue(() => session.value, () => account.value))!
  expect(restored.value).toEqual([{ id: 'keep', text: 'still pending' }])
  reloaded.stop()
})

it('restores queued attachment metadata and keeps file-bearing messages in order', () => {
  const storage = new Map<string, string>()
  vi.stubGlobal('sessionStorage', { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v), removeItem: (k: string) => storage.delete(k) })
  const file = { id: 'f', name: '图.png', type: 'image/png', size: 5, url: '/api/upload/files/file.png', ocrTexts: ['文本'] }
  expect(isQueueAttachment(file)).toBe(true)
  expect(isQueueAttachment({ ...file, url: 'blob:temporary' })).toBe(false)
  const first = effectScope(), queue = first.run(() => useSessionQueue(() => 'a', () => 'user'))!
  queue.value.push({ id: 'one', text: '图片一', attachments: [file] }, { id: 'two', text: '另一个问题' })
  expect(queue.isDurable()).toBe(true)
  expect(selectQueueBatch(queue.value).map(item => item.id)).toEqual(['one'])
  first.stop()
  const second = effectScope(), restored = second.run(() => useSessionQueue(() => 'a', () => 'user'))!
  expect(restored.value[0].attachments).toEqual([file])
  expect(restored.value[1].text).toBe('另一个问题')
  second.stop()
})
it('retains text but refuses silently dropping malformed stored attachments', () => {
  const key = `scz-queued-messages:${JSON.stringify(['user', 'a'])}`
  const storage = new Map([[key, JSON.stringify([{ id: 'one', text: '保留问题', attachments: [{ url: 'blob:expired' }] }])]])
  vi.stubGlobal('sessionStorage', { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v), removeItem: (k: string) => storage.delete(k) })
  const scope = effectScope(), queue = scope.run(() => useSessionQueue(() => 'a', () => 'user'))!
  expect(queue.value).toEqual([{ id: 'one', text: '保留问题', attachmentError: true }])
  scope.stop()
})

it('keeps a converted original marked as user text after queue restoration', () => {
  const storage = new Map<string, string>()
  vi.stubGlobal('sessionStorage', { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v), removeItem: (k: string) => storage.delete(k) })
  const file = { id: 'long', name: 'long-message.md', type: 'text/markdown', size: 3001, url: '/api/upload/files/long.md', source: 'auto_text' as const }
  const first = effectScope(), queue = first.run(() => useSessionQueue(() => 'a', () => 'user'))!
  queue.value.push({ id: 'one', text: '附件是原文', attachments: [file] })
  expect(queue.isDurable()).toBe(true)
  first.stop()
  const second = effectScope(), restored = second.run(() => useSessionQueue(() => 'a', () => 'user'))!
  expect(restored.value[0].attachments).toEqual([file])
  expect(selectQueueBatch(restored.value)).toHaveLength(1)
  second.stop()
})
