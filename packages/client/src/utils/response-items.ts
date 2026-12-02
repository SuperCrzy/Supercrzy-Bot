import type { ChatMessage, ResponseTextItem } from '@/types'

/** Track structured items alongside the legacy flow, without changing its boundaries. */
export function applyResponseTextItem(message: ChatMessage, data: Record<string, unknown>, mode: 'delta' | 'snapshot'): void {
  const { runId, turnId, itemId } = data
  const value = mode === 'delta' ? data.text : data.content
  if (typeof runId !== 'string' || !runId || typeof turnId !== 'string' || !turnId || typeof itemId !== 'string' || !itemId || typeof value !== 'string') return
  const phases = ['commentary', 'partial_answer', 'final_answer', 'unknown'] as const
  const phase = phases.find(candidate => candidate === data.phase) || 'unknown'
  const items = message.responseItems ||= []
  let item = items.find(entry => entry.runId === runId && entry.turnId === turnId && entry.itemId === itemId)
  if (!item) { item = { runId, turnId, itemId, phase, text: '' }; items.push(item) }
  item.text = mode === 'delta' ? item.text + value : value
  if (phase !== 'unknown') item.phase = phase
  if (data.disposition === 'tool_calls' || data.disposition === 'reply') item.disposition = data.disposition
}

/** A completion can only update an item already seen in this stream. */
export function completeResponseTextItem(message: ChatMessage, data: Record<string, unknown>): void {
  if (data.disposition !== 'tool_calls' && data.disposition !== 'reply') return
  const item = message.responseItems?.find(entry => entry.runId === data.runId && entry.turnId === data.turnId && entry.itemId === data.itemId)
  if (item) item.disposition = data.disposition
}

/** Ignore malformed/legacy metadata; preserve valid items in their original order. */
export function parseResponseTextItems(attachments: unknown): ResponseTextItem[] | undefined {
  try {
    const parsed = typeof attachments === 'string' ? JSON.parse(attachments) : attachments
    if (!Array.isArray(parsed?.responseItems)) return undefined
    const target = { responseItems: [] } as unknown as ChatMessage
    for (const item of parsed.responseItems) if (item && typeof item === 'object') applyResponseTextItem(target, { ...item, content: item.text }, 'snapshot')
    return target.responseItems?.length ? target.responseItems : undefined
  } catch { return undefined }
}
