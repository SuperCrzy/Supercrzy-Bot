import { expect, it } from 'vitest'
import { describeAttachmentRead } from './attachment-read-display'

it('shows the returned range without claiming the model understood it', () => {
  const result = JSON.stringify({ id: 'file', offset: 4, nextOffset: null, totalChars: 6, content: '😀', version: 'a'.repeat(64) })
  expect(describeAttachmentRead(result)).toMatchObject({ failed: false, range: { id: 'file', start: 4, end: 6, total: 6 } })
  expect(describeAttachmentRead(result, 'en-US').display).toContain('does not prove comprehension')
})
it('reports file errors and malformed or inconsistent segments as failures', () => {
  expect(describeAttachmentRead('{"error":"attachment_changed"}')).toMatchObject({ failed: true, display: expect.stringContaining('附件已变化') })
  expect(describeAttachmentRead('{broken')).toMatchObject({ failed: true })
  expect(describeAttachmentRead(JSON.stringify({ offset: 0, nextOffset: null, totalChars: 10, content: 'x' }))).toMatchObject({ failed: true })
})
