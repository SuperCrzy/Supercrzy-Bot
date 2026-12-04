import { watch, type Ref } from 'vue'

/** Keep unsent composer text across reloads and drafts isolated by account and chat. */
export function useSessionDrafts<T>(sessionId: () => string | null, text: Ref<string>, attachments: Ref<T[]>, accountId: () => string = () => '') {
  type Draft = { text: string; attachments: T[] }
  const drafts = new Map<string, Draft>()
  const scopeFor = (sid: string | null, account: string) => JSON.stringify([account, sid])
  const storageFor = (sid: string | null, account: string) => account ? `scz-composer-draft:${scopeFor(sid, account)}` : ''
  let currentSession = sessionId(), currentAccount = accountId(), changing = false
  const writeText = (sid: string | null, account: string, value: string) => {
    const key = storageFor(sid, account)
    if (!key) return
    try { if (value) sessionStorage.setItem(key, value); else sessionStorage.removeItem(key) } catch { /* storage unavailable */ }
  }
  const readText = (sid: string | null, account: string) => {
    const key = storageFor(sid, account)
    if (!key) return ''
    try { return sessionStorage.getItem(key) || '' } catch { return '' }
  }
  if (!text.value) text.value = readText(currentSession, currentAccount)
  watch(text, value => { if (!changing) writeText(currentSession, currentAccount, value) }, { flush: 'sync' })
  watch(() => [sessionId(), accountId()] as const, ([nextSession, nextAccount]) => {
    const previous = scopeFor(currentSession, currentAccount)
    if (text.value || attachments.value.length) drafts.set(previous, { text: text.value, attachments: [...attachments.value] })
    else drafts.delete(previous)
    writeText(currentSession, currentAccount, text.value)
    currentSession = nextSession; currentAccount = nextAccount
    const draft = drafts.get(scopeFor(nextSession, nextAccount))
    changing = true
    text.value = draft?.text ?? readText(nextSession, nextAccount)
    attachments.value = draft ? [...draft.attachments] : []
    changing = false
  }, { flush: 'sync' })
  function addAttachments(target: string | null, files: T[]) {
    if (sessionId() === target) attachments.value.push(...files)
    else {
      const key = scopeFor(target, currentAccount)
      const draft = drafts.get(key) ?? { text: readText(target, currentAccount), attachments: [] }
      draft.attachments.push(...files)
      drafts.set(key, draft)
    }
  }
  function updateAttachment(target: string | null, predicate: (file: T) => boolean, update: (file: T) => void) {
    const list = sessionId() === target ? attachments.value : drafts.get(scopeFor(target, currentAccount))?.attachments
    const file = list?.find(predicate)
    if (file) update(file)
  }
  function consumeDraft(target: string | null, sentText: string, sentFiles: T[]) {
    const current = sessionId() === target, key = scopeFor(target, currentAccount)
    const draft = current ? { text: text.value, attachments: attachments.value } : drafts.get(key)
    if (!draft) return
    const nextText = draft.text.trim() === sentText ? '' : draft.text
    const nextAttachments = draft.attachments.filter(file => !sentFiles.includes(file))
    if (current) { text.value = nextText; attachments.value = nextAttachments }
    else {
      if (nextText || nextAttachments.length) drafts.set(key, { text: nextText, attachments: nextAttachments })
      else drafts.delete(key)
      writeText(target, currentAccount, nextText)
    }
  }
  return { addAttachments, updateAttachment, consumeDraft }
}
