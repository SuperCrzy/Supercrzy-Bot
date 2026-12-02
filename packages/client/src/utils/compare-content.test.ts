import { describe, expect, it } from 'vitest'
import { isCompareContent, parseCompareContent } from './compare-content'

describe('compare content history', () => {
  const result = { results: [{ id: 'a', label: 'Model A', content: '部分回答', error: '已中断' }], recommendation: '推荐 A' }
  const serialized = JSON.stringify(result)

  it('reads live string content and normalized history text blocks', () => {
    for (const content of [serialized, [{ type: 'text', text: serialized }]]) {
      expect(isCompareContent(content)).toBe(true)
      expect(parseCompareContent(content)).toEqual(result)
    }
  })

  it('does not mistake malformed or multi-block messages for compare results', () => {
    for (const content of ['{broken', '{"results":{}}', [{ type: 'text', text: serialized }, { type: 'image', url: 'x' }], [{ type: 'image', text: serialized }]]) {
      expect(isCompareContent(content)).toBe(false)
      expect(parseCompareContent(content)).toEqual({ results: [] })
    }
  })
})
