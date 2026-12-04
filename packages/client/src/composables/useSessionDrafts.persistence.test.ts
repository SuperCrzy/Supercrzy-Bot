import { afterEach, expect, it, vi } from 'vitest'
import { effectScope, ref } from 'vue'
import { useSessionDrafts } from './useSessionDrafts'
afterEach(() => vi.unstubAllGlobals())
it('restores composer text by account and conversation, including the new-chat draft', () => {
  const storage = new Map<string, string>()
  vi.stubGlobal('sessionStorage', { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v), removeItem: (k: string) => storage.delete(k) })
  const session = ref<string | null>('a'), account = ref('one'), text = ref(''), files = ref<string[]>([])
  const first = effectScope()
  first.run(() => useSessionDrafts(() => session.value, text, files, () => account.value))
  text.value = 'A 的草稿'; session.value = null; text.value = '新会话草稿'
  first.stop()
  const secondText = ref(''), secondFiles = ref<string[]>([]), second = effectScope()
  const drafts = second.run(() => useSessionDrafts(() => session.value, secondText, secondFiles, () => account.value))!
  expect(secondText.value).toBe('新会话草稿')
  session.value = 'a'; expect(secondText.value).toBe('A 的草稿')
  account.value = 'two'; expect(secondText.value).toBe('')
  account.value = 'one'; expect(secondText.value).toBe('A 的草稿')
  drafts.consumeDraft('a', 'A 的草稿', [])
  second.stop()
  const thirdText = ref(''), third = effectScope()
  third.run(() => useSessionDrafts(() => session.value, thirdText, ref<string[]>([]), () => account.value))
  expect(thirdText.value).toBe('')
  third.stop()
})
it('keeps draft switching functional when storage is unavailable', () => {
  vi.stubGlobal('sessionStorage', { getItem: () => { throw new Error('denied') }, setItem: () => { throw new Error('denied') }, removeItem: () => { throw new Error('denied') } })
  const session = ref<string | null>('a'), text = ref(''), files = ref<string[]>([]), scope = effectScope()
  scope.run(() => useSessionDrafts(() => session.value, text, files, () => 'account'))
  text.value = 'draft'; session.value = 'b'; session.value = 'a'
  expect(text.value).toBe('draft')
  scope.stop()
})
