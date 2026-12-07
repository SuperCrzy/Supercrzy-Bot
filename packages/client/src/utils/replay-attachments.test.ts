import { expect, it } from 'vitest'
import { canSendAttachments, replayAttachments } from './replay-attachments'
import { composeLongTextMessage, longTextSkillMentions } from './long-text-skills'

const image = { id: '1', name: 'a.png', type: 'image/png', size: 3, url: '/api/upload/files/a.png' }
const document = { id: '2', name: 'b.txt', type: 'text/plain', size: 4, url: '/api/upload/files/b.txt' }
it('preserves existing attachments and newly added files without duplicates', () => {
  expect(replayAttachments([image, document], [document])).toEqual([image, document])
})
it('refuses incomplete attachment metadata before a branch is replaced', () => {
  expect(replayAttachments([image, { name: 'missing' }])).toBeUndefined()
})

it('requires the agent continuation tool for automatically converted messages', () => {
  const converted = { ...document, source: 'auto_text' as const }
  expect(canSendAttachments([converted], true, false)).toBe(true)
  expect(canSendAttachments([converted], false, false)).toBe(false)
  expect(canSendAttachments([converted], true, true)).toBe(false)
  expect(canSendAttachments([document], false, true)).toBe(true)
})

it('preserves skill mentions from user text, including near the end', () => {
  expect(longTextSkillMentions('x'.repeat(4_000) + '\n@技能:Research Helper 请使用\n尾部')).toBe('@技能:Research Helper 请使用')
  expect(longTextSkillMentions('not@技能:Research Helper')).toBe('')
})

it('does not add repeated continuation instructions when replaying an auto-text message', () => {
  const prompt = 'Read the attachment first.'
  const original = 'x'.repeat(4001) + '\n@技能:Research Helper'
  const sent = composeLongTextMessage('', original, prompt)
  expect(sent).toBe('@技能:Research Helper\n\n' + prompt)
  expect(composeLongTextMessage(sent, '', prompt)).toBe(sent)
  expect(composeLongTextMessage(sent, '', '请先读完附件')).toBe(sent)
  expect(composeLongTextMessage('额外要求', original, prompt)).toBe('额外要求\n\n@技能:Research Helper\n\n' + prompt)
})
