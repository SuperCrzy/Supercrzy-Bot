import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useChatStore } from './chat'
vi.mock('@/i18n', () => ({ default: () => ({ global: { t: (key: string) => key } }) }))
vi.mock('./app', () => ({ useAppStore: () => ({ resetCtxUsage: () => {} }) }))
beforeEach(() => { setActivePinia(createPinia()); vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} }) })
afterEach(() => vi.unstubAllGlobals())
const oldMessages = [{ id: 'first', role: 'user' as const, content: 'old', createdAt: '2026-01-01', branchRevision: 'a'.repeat(64) }, { id: 'last', role: 'assistant' as const, content: 'answer', createdAt: '2026-01-02', branchRevision: 'b'.repeat(64) }]
const replacement = { id: 'new', role: 'user' as const, content: 'new', createdAt: '2026-01-03' }
it('keeps the existing branch when the server rejects the replacement', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 503 })))
  const chat = useChatStore(); chat.messages.set('s', [...oldMessages])
  await expect(chat.replaceStoredBranch('s', 'first', 'last', replacement)).rejects.toThrow()
  expect(chat.messages.get('s')?.map(item => item.id)).toEqual(['first', 'last'])
})
it('updates the local branch only after server confirmation', async () => {
  const send = vi.fn(async (_url: unknown, init: RequestInit) => { const body = JSON.parse(String(init.body)); expect(body.expectedIds).toEqual(['first', 'last']); expect(body.expectedRevisions).toEqual(['a'.repeat(64), 'b'.repeat(64)]); return new Response('', { status: 201 }) })
  vi.stubGlobal('fetch', send)
  const chat = useChatStore(); chat.messages.set('s', [...oldMessages])
  await chat.replaceStoredBranch('s', 'first', 'last', replacement)
  expect(chat.messages.get('s')?.map(item => item.id)).toEqual(['new'])
})
it('recovers a committed replacement when the response is lost without retrying the mutation', async () => {
  let posts = 0, reads = 0
  vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
    if (init?.method === 'POST') { posts++; throw new Error('connection lost') }
    reads++
    return Response.json({ messages: [{ id: 'new', role: 'user', content: 'new', created_at: '2026-01-03', branchRevision: 'c'.repeat(64), attachments: [] }] })
  }))
  const chat = useChatStore(); chat.messages.set('s', [...oldMessages])
  await chat.replaceStoredBranch('s', 'first', 'last', replacement)
  expect(posts).toBe(1)
  expect(reads).toBe(2)
  expect(chat.messages.get('s')?.map(item => item.id)).toEqual(['new'])
})
it('preserves the local branch if a lost response cannot be verified', async () => {
  vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
    if (init?.method === 'POST') throw new Error('connection lost')
    return Response.json({ messages: [] })
  }))
  const chat = useChatStore(); chat.messages.set('s', [...oldMessages])
  await expect(chat.replaceStoredBranch('s', 'first', 'last', replacement)).rejects.toThrow('connection lost')
  expect(chat.messages.get('s')?.map(item => item.id)).toEqual(['first', 'last'])
})
it('does not start the replacement turn if another message appeared after it', async () => {
  const recovered = { id: 'new', role: 'user', content: 'new', created_at: '2026-01-03', branchRevision: 'c'.repeat(64), attachments: [] }
  vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
    if (init?.method === 'POST') throw new Error('connection lost')
    return Response.json({ messages: [recovered, { ...recovered, id: 'later', content: 'later' }] })
  }))
  const chat = useChatStore(); chat.messages.set('s', [...oldMessages])
  await expect(chat.replaceStoredBranch('s', 'first', 'last', replacement)).rejects.toThrow('connection lost')
  expect(chat.messages.get('s')?.map(item => item.id)).toEqual(['new', 'later'])
})
