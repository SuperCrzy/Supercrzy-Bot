// @vitest-environment jsdom
import { createApp, h, nextTick } from 'vue'
import { expect, it, vi } from 'vitest'
import CompareResult from './CompareResult.vue'

it('shows partial content and failure together in live and saved comparisons', async () => {
  const root = document.createElement('div')
  document.body.append(root)
  const data = { results: [{ id: 'bad', model: 'bad', label: 'Model', content: '部分回答', error: '响应中断' }] }
  const apps = [
    createApp({ render: () => h(CompareResult, { data, live: [{ id: 'bad', label: 'Model', text: '部分回答', done: true, error: '响应中断' }] }) }),
    createApp({ render: () => h(CompareResult, { data }) }),
  ]
  try {
    for (const app of apps) {
      app.config.globalProperties.$t = (key: string) => key
      app.mount(root); await nextTick()
      expect(root.textContent).toContain('部分回答')
      expect(root.textContent).toContain('响应中断')
      expect(root.textContent).toContain('chat.compareFailed')
      app.unmount()
    }
  } finally { root.remove() }
})

it('quotes the selected model answer and marks partial failures', async () => {
  const root = document.createElement('div'), onQuote = vi.fn()
  const data = { results: [{ id: 'a', model: 'a', label: 'Model A', content: '结果甲' }, { id: 'b', model: 'b', label: 'Model B', content: '部分结果', error: '中断' }] }
  const app = createApp({ render: () => h(CompareResult, { data, onQuote }) })
  app.config.globalProperties.$t = (key: string) => key
  app.mount(root)
  try {
    const buttons = root.querySelectorAll<HTMLButtonElement>('.compare-quote')
    expect(buttons).toHaveLength(2)
    buttons[1].click()
    expect(onQuote).toHaveBeenCalledWith({ label: 'Model B', text: '部分结果', partial: true })
  } finally { app.unmount() }
})
it('offers a quote only after a live model result has finished', () => {
  const root = document.createElement('div'), onQuote = vi.fn()
  const app = createApp({ render: () => h(CompareResult, { data: { results: [] }, live: [{ id: 'a', label: 'A', text: '完成', done: true }, { id: 'b', label: 'B', text: '正在生成', done: false }], onQuote }) })
  app.config.globalProperties.$t = (key: string) => key
  app.mount(root)
  try {
    const buttons = root.querySelectorAll<HTMLButtonElement>('.compare-quote')
    expect(buttons).toHaveLength(1)
    buttons[0].click()
    expect(onQuote).toHaveBeenCalledWith({ label: 'A', text: '完成', partial: false })
  } finally { app.unmount() }
})
