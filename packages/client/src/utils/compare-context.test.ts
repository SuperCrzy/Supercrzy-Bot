import { expect, it } from 'vitest'
import { compareContentForContext } from './compare-content'
it('attributes comparison answers and preserves failure details for follow-up context', () => {
  const json = JSON.stringify({ results: [{ label: '模型甲', content: '甲的结果' }, { label: '模型乙', content: '乙的部分结果', error: '连接中断' }], recommendation: '甲更完整' })
  for (const content of [json, [{ type: 'text', text: json }]]) {
    const result = compareContentForContext(content)!
    expect(result).toContain('[模型甲]\n甲的结果')
    expect(result).toContain('[模型乙]\n乙的部分结果\n(Incomplete or failed: 连接中断)')
    expect(result).toContain('[Comparison recommendation]\n甲更完整')
  }
})
it('does not rewrite unrelated or malformed content', () => {
  expect(compareContentForContext('普通回答')).toBeUndefined()
  expect(compareContentForContext('{"results":[null]}')).toBeUndefined()
  expect(compareContentForContext([{ type: 'text', text: '{"results":[]}' }, { type: 'image', url: 'x' }])).toBeUndefined()
})
