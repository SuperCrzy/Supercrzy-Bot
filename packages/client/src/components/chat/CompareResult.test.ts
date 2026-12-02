// @vitest-environment jsdom
import { createApp, h, nextTick } from 'vue'
import { expect, it } from 'vitest'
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
