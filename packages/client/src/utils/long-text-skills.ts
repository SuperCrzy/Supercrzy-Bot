/** Preserve explicit skill mentions made in the user's original composer text. */
export function longTextSkillMentions(text: string): string {
  const mentions: string[] = []
  const marker = '@技能:'
  let pos = 0, remaining = 8_000
  while (remaining > marker.length) {
    const index = text.indexOf(marker, pos)
    if (index < 0) break
    pos = index + marker.length
    if (index > 0 && !/\s/.test(text[index - 1])) continue
    const endOfLine = text.indexOf('\n', index)
    const end = Math.min(endOfLine < 0 ? text.length : endOfLine, index + Math.min(256, remaining))
    const mention = text.slice(index, end).trim()
    if (mention.length > marker.length) { mentions.push(mention); remaining -= mention.length + 1 }
  }
  return mentions.join('\n')
}

/** Add the continuation instruction only for a freshly converted draft. */
export function composeLongTextMessage(text: string, original: string, prompt: string): string {
  if (!original && text) return text
  return [text, longTextSkillMentions(original), prompt].filter(Boolean).join('\n\n')
}
