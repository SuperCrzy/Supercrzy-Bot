/** Restore compare messages both before and after the chat store normalizes history. */
function compareText(content: unknown): string | undefined {
  if (typeof content === 'string') return content
  if (!Array.isArray(content) || content.length !== 1) return undefined
  const block = content[0]
  return block?.type === 'text' && typeof block.text === 'string' ? block.text : undefined
}

function readCompareContent(content: unknown): any | undefined {
  const text = compareText(content)?.trimStart()
  if (!text?.startsWith('{')) return undefined
  try {
    const parsed = JSON.parse(text)
    return Array.isArray(parsed?.results) ? parsed : undefined
  } catch { return undefined }
}

export function isCompareContent(content: unknown): boolean {
  return readCompareContent(content) !== undefined
}

export function parseCompareContent(content: unknown): any {
  return readCompareContent(content) ?? { results: [] }
}

/** Present a previous comparison as attributed conversation context for follow-up requests. */
export function compareContentForContext(content: unknown): string | undefined {
  const parsed = readCompareContent(content)
  if (!parsed || !parsed.results.every((item: unknown) => item && typeof item === 'object' && !Array.isArray(item))) return undefined
  const entries = parsed.results.map((item: Record<string, unknown>, index: number) => {
    const name = typeof item.label === 'string' && item.label.trim() ? item.label.trim() : typeof item.model === 'string' && item.model.trim() ? item.model.trim() : `Model ${index + 1}`
    const answer = typeof item.content === 'string' ? item.content.trim() : ''
    const error = typeof item.error === 'string' ? item.error.trim() : ''
    return [`[${name}]`, answer || '(No answer received)', ...(error ? [`(Incomplete or failed: ${error})`] : [])].join('\n')
  })
  const recommendation = typeof parsed.recommendation === 'string' ? parsed.recommendation.trim() : ''
  return ['[Previous model comparison]', ...entries, ...(recommendation ? [`[Comparison recommendation]\n${recommendation}`] : [])].join('\n\n')
}
