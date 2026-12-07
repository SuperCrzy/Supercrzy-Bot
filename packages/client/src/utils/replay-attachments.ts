import type { Attachment } from '@/types'
import { isQueueAttachment } from '@/composables/useSessionQueue'

/** Preserve existing attachments when replaying a message; reject incomplete metadata. */
export function replayAttachments(original: unknown[], added: unknown[] = []): Attachment[] | undefined {
  const all = [...original, ...added]
  if (!all.every(isQueueAttachment)) return undefined
  return [...new Map(all.map(file => [file.id, file])).values()]
}

/** Converted user text requires the agent's continuation tool. */
export function canSendAttachments(files: Attachment[], agent: boolean, compare: boolean): boolean {
  return !files.some(file => file.source === 'auto_text') || (agent && !compare)
}
