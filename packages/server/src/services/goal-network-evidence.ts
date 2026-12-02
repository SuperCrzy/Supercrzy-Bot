/** Accept only structured, nonempty search/read results as research progress. */
export function isGoalNetworkEvidence(name: string, content: string): boolean {
  try {
    const value = JSON.parse(content)
    if (name === 'web_search') return Array.isArray(value?.results) && value.results.some((item: any) => typeof item?.title === 'string' && !!item.title.trim() && typeof item?.url === 'string' && /^https?:\/\//i.test(item.url))
    if (name === 'web_fetch') return value?.ok === true && typeof value.content === 'string' && !!value.content.trim() && value.content !== '(空内容)'
  } catch { /* a failure or non-structured response is not evidence */ }
  return false
}
