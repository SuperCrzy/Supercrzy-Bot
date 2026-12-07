import type { ChatFlowNode } from '@/types'

/** Count unique returned units per attachment version; gaps are never inferred as read. */
export function attachmentReadCoverage(flow: ChatFlowNode[] | undefined): Array<{ id: string; version: string; read: number; total: number }> {
  const groups = new Map<string, { id: string; version: string; total: number; ranges: Array<[number, number]> }>()
  for (const node of flow || []) {
    if (node.kind !== 'tool' || node.tool.name !== 'read_uploaded_text' || node.tool.status !== 'done') continue
    const r = node.tool.attachmentRead
    if (!r || typeof r.id !== 'string' || !r.id || typeof r.version !== 'string' || !/^[a-f0-9]{64}$/.test(r.version) || !Number.isSafeInteger(r.start) || !Number.isSafeInteger(r.end) || !Number.isSafeInteger(r.total) || r.start < 0 || r.end < r.start || r.end > r.total || r.total > 5 * 1024 * 1024) continue
    const key = JSON.stringify([r.id, r.version])
    const group = groups.get(key) || { id: r.id, version: r.version, total: r.total, ranges: [] }
    if (group.total !== r.total) continue
    group.ranges.push([r.start, r.end]); groups.set(key, group)
  }
  return [...groups.values()].map(({ id, version, total, ranges }) => {
    ranges.sort((a, b) => a[0] - b[0])
    let read = 0, start = -1, end = -1
    for (const [a, b] of ranges) {
      if (start < 0) { start = a; end = b }
      else if (a <= end) end = Math.max(end, b)
      else { read += end - start; start = a; end = b }
    }
    if (start >= 0) read += end - start
    return { id, version, read, total }
  })
}

/** Map each assistant response to the auto-text attachments of its nearest user turn. */
export function expectedAutoTextByResponse(messages: Array<{ id: string; role: string; attachments?: unknown }>): Map<string, string[]> {
  const result = new Map<string, string[]>()
  let current: string[] = []
  for (const message of messages) {
    if (message.role === 'user') {
      let raw: any = message.attachments
      if (typeof raw === 'string') { try { raw = JSON.parse(raw) } catch { raw = undefined } }
      const files = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? Array.isArray(raw.attachments) ? raw.attachments : Object.keys(raw).filter(key => /^\d+$/.test(key)).map(key => raw[key]) : []
      current = [...new Set<string>(files.filter((file: any) => file?.source === 'auto_text' && typeof file.id === 'string' && file.id.length > 0 && file.id.length <= 200).map((file: any) => file.id))]
    } else if (message.role === 'assistant') result.set(message.id, current)
  }
  return result
}
