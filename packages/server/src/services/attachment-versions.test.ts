import { expect, it } from 'vitest'
import { parseAttachmentVersions } from './attachment-versions'

it('bounds and validates version metadata without inherited keys', () => {
  const value = 'a'.repeat(64)
  const parsed = parseAttachmentVersions(JSON.parse(`{"__proto__":"${value}","file":"${value}","bad":"oops"}`))
  expect(Object.getPrototypeOf(parsed)).toBeNull()
  expect(parsed['__proto__']).toBe(value)
  expect(parsed.file).toBe(value)
  expect(parsed.bad).toBeUndefined()
  expect(() => parseAttachmentVersions({ file: 'bad' }, true)).toThrow('invalid checkpoint')
  expect(() => parseAttachmentVersions(Object.fromEntries(Array.from({ length: 6 }, (_, i) => [String(i), value])), true)).toThrow('invalid checkpoint')
  expect(Object.keys(parseAttachmentVersions(undefined, true))).toEqual([])
})
