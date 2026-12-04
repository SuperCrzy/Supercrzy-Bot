// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { createApp, h, nextTick } from 'vue'
import BgTaskBar from './BgTaskBar.vue'
const state = vi.hoisted(() => ({ session: 'b' }))
vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }))
vi.mock('@/stores/chat', () => ({ useChatStore: () => ({ get currentSessionId() { return state.session } }) }))
vi.mock('@/stores/app', () => ({ useAppStore: () => ({ bgTaskPreviewId: null, openBgTaskPreview: () => {} }) }))
vi.mock('@/composables/useSecondTick', () => ({ useSecondTick: () => ({ value: Date.now() }) }))
afterEach(() => { document.body.innerHTML = ''; vi.unstubAllGlobals() })
it('ignores another session’s global completion event', async () => {
  let listener!: (event: { data: string }) => void
  class FakeSource { addEventListener(_event: string, fn: typeof listener) { listener = fn } close() {} }
  vi.stubGlobal('EventSource', FakeSource)
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ tasks: [] })))
  const done = vi.fn(), root = document.createElement('div'); document.body.append(root)
  const app = createApp({ render: () => h(BgTaskBar, { onDone: done }) })
  app.config.globalProperties.$t = (key: string) => key
  app.mount(root)
  try {
    await nextTick()
    listener({ data: JSON.stringify({ id: 'task-a', sessionId: 'a', status: 'done' }) })
    expect(done).not.toHaveBeenCalled()
    listener({ data: JSON.stringify({ id: 'task-b', sessionId: 'b', status: 'done' }) })
    expect(done).toHaveBeenCalledOnce()
    expect(done.mock.calls[0][0].id).toBe('task-b')
  } finally { app.unmount() }
})
