import { expect, it } from 'vitest'
import main from '../main.ts?raw'

// Global components are intentionally registered by name so unused UI widgets
// can be removed from the startup bundle. Catch new template tags that would
// otherwise render as inert HTML in production.
const views = import.meta.glob('../**/*.vue', { query: '?raw', import: 'default', eager: true }) as Record<string, string>
const toComponent = (tag: string) => tag.split('-').map(part => part[0].toUpperCase() + part.slice(1)).join('')

it('registers every Naive UI component used by templates', () => {
  const list = main.match(/app\.use\(create\(\{\s*components:\s*\[([\s\S]*?)\]/)?.[1] || ''
  const registered = new Set(list.match(/\bN[A-Z]\w*/g) || [])
  const missing: string[] = []
  for (const [file, source] of Object.entries(views)) {
    for (const tag of source.matchAll(/<(n-[a-z][\w-]*)\b/gi)) {
      const name = toComponent(tag[1].toLowerCase())
      if (!registered.has(name)) missing.push(`${file}: ${name}`)
    }
  }
  expect(missing).toEqual([])
})
