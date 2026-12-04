import { ref, watch } from 'vue'
import type { Attachment } from '@/types'

export interface PendingQueueItem { id: string; text: string; attachments?: Attachment[]; attachmentError?: boolean }

export function isQueueAttachment(value: unknown): value is Attachment {
  if (!value || typeof value !== 'object') return false
  const f = value as Attachment
  return typeof f.id === 'string' && !!f.id && typeof f.name === 'string' && typeof f.type === 'string' && typeof f.size === 'number' && Number.isFinite(f.size) && f.size >= 0 && typeof f.url === 'string' && /^\/api\/upload\/files\/[^/?#]+$/.test(f.url) && (f.ocrTexts === undefined || (Array.isArray(f.ocrTexts) && f.ocrTexts.every(t => typeof t === 'string')))
}

function parseItems(value: unknown): PendingQueueItem[] {
  if (!Array.isArray(value)) return []
  return value.filter(item => item && typeof item.id === 'string' && typeof item.text === 'string').map(item => {
    const invalid = item.attachmentError === true || (item.attachments !== undefined && (!Array.isArray(item.attachments) || !item.attachments.every(isQueueAttachment)))
    return { id: item.id, text: item.text, ...(invalid ? { attachmentError: true } : Array.isArray(item.attachments) && item.attachments.length ? { attachments: item.attachments } : {}) }
  })
}

/** Send file-bearing queues one item at a time so each image stays with its message. */
export function selectQueueBatch(items: PendingQueueItem[]): PendingQueueItem[] {
  return items.some(item => item.attachments?.length || item.attachmentError) ? items.slice(0, 1) : items
}

export function shouldAutoSendQueue(origin: string | undefined, active: string | null, count: number, completed = true): boolean {
  return completed && !!origin && origin === active && count > 0
}

/** Keep pending text isolated by account and conversation, including across page reloads. */
export function useSessionQueue(sessionId: () => string | null, accountId: () => string = () => '') {
  const queues = new Map<string, PendingQueueItem[]>()
  const active = ref<PendingQueueItem[]>([])
  let scope = '', storageKey = '', changing = false
  const copy = (items: PendingQueueItem[]) => items.map(item => ({ id: item.id, text: item.text, ...(item.attachmentError ? { attachmentError: true } : {}), ...(item.attachments?.length ? { attachments: item.attachments.map(f => ({ ...f, ...(f.ocrTexts ? { ocrTexts: [...f.ocrTexts] } : {}) })) } : {}) }))
  const save = () => {
    if (!scope || changing) return
    if (active.value.length) queues.set(scope, copy(active.value)); else queues.delete(scope)
    if (!storageKey) return
    try {
      if (active.value.length) sessionStorage.setItem(storageKey, JSON.stringify(copy(active.value)))
      else sessionStorage.removeItem(storageKey)
    } catch { /* storage unavailable: preserve the in-memory queue */ }
  }
  watch(active, save, { deep: true, flush: 'sync' })
  watch(() => [sessionId(), accountId()] as const, ([sid, account]) => {
    save()
    scope = sid ? JSON.stringify([account, sid]) : ''
    storageKey = sid && account ? `scz-queued-messages:${scope}` : ''
    let restored = scope ? queues.get(scope) : undefined
    if (!restored && storageKey) {
      try {
        const parsed = JSON.parse(sessionStorage.getItem(storageKey) || '[]')
        restored = parseItems(parsed)
      } catch { /* malformed or unavailable storage: start with an empty queue */ }
    }
    changing = true
    active.value = restored ? copy(restored) : []
    changing = false
  }, { immediate: true, flush: 'sync' })
  return Object.assign(active, {
    isDurable(): boolean {
      if (!storageKey) return false
      try { return sessionStorage.getItem(storageKey) === JSON.stringify(copy(active.value)) } catch { return false }
    },
    removeForSession(sid: string, account: string, ids: string[]) {
      const target = JSON.stringify([account, sid]), set = new Set(ids)
      if (scope === target) { active.value = active.value.filter(item => !set.has(item.id)); return }
      const key = account ? `scz-queued-messages:${target}` : ''
      let items = queues.get(target)
      if (!items && key) {
        try { const parsed = JSON.parse(sessionStorage.getItem(key) || '[]'); items = parseItems(parsed) } catch { /* unavailable */ }
      }
      const remaining = (items || []).filter(item => !set.has(item.id))
      if (remaining.length) queues.set(target, copy(remaining)); else queues.delete(target)
      if (key) try { if (remaining.length) sessionStorage.setItem(key, JSON.stringify(remaining)); else sessionStorage.removeItem(key) } catch { /* unavailable */ }
    },
  })
}
