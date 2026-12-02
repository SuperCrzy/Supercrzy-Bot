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
