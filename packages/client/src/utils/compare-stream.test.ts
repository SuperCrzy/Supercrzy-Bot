import { describe, expect, it } from 'vitest'
import { applyCompareColumnEvent, readCompareStream, snapshotCompareColumns, type CompareLiveColumn } from './compare-stream'

describe('comparison stream', () => {
  it('keeps partial output and failure on the right model while another succeeds', () => {
    const columns: CompareLiveColumn[] = [{ id: 'ls-ok', label: 'OK', text: '', done: false }, { id: 'ls-bad', label: 'Bad', text: '', done: false }]
    applyCompareColumnEvent(columns, { t: 'd', id: 'ls-bad', text: '部分结果' })
    applyCompareColumnEvent(columns, { t: 'd', id: 'ls-ok', text: '完整结果' })
    applyCompareColumnEvent(columns, { t: 'done', id: 'ls-bad', error: '响应中断' })
    applyCompareColumnEvent(columns, { t: 'done', id: 'ls-ok' })
    applyCompareColumnEvent(columns, { t: 'done', id: 'ls-bad' })
    expect(columns).toEqual([
      { id: 'ls-ok', label: 'OK', text: '完整结果', done: true, error: '' },
      { id: 'ls-bad', label: 'Bad', text: '部分结果', done: true, error: '响应中断' },
    ])
  })
  it('preserves each partial answer when the stream disconnects before the end event', async () => {
    const columns: CompareLiveColumn[] = [{ id: 'ls-a', label: 'A', text: '', done: false }, { id: 'ls-b', label: 'B', text: '', done: false }]
    const encoder = new TextEncoder()
    let stage = 0
    const stream = new ReadableStream<Uint8Array>({ pull(controller) {
      if (stage++ === 0) controller.enqueue(encoder.encode('data: {"t":"d","id":"ls-a","text":"部分 A"}\n\ndata: {"t":"done","id":"ls-a"}\n\ndata: {"t":"d","id":"ls-b","text":"部分 B"}\n\n'))
      else controller.error(new Error('connection lost'))
    } })
    await expect(readCompareStream(stream, columns, () => {}, () => {})).rejects.toThrow('connection lost')
    const result = snapshotCompareColumns(columns, '', '对比中断')
    expect(result.results).toMatchObject([{ content: '部分 A', error: '' }, { content: '部分 B', error: '对比中断' }])
  })
  it('processes a final unterminated SSE line and requires the end event', async () => {
    const columns: CompareLiveColumn[] = []
    const stream = new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"t":"d","id":"x","text":"结果"}\n\ndata: {"t":"end"}'))
      controller.close()
    } })
    let ended = false
    await readCompareStream(stream, columns, () => {}, () => { ended = true })
    expect(ended).toBe(true)
    expect(columns[0].text).toBe('结果')
  })
})
