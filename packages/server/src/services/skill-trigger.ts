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

/** Resolve explicit composer mentions against installed names, preferring the longest exact name. */
export function selectedSkillNames(text: string, names: string[]): string[] {
  const input = text.toLocaleLowerCase()
  const candidates = names.filter(Boolean).map(name => ({ name, normalized: name.toLocaleLowerCase() }))
    .sort((a, b) => b.normalized.length - a.normalized.length)
  const selected = new Set<string>()
  // The welcome picker persists a translated, human-readable prefix rather
  // than an @ mention. Parse only its first line and exact installed names.
  const firstLine = text.split('\n', 1)[0]
  const zh = /^用户显式指定使用以下技能：(.+)。请优先使用这些技能完成任务。$/.exec(firstLine)
  const en = /^User explicitly asked to use these skills: (.+)\. Prioritize them\.$/i.exec(firstLine)
  let list = (zh?.[1] || en?.[1] || '').toLocaleLowerCase()
  while (list) {
    const found = candidates.find(({ normalized }) => list === normalized || list.startsWith(normalized + ', '))
    if (!found) break
    selected.add(found.name.toLocaleLowerCase())
    list = list.slice(found.normalized.length).replace(/^, /, '')
  }
  const marker = '@技能:'
  let index = input.indexOf(marker)
  while (index >= 0) {
    if (index === 0 || /\s/.test(input[index - 1])) {
      const start = index + marker.length
      const found = candidates.find(({ normalized }) => {
        if (!input.startsWith(normalized, start)) return false
        const after = input[start + normalized.length]
        return !after || /[\s，。！？、；：,.!?;:]/.test(after)
      })
      if (found) selected.add(found.name.toLocaleLowerCase())
    }
    index = input.indexOf(marker, index + marker.length)
  }
  return [...selected]
}
