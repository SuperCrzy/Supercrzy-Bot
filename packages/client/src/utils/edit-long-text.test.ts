import { afterEach, expect, it, vi } from 'vitest'
import { editableLongText } from './edit-long-text'
const text = '用户原文\n@技能:Research'
const file = { id: 'a', name: 'long.md', type: 'text/markdown', size: new TextEncoder().encode(text).byteLength, url: '/api/upload/files/abc.md', source: 'auto_text' as const }
afterEach(() => vi.unstubAllGlobals())
it('restores the original without duplicating the generated instruction', async () => {
  vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => new Response(text)))
  expect(await editableLongText(file, '@技能:Research\n\n请读附件', '请读附件')).toBe(text)
  expect(await editableLongText(file, '补充要求', '请读附件')).toBe(`${text}\n\n补充要求`)
})
it('rejects partial and untrusted files instead of replacing the draft', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('partial')))
  await expect(editableLongText(file, '', '')).rejects.toThrow('original_incomplete')
  await expect(editableLongText({ ...file, url: 'https://example.test/a' }, '', '')).rejects.toThrow('invalid_original')
})
