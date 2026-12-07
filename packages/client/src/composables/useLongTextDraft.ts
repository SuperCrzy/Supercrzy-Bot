import { onScopeDispose, ref, watch, type Ref } from 'vue'
import type { Attachment } from '@/types'

export const LONG_TEXT_THRESHOLD = 3_000
/** Count Unicode code points, stopping as soon as the conversion threshold is exceeded. */
export function isLongText(text: string): boolean {
  let count = 0
  for (const _character of text) if (++count > LONG_TEXT_THRESHOLD) return true
  return false
}
const MAX_BYTES = 5 * 1024 * 1024

type Options = {
  text: Ref<string>
  files: Ref<Attachment[]>
  session: () => string | null
  account: () => string
  enabled: () => boolean
  upload: (files: File[], options: { canAttach: (files: Attachment[]) => boolean; mapFile: (file: Attachment) => Attachment; onRejected: (files: Attachment[]) => void }) => Promise<Attachment[] | null>
  onError: () => void
}

/** Preserve the original locally before replacing a draft with an uploaded attachment. */
export function useLongTextDraft(opts: Options) {
  const composing = ref(false)
  const converting = ref(false)
  let generation = 0, timer: ReturnType<typeof setTimeout> | undefined, suppressed = '', suppressedScope = ''
  let lastAttempt: { generation: number; text: string } | null = null
  const scopeKey = () => JSON.stringify([opts.account(), opts.session()])
  const suppress = (value: string) => { suppressed = value; suppressedScope = scopeKey() }
  const isSuppressed = (value: string) => suppressed === value && suppressedScope === scopeKey()
  const keyFor = (session: string | null, account: string) => `scz-long-text:${JSON.stringify([account, session])}`
  const read = (session: string | null, account: string): { id: string; text: string } | null => {
    try {
      const value = JSON.parse(sessionStorage.getItem(keyFor(session, account)) || 'null')
      return value && typeof value.id === 'string' && typeof value.text === 'string' ? value : null
    } catch { return null }
  }
  const clear = (session: string | null, account: string) => { try { sessionStorage.removeItem(keyFor(session, account)) } catch { /* best effort */ } }
  function restoreIfNeeded() {
    const backup = read(opts.session(), opts.account())
    if (!backup || opts.files.value.some(file => file.id === backup.id)) return
    const restored = backup.text + (opts.text.value ? `\n\n${opts.text.value}` : '')
    suppress(restored)
    opts.text.value = restored
    clear(opts.session(), opts.account())
  }
  restoreIfNeeded()
  watch(() => [opts.session(), opts.account()] as const, () => { generation++; restoreIfNeeded() }, { flush: 'sync' })
  async function convert(options: { force?: boolean } = {}): Promise<boolean> {
    if (converting.value || composing.value || !opts.enabled() || !opts.account()) return false
    const original = opts.text.value
    if (!isLongText(original) || (!options.force && isSuppressed(original)) || opts.files.value.some(f => f.source === 'auto_text')) return false
    const file = new File([original], 'long-message.md', { type: 'text/markdown' })
    if (file.size > MAX_BYTES) { suppress(original); opts.onError(); return false }
    const session = opts.session(), account = opts.account(), epoch = generation
    lastAttempt = { generation: epoch, text: original }
    converting.value = true
    try {
      const result = await opts.upload([file], {
        mapFile: item => ({ ...item, source: 'auto_text' }),
        // These new uploads were never added to a draft or sent; only these are safe to discard.
        onRejected: files => { for (const file of files) void fetch(`/api/upload/${encodeURIComponent(file.id)}`, { method: 'DELETE' }).catch(() => {}) },
        canAttach: files => {
          if (generation !== epoch || opts.session() !== session || opts.account() !== account || opts.text.value !== original || !opts.enabled() || composing.value) return false
          try {
            const backup = JSON.stringify({ id: files[0].id, text: original })
            sessionStorage.setItem(keyFor(session, account), backup)
            return sessionStorage.getItem(keyFor(session, account)) === backup
          } catch { suppress(original); opts.onError(); return false }
        },
      })
      if (!result || generation !== epoch || opts.session() !== session || opts.account() !== account || opts.text.value !== original) {
        if (generation === epoch && opts.text.value === original && (composing.value || !opts.enabled())) lastAttempt = null
        return false
      }
      opts.text.value = ''
      return true
    } finally { converting.value = false }
  }
  function waitingForConversion(): boolean {
    return converting.value && opts.enabled() && isLongText(opts.text.value) && !isSuppressed(opts.text.value) && !opts.files.value.some(file => file.source === 'auto_text')
  }
  function undo() {
    const backup = read(opts.session(), opts.account())
    if (!backup) return
    opts.files.value = opts.files.value.filter(file => file.id !== backup.id)
    const restored = backup.text + (opts.text.value ? `\n\n${opts.text.value}` : '')
    suppress(restored)
    opts.text.value = restored
    clear(opts.session(), opts.account())
  }
  function originalFor(files: Attachment[]): string {
    const backup = read(opts.session(), opts.account())
    return backup && files.some(file => file.id === backup.id && file.source === 'auto_text') ? backup.text : ''
  }
  function finish(session: string | null, account: string, files: Attachment[]) {
    const backup = read(session, account)
    if (backup && files.some(file => file.id === backup.id)) clear(session, account)
  }
  watch(() => [opts.text.value, opts.enabled(), composing.value, converting.value, opts.session(), opts.account()] as const, () => {
    if (timer) clearTimeout(timer)
    const text = opts.text.value
    if (lastAttempt && (lastAttempt.generation !== generation || lastAttempt.text !== text)) lastAttempt = null
    if (!converting.value && !composing.value && opts.enabled() && isLongText(text) && !isSuppressed(text) && !lastAttempt) timer = setTimeout(() => { void convert() }, 800)
  }, { immediate: true })
  onScopeDispose(() => { generation++; if (timer) clearTimeout(timer) })
  return { composing, converting, convert, undo, finish, originalFor, waitingForConversion }
}
