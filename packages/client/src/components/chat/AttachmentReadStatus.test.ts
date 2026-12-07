// @vitest-environment jsdom
import { createApp, h, nextTick } from 'vue'
import { createI18n } from 'vue-i18n'
import { expect, it } from 'vitest'
import AttachmentReadStatus from './AttachmentReadStatus.vue'

it('shows returned coverage and does not claim comprehension', async () => {
  const root = document.createElement('div'); document.body.appendChild(root)
  const flow = [{ kind: 'tool', tool: { id: '1', name: 'read_uploaded_text', status: 'done', arguments: '{}', attachmentRead: { id: 'file', version: 'a'.repeat(64), start: 0, end: 20, total: 100 } } }]
  const app = createApp({ render: () => h(AttachmentReadStatus, { flow: flow as any }) })
  app.use(createI18n({ legacy: false, locale: 'zh', messages: { zh: { chat: { attachmentReadProgress: '附件 {n}：工具返回 {read} / {total}', attachmentReadDisclaimer: '工具返回不代表模型已理解内容。', attachmentReadNotRecorded: '附件 {n}：暂无分段读取记录' } } } }))
  app.mount(root)
  try { await nextTick(); expect(root.textContent).toContain('20 / 100'); expect(root.textContent).toContain('不代表模型已理解') }
  finally { app.unmount(); root.remove() }
})

it('warns for the current original when another file was read instead', async () => {
  const root = document.createElement('div'); document.body.appendChild(root)
  const flow = [{ kind: 'tool', tool: { id: '1', name: 'read_uploaded_text', status: 'done', arguments: '{}', attachmentRead: { id: 'other', version: 'a'.repeat(64), start: 0, end: 20, total: 100 } } }]
  const app = createApp({ render: () => h(AttachmentReadStatus, { flow: flow as any, expectedIds: ['original'] }) })
  app.use(createI18n({ legacy: false, locale: 'zh', messages: { zh: { chat: { attachmentReadProgress: '附件 {n}：工具返回 {read} / {total}', attachmentReadDisclaimer: '不代表理解', attachmentReadNotRecorded: '附件 {n}：暂无分段读取记录' } } } }))
  app.mount(root)
  try { await nextTick(); expect(root.textContent).toContain('暂无分段读取记录'); expect(root.textContent).not.toContain('20 / 100') }
  finally { app.unmount(); root.remove() }
})

it('shows inline inclusion without claiming the model understood', async () => {
  const root = document.createElement('div'); document.body.appendChild(root)
  const app = createApp({ render: () => h(AttachmentReadStatus, { expectedIds: ['original'], inlineIds: ['original'] }) })
  app.use(createI18n({ legacy: false, locale: 'zh', messages: { zh: { chat: { attachmentReadInline: '全文已放入请求，不代表已理解', attachmentReadNotRecorded: '暂无读取记录' } } } }))
  app.mount(root)
  try { await nextTick(); expect(root.textContent).toContain('全文已放入请求'); expect(root.textContent).toContain('不代表已理解'); expect(root.textContent).not.toContain('暂无读取记录') }
  finally { app.unmount(); root.remove() }
})
