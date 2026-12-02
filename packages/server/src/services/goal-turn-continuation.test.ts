/** A goal may continue after a file write only when the actual write succeeded
 * and a later, cited read returned the complete expected content. */
import { describe, it, expect } from 'vitest'
import { parseGoalTurnReport } from './goal-turn-report'

const call = (name: string, args: Record<string, unknown>, order: number) => ({ name, arguments: JSON.stringify(args), order })
const result = (content: string, order: number) => ({ content, denied: false, order })
const report = (ids: string[]) => `done for now\n<goal_report>{"action":"continue","evidence_call_ids":${JSON.stringify(ids)}}</goal_report>`
const write = (path: string, content: string, order: number) => call('file_write', { path, content }, order)
const read = (path: string, order: number) => call('file_read', { path }, order)

describe('continuing after a write', () => {
  it('continues only after a later successful cited full readback', () => {
    const calls = new Map([['w1', write('/tmp/goal/a.txt', 'hello', 1)], ['r1', read('/tmp/goal/a.txt', 3)]])
    const results = new Map([['w1', result('✅ created', 2)], ['r1', result('hello', 4)]])
    const out = parseGoalTurnReport(report(['w1', 'r1']), calls, results, false)
    expect(out.fingerprint).toBeTruthy()
    expect(out.summary).toBe('done for now')
    expect(parseGoalTurnReport(report(['w1']), calls, results, false).fingerprint).toBeUndefined()
  })
  it('stops when the write was never read back', () => {
    const calls = new Map([['w1', write('/tmp/goal/a.txt', 'hello', 1)]])
    expect(parseGoalTurnReport(report(['w1']), calls, new Map([['w1', result('✅ created', 2)]]), false).fingerprint).toBeUndefined()
  })
  it('stops for a different file or different content', () => {
    const results = new Map([['w1', result('✅ created', 2)], ['r1', result('other', 4)]])
    expect(parseGoalTurnReport(report(['w1', 'r1']), new Map([['w1', write('/tmp/goal/a.txt', 'hello', 1)], ['r1', read('/tmp/goal/b.txt', 3)]]), results, false).fingerprint).toBeUndefined()
    expect(parseGoalTurnReport(report(['w1', 'r1']), new Map([['w1', write('/tmp/goal/a.txt', 'hello', 1)], ['r1', read('/tmp/goal/a.txt', 3)]]), results, false).fingerprint).toBeUndefined()
  })
  it('stops when the read was requested before the write completed', () => {
    const calls = new Map([['w1', write('/tmp/goal/a.txt', 'hello', 1)], ['r1', read('/tmp/goal/a.txt', 2)]])
    const results = new Map([['w1', result('✅ created', 3)], ['r1', result('hello', 4)]])
    expect(parseGoalTurnReport(report(['w1', 'r1']), calls, results, false).fingerprint).toBeUndefined()
  })
  it('stops when path spellings differ because the working directory is not available for verification', () => {
    const calls = new Map([['w1', write('/tmp/goal/a.txt', 'x', 1)], ['r1', read('/tmp/goal/./a.txt', 3)]])
    const results = new Map([['w1', result('✅ created', 2)], ['r1', result('x', 4)]])
    expect(parseGoalTurnReport(report(['w1', 'r1']), calls, results, false).fingerprint).toBeUndefined()
  })
  it('continues after several separately verified writes', () => {
    const calls = new Map([['w1', write('/tmp/g/1.txt', '1', 1)], ['r1', read('/tmp/g/1.txt', 3)], ['w2', write('/tmp/g/2.txt', '2', 5)], ['r2', read('/tmp/g/2.txt', 7)]])
    const results = new Map([['w1', result('✅ created', 2)], ['r1', result('1', 4)], ['w2', result('✅ created', 6)], ['r2', result('2', 8)]])
    expect(parseGoalTurnReport(report(['r1', 'r2']), calls, results, false).fingerprint).toBeTruthy()
  })
  it('stops when one of several writes is not verified', () => {
    const calls = new Map([['w1', write('/tmp/g/1.txt', '1', 1)], ['r1', read('/tmp/g/1.txt', 3)], ['w2', write('/tmp/g/2.txt', '2', 5)]])
    const results = new Map([['w1', result('✅ created', 2)], ['r1', result('1', 4)], ['w2', result('✅ created', 6)]])
    expect(parseGoalTurnReport(report(['r1', 'w2']), calls, results, false).fingerprint).toBeUndefined()
  })
  it('stops after an unverified side effect or a user interaction', () => {
    const calls = new Map([['w1', write('/tmp/g/1.txt', '1', 1)], ['r1', read('/tmp/g/1.txt', 3)]])
    const results = new Map([['w1', result('✅ created', 2)], ['r1', result('1', 4)]])
    expect(parseGoalTurnReport(report(['r1']), calls, results, true).fingerprint).toBeUndefined()
    calls.set('s1', call('shell_exec', { command: 'echo test' }, 5))
    expect(parseGoalTurnReport(report(['r1']), calls, results, false).fingerprint).toBeUndefined()
  })
})
