/** A safe, human-readable summary of a tool result; never expose attachment text. */
export function describeAttachmentRead(content: string, language?: string): { failed: boolean; display: string; range?: { id: string; version: string; start: number; end: number; total: number } } {
  const en = language?.toLowerCase().startsWith('en') === true
  let result: any
  try { result = JSON.parse(content) } catch { return { failed: true, display: en ? 'Could not interpret the attachment read result.' : '无法解析附件读取结果。' } }
  if (!result || typeof result !== 'object' || Array.isArray(result)) return { failed: true, display: en ? 'Could not interpret the attachment read result.' : '无法解析附件读取结果。' }
  if (typeof result.error === 'string') {
    const messages: Record<string, [string, string]> = {
      attachment_changed: ['附件已变化，请重新发送消息后再读取。', 'The attachment changed. Resend the message before reading it again.'],
      attachment_unavailable: ['附件不可用或不属于当前会话。', 'The attachment is unavailable or does not belong to this conversation.'],
      attachment_too_large: ['附件超过读取大小限制。', 'The attachment exceeds the read size limit.'],
      unsupported_type: ['该附件类型不支持分段读取。', 'This attachment type does not support segmented reading.'],
      unsupported_encoding: ['无法识别附件的文本编码。', 'The attachment text encoding could not be recognized.'],
      invalid_request: ['附件读取请求无效。', 'The attachment read request is invalid.'],
      invalid_offset: ['附件读取位置无效，请从有效位置重试。', 'The attachment read position is invalid. Retry from a valid offset.'],
    }
    const pair = messages[result.error] || ['附件读取失败。', 'Could not read the attachment.']
    return { failed: true, display: pair[en ? 1 : 0] }
  }
  const { id, version, offset, nextOffset, totalChars, content: text } = result
  const end = typeof text === 'string' && Number.isSafeInteger(offset) ? offset + text.length : NaN
  if (typeof id !== 'string' || !id || id.length > 200 || typeof version !== 'string' || !/^[a-f0-9]{64}$/.test(version) || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(totalChars) || totalChars < 0 || !Number.isSafeInteger(end) || end > totalChars || (nextOffset === null ? end !== totalChars : nextOffset !== end || end >= totalChars)) {
    return { failed: true, display: en ? 'Could not interpret the attachment read result.' : '无法解析附件读取结果。' }
  }
  const start = end > offset ? offset + 1 : offset
  return { range: { id, version, start: offset, end, total: totalChars }, failed: false, display: en ? `Tool returned characters ${start}–${end} of ${totalChars}; this does not prove comprehension.` : `工具返回第 ${start}–${end} 字符，共 ${totalChars} 字符；这不代表模型已理解全文。` }
}
