import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useChatStore } from './chat'
vi.mock('@/i18n', () => ({ default: () => ({ global: { t: (key: string) => key } }) }))
vi.mock('./app', () => ({ useAppStore: () => ({ resetCtxUsage: () => {} }) }))
beforeEach(() => { setActivePinia(createPinia()); vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} }) })
afterEach(() => vi.unstubAllGlobals())
it('clears an unsaved queued message when the server confirms it is absent', async () => {
  let method = ''
  vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => { method = String(init?.method); return new Response('', { status: 404 }) }))
  const chat = useChatStore()
  chat.messages.set('a', [{ id: 'queued', role: 'user', content: 'text', createdAt: '2026-01-01' }])
  chat.unsavedMessages.set('a', ['queued'])
  await chat.deleteStoredMessage('a', 'queued', true)
  expect(method).toBe('DELETE')
  expect(chat.messages.get('a')).toEqual([])
  expect(chat.unsavedMessages.has('a')).toBe(false)
  await chat.retryUnsavedMessages('a')
  expect(method).toBe('DELETE')
})
it('retains the queued message if deletion cannot be confirmed', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 503 })))
  const chat = useChatStore()
  chat.messages.set('a', [{ id: 'queued', role: 'user', content: 'text', createdAt: '2026-01-01' }])
  chat.unsavedMessages.set('a', ['queued'])
  await expect(chat.deleteStoredMessage('a', 'queued', true)).rejects.toThrow('HTTP 503')
  expect(chat.messages.get('a')).toHaveLength(1)
  expect(chat.unsavedMessages.get('a')).toEqual(['queued'])
})
