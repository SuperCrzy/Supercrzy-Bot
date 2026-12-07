import { afterEach, describe, expect, it, vi } from 'vitest'
import { effectScope, ref } from 'vue'
import type { Attachment } from '@/types'
import { useAttachments } from './useAttachments'
import { useSessionDrafts } from './useSessionDrafts'

vi.mock('@/utils/i18n-error', () => ({ errMsg: (_code: string, fallback: string) => fallback }))
afterEach(() => vi.unstubAllGlobals())

function event(name: string) {
  return { target: { files: [new File(['x'], name, { type: 'text/plain' })], value: name } } as unknown as Event
}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}

describe('attachment uploads', () => {
  it('returns OCR text to the original draft after switching sessions', async () => {
    const session = ref<string | null>('a')
    const text = ref('')
    const files = ref<Attachment[]>([])
    const scope = effectScope()
    const ocr = deferred<Response>()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ files: [{ id: 'img', name: 'a.png', type: 'image/png', url: '/img' }] })).mockReturnValueOnce(ocr.promise))
    const app = scope.run(() => {
      const drafts = useSessionDrafts(() => session.value, text, files)
      return useAttachments({ uploadedFiles: files, sessionId: () => session.value ?? undefined, addAttachments: drafts.addAttachments, updateAttachment: drafts.updateAttachment,
        fileInputRef: ref(null), t: key => key, onError: vi.fn() })
    })!
    await app.handleFileSelect(event('a.png'))
    session.value = 'b'
    ocr.resolve(Response.json({ texts: ['识别文字'] }))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(files.value).toEqual([])
    session.value = 'a'
    expect(files.value[0]?.ocrTexts).toEqual(['识别文字'])
    scope.stop()
  })
  it('keeps delayed responses in their original session and tracks concurrent uploads', async () => {
    const session = ref<string | null>('a')
    const text = ref('draft A')
    const files = ref<Attachment[]>([])
    const scope = effectScope()
    const first = deferred<Response>(), second = deferred<Response>()
    const fetcher = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    vi.stubGlobal('fetch', fetcher)
    const app = scope.run(() => {
      const drafts = useSessionDrafts(() => session.value, text, files)
      return useAttachments({ uploadedFiles: files, sessionId: () => session.value ?? undefined, addAttachments: drafts.addAttachments, updateAttachment: drafts.updateAttachment,
        fileInputRef: ref(null), t: key => key, onError: vi.fn() })
    })!
    const one = app.handleFileSelect(event('a.txt'))
    session.value = 'b'
    const two = app.handleFileSelect(event('b.txt'))
    expect(app.uploading.value).toBe(true)
    expect(app.uploadingCurrent.value).toBe(true)
    first.resolve(Response.json({ files: [{ id: 'a', name: 'a.txt', type: 'text/plain' }] }))
    await one
    expect(app.uploading.value).toBe(true)
    expect(files.value).toEqual([])
    second.resolve(Response.json({ files: [{ id: 'b', name: 'b.txt', type: 'text/plain' }] }))
    await two
    expect(app.uploading.value).toBe(false)
    expect(app.uploadingCurrent.value).toBe(false)
    expect(files.value.map(f => f.name)).toEqual(['b.txt'])
    session.value = 'a'
    expect(files.value.map(f => f.name)).toEqual(['a.txt'])
    expect(text.value).toBe('draft A')
    scope.stop()
  })
})

it('does not attach an upload when the account changes during the request, even if it changes back', async () => {
  const session = ref<string | null>('a'), account = ref('one'), files = ref<Attachment[]>([]), scope = effectScope()
  const upload = deferred<Response>(), errors = vi.fn()
  vi.stubGlobal('fetch', vi.fn(() => upload.promise))
  const app = scope.run(() => {
    const drafts = useSessionDrafts(() => session.value, ref(''), files, () => account.value)
    return useAttachments({ uploadedFiles: files, sessionId: () => session.value ?? undefined, accountId: () => account.value,
      addAttachments: drafts.addAttachments, updateAttachment: drafts.updateAttachment, fileInputRef: ref(null), t: key => key, onError: errors })
  })!
  const request = app.handleFileSelect(event('file.txt'))
  account.value = 'two'; account.value = 'one'
  upload.resolve(Response.json({ files: [{ id: 'f', name: 'file.txt', type: 'text/plain' }] }))
  await request
  expect(files.value).toEqual([])
  expect(errors).toHaveBeenCalledWith('chat.uploadAccountChanged')
  scope.stop()
})

it('does not apply an OCR result after an account change', async () => {
  const session = ref<string | null>('a'), account = ref('one'), files = ref<Attachment[]>([]), scope = effectScope()
  const ocr = deferred<Response>()
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ files: [{ id: 'img', name: 'img.png', type: 'image/png', url: '/img' }] })).mockReturnValueOnce(ocr.promise))
  const app = scope.run(() => {
    const drafts = useSessionDrafts(() => session.value, ref(''), files, () => account.value)
    return useAttachments({ uploadedFiles: files, sessionId: () => session.value ?? undefined, accountId: () => account.value,
      addAttachments: drafts.addAttachments, updateAttachment: drafts.updateAttachment, fileInputRef: ref(null), t: key => key, onError: vi.fn() })
  })!
  await app.handleFileSelect(event('img.png'))
  account.value = 'two'; account.value = 'one'
  ocr.resolve(Response.json({ texts: ['stale OCR'] }))
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(files.value[0]?.ocrTexts).toBeUndefined()
  scope.stop()
})

it('blocks only the conversation and account with an upload in flight', async () => {
  const session = ref<string | null>('a'), account = ref('one'), files = ref<Attachment[]>([]), scope = effectScope()
  const upload = deferred<Response>()
  vi.stubGlobal('fetch', vi.fn(() => upload.promise))
  const app = scope.run(() => {
    const drafts = useSessionDrafts(() => session.value, ref(''), files, () => account.value)
    return useAttachments({ uploadedFiles: files, sessionId: () => session.value ?? undefined, accountId: () => account.value,
      addAttachments: drafts.addAttachments, updateAttachment: drafts.updateAttachment, fileInputRef: ref(null), t: key => key, onError: vi.fn() })
  })!
  const request = app.handleFileSelect(event('file.txt'))
  expect(app.uploadingCurrent.value).toBe(true)
  session.value = 'b'; expect(app.uploadingCurrent.value).toBe(false)
  session.value = 'a'; expect(app.uploadingCurrent.value).toBe(true)
  account.value = 'two'; expect(app.uploadingCurrent.value).toBe(false)
  upload.resolve(Response.json({ files: [] })); await request
  scope.stop()
})

it('calls rejection cleanup only for uploads refused before attaching', async () => {
  const files = ref<Attachment[]>([]), scope = effectScope(), cleanup = vi.fn(), add = vi.fn()
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ files: [{ id: 'new', name: 'long.md', type: 'text/markdown' }] })))
  const app = scope.run(() => useAttachments({ uploadedFiles: files, sessionId: () => 'one', addAttachments: add, updateAttachment: vi.fn(), fileInputRef: ref(null), t: key => key, onError: vi.fn() }))!
  expect(await app.uploadFiles([new File(['x'], 'long.md')], { canAttach: () => false, onRejected: cleanup })).toBeNull()
  expect(add).not.toHaveBeenCalled()
  expect(cleanup).toHaveBeenCalledWith([expect.objectContaining({ id: 'new' })])
  scope.stop()
})
