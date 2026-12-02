import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { parseGoalTurnReport } from './goal-turn-report'

const calls = new Map([['one', { name: 'file_read', arguments: '{"path":"a"}' }]])
const results = new Map([['one', { content: 'contents', denied: false }]])
const report = (ids: unknown) => `已读取文件。\n<goal_report>{"action":"continue","evidence_call_ids":${JSON.stringify(ids)}}</goal_report>`

describe('goal turn report', () => {
  it('requires a matching observed successful tool call before continuing', () => {
    const parsed = parseGoalTurnReport(report(['one']), calls, results, false)
    expect(parsed.summary).toBe('已读取文件。')
    expect(parsed.fingerprint).toMatch(/^[a-f0-9]{64}$/)
    expect(parseGoalTurnReport(report(['missing']), calls, results, false).fingerprint).toBeUndefined()
    expect(parseGoalTurnReport(report(['one']), calls, new Map([['one', { content: '❌ failed', denied: false }]]), false).fingerprint).toBeUndefined()
    expect(parseGoalTurnReport(report(['one']), calls, results, true).fingerprint).toBeUndefined()
  })
  it('does not treat dispatcher failures as evidence of progress', () => {
    for (const content of ['Tool execution error: database unavailable', 'Failed to parse tool arguments: {}', 'Unknown tool: file_read', '⛔ 记忆功能已关闭', 'Skill not found: missing']) {
      expect(parseGoalTurnReport(report(['one']), calls, new Map([['one', { content, denied: false }]]), false).fingerprint).toBeUndefined()
    }
  })
  it('stops on missing, malformed or non-final reports', () => {
    expect(parseGoalTurnReport('done', calls, results, false).fingerprint).toBeUndefined()
    expect(parseGoalTurnReport('<goal_report>bad</goal_report>', calls, results, false).fingerprint).toBeUndefined()
    expect(parseGoalTurnReport(`${report(['one'])}\nextra`, calls, results, false).fingerprint).toBeUndefined()
  })
  it('does not continue after side effects even when the report cites only a read', () => {
    const mixed = new Map(calls)
    mixed.set('write', { name: 'file_write', arguments: '{"path":"a"}' })
    expect(parseGoalTurnReport(report(['one']), mixed, results, false).fingerprint).toBeUndefined()
    mixed.set('write', { name: 'shell_exec', arguments: '{"command":"echo hi"}' })
    expect(parseGoalTurnReport(report(['one']), mixed, results, false).fingerprint).toBeUndefined()
  })
  it('continues after a write only when a later full readback is successful and cited', () => {
    const write = { name: 'file_write', arguments: JSON.stringify({ path: 'a.txt', content: 'hello' }), order: 1 }
    const read = { name: 'file_read', arguments: JSON.stringify({ path: 'a.txt' }), order: 3 }
    const sequence = new Map([['write', write], ['read', read]])
    const outputs = new Map([['write', { content: '✅ 文件已创建', denied: false, order: 2 }], ['read', { content: 'hello', denied: false, order: 4 }]])
    expect(parseGoalTurnReport(report(['read']), sequence, outputs, false).fingerprint).toMatch(/^[a-f0-9]{64}$/)
    expect(parseGoalTurnReport(report(['write']), sequence, outputs, false).fingerprint).toBeUndefined()
    expect(parseGoalTurnReport(report(['read']), sequence, new Map([['write', outputs.get('write')!], ['read', { content: 'different', denied: false, order: 4 }]]), false).fingerprint).toBeUndefined()
    expect(parseGoalTurnReport(report(['read']), new Map([['write', write], ['read', { ...read, order: 2 }]]), outputs, false).fingerprint).toBeUndefined()
    expect(parseGoalTurnReport(report(['read']), sequence, new Map([['write', { content: '❌ failed', denied: false, order: 2 }], ['read', outputs.get('read')!]]), false).fingerprint).toBeUndefined()
  })
  it('verifies a longer file using the full-read digest, not its truncated preview', () => {
    const content = 'long text '.repeat(200)
    const sequence = new Map([['write', { name: 'file_write', arguments: JSON.stringify({ path: 'a.txt', content }), order: 1 }], ['read', { name: 'file_read', arguments: '{"path":"a.txt","maxLength":5000}', order: 3 }]])
    const hash = createHash('sha256').update(content).digest('hex')
    const outputs = new Map([['write', { content: '✅ 文件已创建', denied: false, order: 2 }], ['read', { content: content.slice(0, 500), readbackHash: hash, denied: false, order: 4 }]])
    expect(parseGoalTurnReport(report(['read']), sequence, outputs, false).fingerprint).toMatch(/^[a-f0-9]{64}$/)
    outputs.set('read', { content: content.slice(0, 500), readbackHash: '0'.repeat(64), denied: false, order: 4 })
    expect(parseGoalTurnReport(report(['read']), sequence, outputs, false).fingerprint).toBeUndefined()
  })
  it('can continue after local skill and memory lookups, but not unverified network or unknown tools', () => {
    for (const name of ['skill_list', 'skill_view', 'memory_list']) {
      const local = new Map([['one', { name, arguments: '{}' }]])
      expect(parseGoalTurnReport(report(['one']), local, results, false).fingerprint).toMatch(/^[a-f0-9]{64}$/)
    }
    for (const name of ['web_fetch', 'web_search', 'unknown']) {
      const other = new Map([['one', { name, arguments: '{}' }]])
      expect(parseGoalTurnReport(report(['one']), other, results, false).fingerprint).toBeUndefined()
    }
  })
  it('requires each research result to be successful and explicitly cited', () => {
    const research = new Map([['search', { name: 'web_search', arguments: '{"query":"example"}' }]])
    const verified = new Map([['search', { content: '{"results":[{"title":"example"}]}', denied: false, networkEvidence: true, networkHash: 'a'.repeat(64) }]])
    expect(parseGoalTurnReport(report(['search']), research, verified, false).fingerprint).toMatch(/^[a-f0-9]{64}$/)
    expect(parseGoalTurnReport(report(['search']), research, new Map([['search', { content: '{"results":[]}', denied: false }]]), false).fingerprint).toBeUndefined()
    expect(parseGoalTurnReport(report(['other']), research, verified, false).fingerprint).toBeUndefined()
  })
})
