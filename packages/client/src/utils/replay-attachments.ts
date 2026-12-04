import type { Attachment } from '@/types'
import { isQueueAttachment } from '@/composables/useSessionQueue'

/** Preserve existing attachments when replaying a message; reject incomplete metadata. */
export function replayAttachments(original: unknown[], added: unknown[] = []): Attachment[] | undefined {
  const all = [...original, ...added]
  if (!all.every(isQueueAttachment)) return undefined
  return [...new Map(all.map(file => [file.id, file])).values()]
}
