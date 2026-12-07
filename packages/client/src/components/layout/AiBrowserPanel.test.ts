// @vitest-environment jsdom
import { createApp, h, nextTick, ref } from 'vue'
import { afterEach, expect, it, vi } from 'vitest'
const state = vi.hoisted(() => ({ current: null as any }))
vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }))
vi.mock('@/composables/useAiBrowser', () => ({ useAiBrowser: () => state.current }))
import AiBrowserPanel from './AiBrowserPanel.vue'
afterEach(() => { document.body.innerHTML = '' })
it('shows a waiting state until a new page frame arrives', async () => {
  state.current = { browserStatus: ref('实时'), browserUrl: ref('https://new.test/'), browserUrlInput: ref(''), browserScreenshotBase64: ref(''), browserLoading: ref(false), browserNative: ref(false), browserDomMode: ref(false), browserDom: ref(null), browserLog: ref([]), keyButtons: [], browserViewport: ref({width:1000,height:700}) }
  const root = document.createElement('div'), app = createApp({ render: () => h(AiBrowserPanel, { active: true, maximized: false, sessionId: 'test' }) })
  app.mount(root)
  try {
    expect(root.querySelector('.browser-live-text')?.textContent).toBe('aiBrowser.waitingFrame')
    expect(root.querySelector('.browser-placeholder')?.textContent).toContain('aiBrowser.waitingFrame')
    state.current.browserScreenshotBase64.value = 'image'
    await nextTick()
    expect(root.querySelector('.browser-live-text')?.textContent).toBe('aiBrowser.live')
    expect(root.querySelector('.browser-shot')).not.toBeNull()
  } finally { app.unmount() }
})
