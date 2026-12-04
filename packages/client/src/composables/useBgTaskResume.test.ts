import { expect, it, vi } from 'vitest'
import { useBgTaskResume } from './useBgTaskResume'

it('keeps the background follow-up and cleanup in its original conversation after a switch', async () => {
  let current = 'a', finish!: () => void
  const release = new Promise<void>(resolve => { finish = resolve })
  const loading = vi.fn(), abort = vi.fn(), add = vi.fn()
  const send = vi.fn(async (_message, _history, _task, sessionId) => { expect(sessionId).toBe('a'); await release })
  const { onBgTaskDone } = useBgTaskResume({
    isLoading: () => false, currentSessionId: () => current,
    addMessage: add, persistMessage: vi.fn(async () => {}), setLoading: loading, setAbort: abort,
    newAbort: () => new AbortController(), send,
  })
  const running = onBgTaskDone({ id: 'task', sessionId: 'a' })
  expect(add.mock.calls[0][0]).toBe('a')
  current = 'b'
  finish()
  await running
  expect(loading.mock.calls).toEqual([['a', true], ['a', false]])
  expect(abort.mock.calls[0][0]).toBe('a')
  expect(abort.mock.calls[1]).toEqual(['a', null])
  expect(send).toHaveBeenCalledOnce()
})

it('persists a partial follow-up to its original session when the stream fails', async () => {
  let current = 'a', savedMessage: any
  const persist = vi.fn(async (sid: string, id: string) => { expect(sid).toBe('a'); expect(id).toBe(savedMessage.id); expect(savedMessage.content).toBe('已收到的部分结果') })
  const { onBgTaskDone } = useBgTaskResume({
    isLoading: () => false, currentSessionId: () => current,
    addMessage: (_sid, msg) => { savedMessage = msg }, persistMessage: persist,
    setLoading: vi.fn(), setAbort: vi.fn(), newAbort: () => new AbortController(),
    send: async msg => { msg.content = '已收到的部分结果'; current = 'b'; throw new Error('disconnect') },
  })
  await onBgTaskDone({ id: 'task', sessionId: 'a' })
  expect(persist).toHaveBeenCalledOnce()
})

it('does not send a background result into a different or missing conversation', async () => {
  let current: string | null = 'b'
  const send = vi.fn(), add = vi.fn(), persist = vi.fn(async () => {})
  const { onBgTaskDone } = useBgTaskResume({
    isLoading: () => false, currentSessionId: () => current, addMessage: add,
    persistMessage: persist, setLoading: vi.fn(), setAbort: vi.fn(), newAbort: () => new AbortController(), send,
  })
  await onBgTaskDone({ id: 'task', sessionId: 'a', tail: 'private result from A' })
  current = null
  await onBgTaskDone({ id: 'task', sessionId: 'a' })
  expect(add).not.toHaveBeenCalled()
  expect(send).not.toHaveBeenCalled()
  expect(persist).not.toHaveBeenCalled()
})
