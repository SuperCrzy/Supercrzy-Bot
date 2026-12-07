// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref } from 'vue'
import { useLongTextDraft } from './useLongTextDraft'
import type { Attachment } from '@/types'

beforeEach(() => { sessionStorage.clear(); vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })
function setup(initial = '', uploadOverride?: any) {
  const text = ref(initial), files = ref<Attachment[]>([]), session = ref<string | null>('one'), account = ref('account'), enabled = ref(true)
  const upload = uploadOverride ?? vi.fn(async (_files: File[], options: any) => {
    const result = [options.mapFile({ id: 'file', name: 'long-message.md', type: 'text/markdown', size: 5000, url: '/f' })]
    return options.canAttach(result) ? (files.value.push(...result), result) : null
  })
  const scope = effectScope()
  const draft = scope.run(() => useLongTextDraft({ text, files, session: () => session.value, account: () => account.value, enabled: () => enabled.value, upload, onError: vi.fn() }))!
  return { text, files, session, account, enabled, upload, draft, scope }
}
it('converts only after the threshold and allows exact undo without automatic re-conversion', async () => {
  const state = setup('字'.repeat(3000))
  await vi.advanceTimersByTimeAsync(1000)
  expect(state.upload).not.toHaveBeenCalled()
  state.text.value += '尾'
  await nextTick(); await vi.advanceTimersByTimeAsync(1000)
  expect(state.files.value[0].source).toBe('auto_text')
  expect(state.text.value).toBe('')
  state.draft.undo()
  expect(state.text.value).toBe('字'.repeat(3000) + '尾')
  expect(state.files.value).toHaveLength(0)
  await nextTick(); await vi.advanceTimersByTimeAsync(1000)
  expect(state.upload).toHaveBeenCalledTimes(1)
  state.scope.stop()
})
it('restores the original after reload and preserves subsequently typed draft text', async () => {
  const first = setup('A'.repeat(4001))
  await vi.advanceTimersByTimeAsync(1000)
  first.scope.stop()
  const second = setup('followup')
  expect(second.text.value).toBe('A'.repeat(4001) + '\n\nfollowup')
  await nextTick(); await vi.advanceTimersByTimeAsync(1000)
  expect(second.upload).not.toHaveBeenCalled()
  second.scope.stop()
})
it('does not attach or erase a draft changed during upload', async () => {
  let complete!: () => void
  const state = setup('A'.repeat(4001), async (_files: File[], options: any) => {
    await new Promise<void>(resolve => { complete = resolve })
    const result = [options.mapFile({ id: 'file', name: 'long.md', type: 'text/markdown', size: 5000, url: '/f' })]
    return options.canAttach(result) ? result : null
  })
  await vi.advanceTimersByTimeAsync(800)
  state.text.value += ' changed'
  complete(); await nextTick(); await nextTick()
  expect(state.text.value).toBe('A'.repeat(4001) + ' changed')
  expect(state.files.value).toHaveLength(0)
  state.scope.stop()
})
it('waits for input composition to finish', async () => {
  const state = setup()
  state.draft.composing.value = true; state.text.value = 'A'.repeat(4001)
  await nextTick(); await vi.advanceTimersByTimeAsync(1000)
  expect(state.upload).not.toHaveBeenCalled()
  state.draft.composing.value = false
  await nextTick(); await vi.advanceTimersByTimeAsync(1000)
  expect(state.upload).toHaveBeenCalledTimes(1)
  state.scope.stop()
})
it('does not attach to a different session when upload completes after switching', async () => {
  let complete!: () => void
  const state = setup('A'.repeat(4001), async (_files: File[], options: any) => {
    await new Promise<void>(resolve => { complete = resolve })
    const result = [options.mapFile({ id: 'file', name: 'long.md', type: 'text/markdown', size: 5000, url: '/f' })]
    return options.canAttach(result) ? result : null
  })
  await vi.advanceTimersByTimeAsync(800)
  state.session.value = 'two'
  state.text.value = 'other session'
  complete(); await nextTick(); await nextTick()
  expect(state.text.value).toBe('other session')
  expect(state.files.value).toHaveLength(0)
  state.scope.stop()
})
it('keeps the text when backup storage is unavailable', async () => {
  const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
  const state = setup('A'.repeat(4001))
  await vi.advanceTimersByTimeAsync(1000)
  expect(state.text.value).toBe('A'.repeat(4001))
  expect(state.files.value).toHaveLength(0)
  setItem.mockRestore(); state.scope.stop()
})
it('clears the recovery copy only after the converted message is saved', async () => {
  const state = setup('A'.repeat(4001))
  await vi.advanceTimersByTimeAsync(1000)
  state.draft.finish('one', 'account', [...state.files.value])
  state.scope.stop()
  const reloaded = setup()
  expect(reloaded.text.value).toBe('')
  reloaded.scope.stop()
})
it('discards only the newly uploaded file when the draft changed before attachment', async () => {
  let complete!: () => void
  const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 200 }))
  vi.stubGlobal('fetch', fetcher)
  const state = setup('A'.repeat(4001), async (_files: File[], options: any) => {
    await new Promise<void>(resolve => { complete = resolve })
    const result = [options.mapFile({ id: 'new/id', name: 'long.md', type: 'text/markdown', size: 5000, url: '/f' })]
    if (!options.canAttach(result)) { options.onRejected(result); return null }
    return result
  })
  await vi.advanceTimersByTimeAsync(800)
  state.text.value += ' changed'
  complete(); await nextTick(); await nextTick()
  expect(fetcher).toHaveBeenCalledWith('/api/upload/new%2Fid', { method: 'DELETE' })
  expect(state.text.value).toBe('A'.repeat(4001) + ' changed')
  state.scope.stop(); vi.unstubAllGlobals()
})

