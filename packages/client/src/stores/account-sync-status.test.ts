import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
vi.mock('../services/session-sync', () => ({ pushAllSessions: vi.fn(async () => ({ sessions: 1, items: 2, failures: [] })) }))
import { useAccountStore } from './account'

beforeEach(() => setActivePinia(createPinia()))
afterEach(() => vi.unstubAllGlobals())
it('keeps acknowledged uploads when the follow-up status request fails', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline') }))
  const store = useAccountStore(); store.accountId = 'account-a'; store.unlockedDek = {} as CryptoKey
  expect(await store.syncNow()).toEqual({ sessions: 1, items: 2, failures: [], statusUnavailable: true })
  expect(store.syncing).toBe(false)
})
it('rejects stale results when the account changes during status lookup', async () => {
  let finish!: (response: Response) => void
  vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => String(input) === '/api/account/status'
    ? Promise.resolve(new Response(JSON.stringify({ signedIn: true, accountId: 'account-b', email: '', expiresAt: 1 })))
    : new Promise<Response>(resolve => { finish = resolve })))
  const store = useAccountStore(); store.accountId = 'account-a'; store.unlockedDek = {} as CryptoKey
  const pending = store.syncNow()
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  await store.reload()
  finish(new Response(JSON.stringify({ latestVersion: 20 })))
  await expect(pending).rejects.toThrow('account_changed')
  expect(store.accountId).toBe('account-b')
  expect(store.lastSyncVersion).toBe(0)
})
it('propagates a server-reported account change', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'account_changed' }), { status: 409 })))
  const store = useAccountStore(); store.accountId = 'account-a'; store.unlockedDek = {} as CryptoKey
  await expect(store.syncNow()).rejects.toThrow('account_changed')
})
