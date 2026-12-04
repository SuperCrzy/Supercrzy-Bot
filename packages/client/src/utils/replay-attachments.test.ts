import { expect, it } from 'vitest'
import { replayAttachments } from './replay-attachments'

const image = { id: '1', name: 'a.png', type: 'image/png', size: 3, url: '/api/upload/files/a.png' }
const document = { id: '2', name: 'b.txt', type: 'text/plain', size: 4, url: '/api/upload/files/b.txt' }
it('preserves existing attachments and newly added files without duplicates', () => {
  expect(replayAttachments([image, document], [document])).toEqual([image, document])
})
it('refuses incomplete attachment metadata before a branch is replaced', () => {
  expect(replayAttachments([image, { name: 'missing' }])).toBeUndefined()
})
