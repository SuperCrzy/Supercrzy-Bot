import { describe, expect, it } from 'vitest'
import type { ChatMessage } from '@/types'
import { applyResponseTextItem, completeResponseTextItem, parseResponseTextItems } from './response-items'

describe('structured response items', () => {
  it('keeps separate items across turns while snapshots replace only their own deltas', () => {
    const msg = { responseItems: [] } as unknown as ChatMessage
    const first = { runId: 'run', turnId: 'turn-1', itemId: 'item-1', phase: 'unknown' }
    const second = { runId: 'run', turnId: 'turn-2', itemId: 'item-2', phase: 'unknown' }
    applyResponseTextItem(msg, { ...first, text: '先' }, 'delta')
    applyResponseTextItem(msg, { ...first, text: '检查' }, 'delta')
    completeResponseTextItem(msg, { ...first, disposition: 'tool_calls' })
    applyResponseTextItem(msg, { ...second, text: '答' }, 'delta')
    applyResponseTextItem(msg, { ...second, content: '答案完整' }, 'snapshot')
    completeResponseTextItem(msg, { ...second, disposition: 'reply' })
    expect(msg.responseItems?.map(item => item.text)).toEqual(['先检查', '答案完整'])
    expect(msg.responseItems?.map(item => item.phase)).toEqual(['unknown', 'unknown'])
    expect(msg.responseItems?.map(item => item.disposition)).toEqual(['tool_calls', 'reply'])
    expect(parseResponseTextItems(JSON.stringify({ responseItems: msg.responseItems }))).toEqual(msg.responseItems)
  })
  it('ignores old or malformed events and does not invent a final-answer phase', () => {
    const msg = {} as ChatMessage
    applyResponseTextItem(msg, { text: 'legacy' }, 'delta')
    expect(msg.responseItems).toBeUndefined()
    expect(parseResponseTextItems('{bad')).toBeUndefined()
    expect(parseResponseTextItems({ responseItems: [{ runId: 'r', turnId: 't', itemId: 'i', phase: 'unexpected', text: 'content' }] })?.[0].phase).toBe('unknown')
  })
})
