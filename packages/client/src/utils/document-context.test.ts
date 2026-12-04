import { afterEach, expect, it, vi } from 'vitest'
import { documentContext, documentHistoryContext } from './document-context'

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })
const file = { id: 'a/b', name: 'notes.txt', type: 'text/plain', size: 3, url: '/api/upload/files/f' }
it('reads text for the selected upload and labels it as untrusted', async () => {
  const fetchMock = vi.fn().mockResolvedValue(Response.json({ readable: true, content: 'hello' }))
  vi.stubGlobal('fetch', fetchMock)
  const result = await documentContext([file])
  expect(fetchMock).toHaveBeenCalledWith('/api/upload/read/a%2Fb', expect.objectContaining({ cache: 'no-store' }))
  expect(result.text).toContain('hello')
  expect(result.text).toContain('untrusted data')
  expect(result.unavailable).toBe(false)
})
it('marks unsupported and truncated documents without inventing content', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ readable: false })).mockResolvedValueOnce(Response.json({ readable: true, content: 'x'.repeat(25_000) })))
  const result = await documentContext([file, { ...file, id: 'b' }])
  expect(result.unavailable).toBe(true)
  expect(result.text).toContain('(excerpt, truncated)')
  expect(result.text).not.toContain('x'.repeat(20_001))
})
it('restores a previous document for follow-up questions and preserves message attribution', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ readable: true, content: 'earlier document' })))
  const result = await documentHistoryContext([{ id: 'original', files: [file] }, { id: 'followup', files: [] }])
  expect(result.contexts.get('original')?.text).toContain('earlier document')
  expect(result.contexts.has('followup')).toBe(false)
  expect(result.unavailable).toBe(false)
})
it('prioritizes recent documents within the shared file and text limits', async () => {
  const fetchMock = vi.fn().mockImplementation(async () => Response.json({ readable: true, content: 'x'.repeat(6_000) }))
  vi.stubGlobal('fetch', fetchMock)
  const result = await documentHistoryContext(Array.from({ length: 6 }, (_, i) => ({ id: String(i), files: [{ ...file, id: String(i) }] })))
  expect(fetchMock.mock.calls[0][0]).toBe('/api/upload/read/5')
  expect(fetchMock).toHaveBeenCalledTimes(4)
  expect(result.unavailable).toBe(true)
  expect(result.contexts.get('0')?.unavailable).toBe(true)
})
it('marks malformed older attachment metadata unavailable without breaking the follow-up', async () => {
  const result = await documentHistoryContext([{ id: 'old', files: [null as any, { name: 'old' } as any] }])
  expect(result.unavailable).toBe(true)
  expect(result.contexts.get('old')).toEqual({ text: '', unavailable: true })
})
it('times out a stalled read, aborts the request, and marks the file unavailable', async () => {
  vi.useFakeTimers()
  let requestSignal: AbortSignal | undefined
  vi.stubGlobal('fetch', vi.fn((_url, init) => { requestSignal = init.signal; return new Promise(() => {}) }))
  const pending = documentContext([file])
  await vi.advanceTimersByTimeAsync(8_000)
  expect(await pending).toMatchObject({ unavailable: true, text: '' })
  expect(requestSignal?.aborted).toBe(true)
})
it('propagates user cancellation instead of sending an incomplete request', async () => {
  vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})))
  const controller = new AbortController()
  const pending = documentContext([file], controller.signal)
  controller.abort()
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
})
