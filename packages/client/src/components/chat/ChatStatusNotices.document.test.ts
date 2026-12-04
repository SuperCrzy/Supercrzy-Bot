// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref } from 'vue'
import ChatStatusNotices from './ChatStatusNotices.vue'

it('keeps the document warning visible until the user dismisses it', async () => {
  const root = document.createElement('div'), visible = ref(true), dismissed = vi.fn(() => { visible.value = false })
  const app = createApp({ render: () => h(ChatStatusNotices, { sending: false, unsaved: false, documentWarning: visible.value, onDismissDocumentWarning: dismissed }) })
  app.config.globalProperties.$t = (key: string) => key
  app.mount(root)
  try {
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('chat.docsContentUnavailable')
    root.querySelector('button')?.click()
    await nextTick()
    expect(dismissed).toHaveBeenCalledOnce()
    expect(root.querySelector('[role="alert"]')).toBeNull()
  } finally { app.unmount() }
})

it('shows a persistent conflict explanation and allows dismissal', async () => {
  const root = document.createElement('div'), visible = ref(true), dismiss = vi.fn(() => { visible.value = false })
  const app = createApp({ render: () => h(ChatStatusNotices, { sending: false, unsaved: false, branchWarning: visible.value ? 'conflict' : undefined, onDismissBranchWarning: dismiss }) })
  app.config.globalProperties.$t = (key: string) => key
  app.mount(root)
  try {
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('chat.branchConflictNotice')
    root.querySelector('button')?.click()
    await nextTick()
    expect(dismiss).toHaveBeenCalledOnce()
    expect(root.querySelector('[role="alert"]')).toBeNull()
  } finally { app.unmount() }
})
