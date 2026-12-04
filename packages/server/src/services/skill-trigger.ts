/** Find an English keyword at a word start; short names must be whole tokens. */
function containsAsciiKeyword(text: string, keyword: string): boolean {
  let index = text.indexOf(keyword)
  while (index >= 0) {
    const before = text[index - 1] || ''
    const after = text[index + keyword.length] || ''
    if (!/[a-z0-9_]/.test(before) && (keyword.length > 2 || !/[a-z0-9_]/.test(after))) return true
    index = text.indexOf(keyword, index + 1)
  }
  return false
}

/** Match declared triggers without activating skills from incidental word fragments. */
export function matchesSkillKeywords(query: string, declared: string): boolean {
  const q = query.toLowerCase().trim()
  if (!q) return false
  return declared.split(',').map(keyword => keyword.trim().toLowerCase()).filter(Boolean)
    .some(keyword => {
      if (/^[a-z0-9]/.test(keyword)) {
        if (containsAsciiKeyword(q, keyword)) return true
        // Preserve useful explicit prefixes, but not tiny fragments like "hi".
        return /^[a-z0-9_-]{4,}$/.test(q) && keyword.startsWith(q)
      }
      if (q.includes(keyword)) return true
      return [...q].length >= 2 && keyword.includes(q)
    })
}

/** Description fallback follows the same word-boundary rule as triggers. */
export function matchesSkillDescription(query: string, description: string): boolean {
  const text = description.toLowerCase()
  const terms = query.toLowerCase().replace(/[，。！？；、,.!?;:]/g, ' ').split(/\s+/).filter(term => [...term].length >= 2)
  return terms.some(term => /^[a-z0-9]/.test(term) ? containsAsciiKeyword(text, term) : text.includes(term))
}
