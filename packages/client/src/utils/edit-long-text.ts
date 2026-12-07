import type { Attachment } from '@/types'
import { composeLongTextMessage } from './long-text-skills'

/** Restore only files created from composer text; never treat an arbitrary URL as an upload. */
export async function editableLongText(file: Attachment, currentText: string, prompt: string): Promise<string> {
  if (file.source !== 'auto_text' || !/^\/api\/upload\/files\/[A-Za-z0-9._-]+$/.test(file.url) || !Number.isFinite(file.size) || file.size > 5 * 1024 * 1024) throw new Error('invalid_original')
  const response = await fetch(file.url, { cache: 'no-store' })
  if (!response.ok) throw new Error('original_unavailable')
  const data = await response.arrayBuffer()
  if (data.byteLength > 5 * 1024 * 1024 || data.byteLength !== file.size) throw new Error('original_incomplete')
  const original = new TextDecoder('utf-8', { fatal: true }).decode(data)
  if (!original) throw new Error('original_empty')
  const generated = composeLongTextMessage('', original, prompt)
  return currentText === generated ? original : `${original}\n\n${currentText}`
}
