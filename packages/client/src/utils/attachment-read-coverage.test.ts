import { expect, it } from 'vitest'
import { attachmentReadCoverage, expectedAutoTextByResponse } from './attachment-read-coverage'
import type { ChatFlowNode } from '@/types'
const version = 'a'.repeat(64)
function node(start: number, end: number, status = 'done', v = version): ChatFlowNode {
  return { kind: 'tool', tool: { id: String(start), name: 'read_uploaded_text', arguments: '{}', status: status as any, attachmentRead: { id: 'file', version: v, start, end, total: 20 } } }
}
it('counts unique returned ranges without filling gaps or joining different versions', () => {
  const flow = [node(0, 5), node(3, 8), node(10, 12), node(0, 4, 'error'), node(0, 2, 'done', 'b'.repeat(64))]
  expect(attachmentReadCoverage(flow)).toEqual([{ id: 'file', version, read: 10, total: 20 }, { id: 'file', version: 'b'.repeat(64), read: 2, total: 20 }])
})
it('ignores malformed and missing metadata in historical flows', () => {
  expect(attachmentReadCoverage([node(0, 30), node(0, 5, 'done', 'invalid')])).toEqual([])
  expect(attachmentReadCoverage(undefined)).toEqual([])
})

it('associates each response with only its nearest user turn, including restored metadata', () => {
  const messages = [
    { id: 'u1', role: 'user', attachments: JSON.stringify({ attachments: [{ id: 'long', source: 'auto_text' }] }) },
    { id: 'a1', role: 'assistant' },
    { id: 'u2', role: 'user', attachments: [{ id: 'other', source: 'auto_text' }] },
    { id: 'a2', role: 'assistant' },
    { id: 'u3', role: 'user', attachments: [{ id: 'plain' }] },
    { id: 'a3', role: 'assistant' },
  ]
  const result = expectedAutoTextByResponse(messages)
  expect(result.get('a1')).toEqual(['long'])
  expect(result.get('a2')).toEqual(['other'])
  expect(result.get('a3')).toEqual([])
})
