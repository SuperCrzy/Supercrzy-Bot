// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { createApp, h } from 'vue'
import EditMessageAttachments from './EditMessageAttachments.vue'

it('shows original attachments and lets the user remove one or cancel editing', () => {
  const root = document.createElement('div'), remove = vi.fn(), cancel = vi.fn()
  const files = [{ id: 'one', name: 'report.pdf', type: 'application/pdf', size: 1, url: '/api/upload/files/a.pdf' }]
  const app = createApp({ render: () => h(EditMessageAttachments, { files, onRemove: remove, onCancel: cancel }) })
  app.config.globalProperties.$t = ((key: string, params?: { name?: string }) => params?.name ? `${key} ${params.name}` : key) as any
  app.mount(root)
  try {
    expect(root.textContent).toContain('report.pdf')
    root.querySelector<HTMLButtonElement>('[aria-label="chat.removeEditAttachment report.pdf"]')?.click()
    root.querySelector<HTMLButtonElement>('.edit-header button')?.click()
    expect(remove).toHaveBeenCalledWith('one')
    expect(cancel).toHaveBeenCalledOnce()
  } finally { app.unmount() }
})

it('offers editing the original for automatically converted text', () => {
  const root = document.createElement('div'), editOriginal = vi.fn()
  const files = [{ id: 'long', name: 'long.md', type: 'text/markdown', size: 5, url: '/api/upload/files/a.md', source: 'auto_text' }]
  const app = createApp({ render: () => h(EditMessageAttachments, { files: files as any, onEditOriginal: editOriginal }) })
  app.config.globalProperties.$t = ((key: string) => key) as any
  app.mount(root)
  try {
    const button = [...root.querySelectorAll('button')].find(item => item.textContent === 'chat.editLongOriginal')
    expect(button).toBeDefined()
    button?.click()
    expect(editOriginal).toHaveBeenCalledWith('long')
  } finally { app.unmount() }
})
