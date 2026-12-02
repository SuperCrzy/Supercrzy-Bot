export interface CompareLiveColumn { id: string; label: string; text: string; done: boolean; error?: string }

/** Apply a model's text or terminal event without affecting the other columns. */
export function applyCompareColumnEvent(columns: CompareLiveColumn[], event: Record<string, unknown>): void {
  if ((event.t !== 'd' && event.t !== 'done') || typeof event.id !== 'string' || !event.id) return
  let column = columns.find(item => item.id === event.id)
  if (!column) {
    column = { id: event.id, label: typeof event.label === 'string' ? event.label : event.id.replace(/^ls-/, ''), text: '', done: false }
    columns.push(column)
  }
  if (event.t === 'd' && typeof event.text === 'string' && !column.done) column.text += event.text
  if (event.t === 'done' && !column.done) {
    column.done = true
    column.error = typeof event.error === 'string' ? event.error : ''
  }
}

/** Consume SSE while retaining already-applied columns if the stream fails. */
export async function readCompareStream(stream: ReadableStream<Uint8Array>, columns: CompareLiveColumn[], onRecommendation: (text: string) => void, onEnd: () => void): Promise<void> {
  const reader = stream.getReader(), decoder = new TextDecoder()
  let buffer = '', ended = false
  const consume = (line: string) => {
    if (!line.startsWith('data: ')) return
    try {
      const data = JSON.parse(line.slice(6))
      if (data.t === 'd' || data.t === 'done') applyCompareColumnEvent(columns, data)
      else if (data.t === 'reco' && typeof data.text === 'string') onRecommendation(data.text)
      else if (data.t === 'end') { ended = true; onEnd() }
    } catch { /* malformed SSE event */ }
  }
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n'); buffer = lines.pop() || ''
      for (const line of lines) consume(line)
    }
    buffer += decoder.decode()
    if (buffer) consume(buffer)
    if (!ended) throw new Error('compare_stream_interrupted')
  } finally { reader.releaseLock() }
}

/** Snapshot each model independently; unfinished columns remain visibly partial. */
export function snapshotCompareColumns(columns: CompareLiveColumn[], recommendation: string, unfinished: string) {
  return {
    results: columns.map(column => ({ id: column.id, model: column.id.replace(/^ls-/, ''), label: column.label, content: column.text, error: column.error || (column.done ? '' : unfinished) })),
    recommendation,
  }
}