it('only exposes the original text for its matching converted attachment', async () => {
  const original = 'A'.repeat(4001) + '\n@技能:Research Helper'
  const state = setup(original)
  await vi.advanceTimersByTimeAsync(1000)
  expect(state.draft.originalFor(state.files.value)).toBe(original)
  expect(state.draft.originalFor([{ ...state.files.value[0], id: 'other' }])).toBe('')
  state.account.value = 'different'
  expect(state.draft.originalFor(state.files.value)).toBe('')
  state.scope.stop()
})
it('automatically converts the new session after an earlier session upload settles', async () => {
  let complete!: () => void
  let calls = 0
  const state = setup('A'.repeat(4001), async (_files: File[], options: any) => {
    calls++
    if (calls === 1) await new Promise<void>(resolve => { complete = resolve })
    const result = [options.mapFile({ id: `file-${calls}`, name: 'long.md', type: 'text/markdown', size: 5000, url: '/f' })]
    if (!options.canAttach(result)) return null
    state.files.value.push(...result)
    return result
  })
  await vi.advanceTimersByTimeAsync(800)
  state.session.value = 'two'; state.text.value = 'B'.repeat(4001)
  await nextTick(); await vi.advanceTimersByTimeAsync(1000)
  expect(calls).toBe(1)
  expect(state.draft.waitingForConversion()).toBe(true)
  complete(); await nextTick(); await nextTick()
  await vi.advanceTimersByTimeAsync(1000)
  expect(calls).toBe(2)
  expect(state.files.value[0]?.id).toBe('file-2')
  expect(state.draft.waitingForConversion()).toBe(false)
  expect(state.text.value).toBe('')
  state.scope.stop()
})
it('does not apply an undo suppression to the same text in another session', async () => {
  const state = setup('A'.repeat(4001))
  await vi.advanceTimersByTimeAsync(1000)
  state.draft.undo()
  state.session.value = 'two'
  await nextTick(); await vi.advanceTimersByTimeAsync(1000)
  expect(state.upload).toHaveBeenCalledTimes(2)
  expect(state.files.value[0]?.source).toBe('auto_text')
  state.scope.stop()
})
it('does not repeatedly upload after a failure, while allowing an explicit retry', async () => {
  const upload = vi.fn().mockResolvedValue(null)
  const state = setup('A'.repeat(4001), upload)
  await vi.advanceTimersByTimeAsync(10_000)
  expect(upload).toHaveBeenCalledTimes(1)
  expect(state.text.value).toBe('A'.repeat(4001))
  await state.draft.convert()
  expect(upload).toHaveBeenCalledTimes(2)
  state.scope.stop()
})
it('resumes conversion after input composition interrupts an upload', async () => {
  let complete!: () => void
  let calls = 0
  const state = setup('A'.repeat(4001), async (_files: File[], options: any) => {
    calls++
    if (calls === 1) await new Promise<void>(resolve => { complete = resolve })
    const result = [options.mapFile({ id: `file-${calls}`, name: 'long.md', type: 'text/markdown', size: 5000, url: '/f' })]
    if (!options.canAttach(result)) return null
    state.files.value.push(...result)
    return result
  })
  await vi.advanceTimersByTimeAsync(800)
  state.draft.composing.value = true
  complete(); await nextTick(); await nextTick()
  state.draft.composing.value = false
  await nextTick(); await vi.advanceTimersByTimeAsync(1000)
  expect(calls).toBe(2)
  expect(state.files.value[0]?.id).toBe('file-2')
  state.scope.stop()
})

it('allows explicit edit submission to convert text previously restored by undo', async () => {
  const state = setup('A'.repeat(4001))
  await vi.advanceTimersByTimeAsync(1000)
  state.draft.undo()
  expect(await state.draft.convert()).toBe(false)
  expect(await state.draft.convert({ force: true })).toBe(true)
  expect(state.files.value[0]?.source).toBe('auto_text')
  expect(state.draft.originalFor(state.files.value)).toBe('A'.repeat(4001))
  state.scope.stop()
})

it('counts supplementary Unicode characters as characters rather than UTF-16 units', async () => {
  const state = setup('😀'.repeat(3000))
  await vi.advanceTimersByTimeAsync(1000)
  expect(state.upload).not.toHaveBeenCalled()
  state.text.value += '😀'
  await nextTick(); await vi.advanceTimersByTimeAsync(1000)
  expect(state.upload).toHaveBeenCalledOnce()
  expect(state.files.value[0]?.source).toBe('auto_text')
  state.scope.stop()
})
