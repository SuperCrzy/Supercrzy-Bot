import { expect, it } from 'vitest'
import type { ChatMessage } from '@/types'
import { createChatStreamRegistry } from './chat-stream-registry'

it('keeps interleaved text and tool boundaries independent when another stream ends', async () => {
  const registry = createChatStreamRegistry()
  const a = { id: 'a', role: 'assistant', content: '', flow: [] } as unknown as ChatMessage
  const b = { id: 'b', role: 'assistant', content: '', flow: [] } as unknown as ChatMessage
  const first = registry.bind(a, 'thinking'), second = registry.bind(b, 'thinking')
  first.pushText('甲前'); first.flushTextNow()
  second.pushText('乙前'); second.flushTextNow()
  a.flow!.push({ kind: 'tool', tool: { id: 'tool-a', name: 'file_read', arguments: '', status: 'running' } } as any)
  first.closeTextSegment()
  registry.take('a')!.flushTextNow()
  await first.finish()
  second.pushText('乙后'); second.flushTextNow()
  registry.take('b')
  await second.finish()
  expect(a.flow?.filter(n => n.kind === 'text').map(n => (n as any).text)).toEqual(['甲前'])
  expect(a.flow?.some(n => n.kind === 'tool')).toBe(true)
  expect(b.flow?.filter(n => n.kind === 'text').map(n => (n as any).text)).toEqual(['乙前乙后'])
  expect(registry.get('a')).toBeUndefined()
  expect(registry.get('b')).toBeUndefined()
})
