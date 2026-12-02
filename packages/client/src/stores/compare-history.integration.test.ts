// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { createApp, h, nextTick } from 'vue'
import { useChatStore } from './chat'
import CompareResult from '@/components/chat/CompareResult.vue'
import { isCompareContent, parseCompareContent } from '@/utils/compare-content'

vi.mock('@/i18n', () => ({ default: () => ({ global: { t: (key: string) => key } }) }))
vi.mock('./app', () => ({ useAppStore: () => ({ resetCtxUsage: () => {} }) }))

afterEach(() => { vi.unstubAllGlobals(); document.body.innerHTML = '' })

it('saves, reloads and renders the original session compare after switching sessions', async () => {
  setActivePinia(createPinia())
  let saved: any
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === 'POST') { saved = JSON.parse(String(init.body)); return Response.json({}) }
    if (String(input) === '/api/sessions/a') return Response.json({ messages: [{ ...saved, created_at: '2026-01-01', attachments: JSON.stringify(saved.attachments) }] })
    return Response.json({ messages: [] })
  }))
  const chat = useChatStore()
  const comparison = { results: [
    { id: 'a', model: 'a', label: '模型甲', content: '已生成的回答' },
    { id: 'b', model: 'b', label: '模型乙', content: '部分回答', error: '已中断' },
  ] }
  chat.messages.set('a', [{ id: 'm', role: 'assistant', content: JSON.stringify(comparison), createdAt: '2026-01-01' }])
  chat.messages.set('b', [{ id: 'other', role: 'assistant', content: '另一个会话', createdAt: '2026-01-01' }])
  chat.currentSessionId = 'b'
  await chat.persistMessageById('a', 'm')
  await chat.loadMessages('a')

  const container = document.createElement('div')
  document.body.append(container)
  const app = createApp({ render() {
    const content = chat.messages.get(chat.currentSessionId || '')?.[0]?.content
    return isCompareContent(content) ? h(CompareResult, { data: parseCompareContent(content) }) : h('p', '普通会话')
  } })
  app.config.globalProperties.$t = (key: string) => key
  app.mount(container)
  expect(container.textContent).toContain('普通会话')
  chat.currentSessionId = 'a'
  await nextTick()
  expect(container.textContent).toContain('模型甲')
  expect(container.textContent).toContain('已生成的回答')
  expect(container.textContent).toContain('模型乙')
  expect(container.textContent).toContain('部分回答')
  expect(container.textContent).toContain('已中断')
  expect(container.textContent).not.toContain('"results"')
  app.unmount()
})
