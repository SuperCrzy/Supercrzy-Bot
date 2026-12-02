import { describe, expect, it } from 'vitest'
import { isGoalNetworkEvidence } from './goal-network-evidence'

describe('research progress evidence', () => {
  it('requires a structured nonempty search result or fetched page', () => {
    expect(isGoalNetworkEvidence('web_search', JSON.stringify({ results: [{ title: 'Source', url: 'https://example.com' }] }))).toBe(true)
    expect(isGoalNetworkEvidence('web_search', JSON.stringify({ results: [] }))).toBe(false)
    expect(isGoalNetworkEvidence('web_search', JSON.stringify({ results: [{ title: 'Bad', url: 'javascript:alert(1)' }] }))).toBe(false)
    expect(isGoalNetworkEvidence('web_fetch', JSON.stringify({ ok: true, content: 'Page text' }))).toBe(true)
    expect(isGoalNetworkEvidence('web_fetch', JSON.stringify({ ok: true, content: '(空内容)' }))).toBe(false)
    expect(isGoalNetworkEvidence('web_fetch', '❌ 获取网页失败')).toBe(false)
  })
})
