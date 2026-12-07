/**
 * 文件上传处理（选文件 → 上传 → 自动 OCR）。
 *
 * 抽自 `ChatView.vue`（I10 低风险批）。`uploadedFiles` 本体仍留在组件里 —— 发送管线要读它，
 * 这里只负责"往里面加"和"从里面删"。
 *
 * 两个刻意的行为：
 *   · OCR 是**旁路**的：上传成功即返回，OCR 结果晚到就补写到对应附件上，失败静默 ——
 *     不能让 OCR 拖慢或阻断发送（图片文字只是增强，不是必需品）
 *   · 无论成败都要清空 `<input type=file>` 的 value —— 否则同一个文件第二次选不上（change 不触发）
 */
import { computed, ref, watch, type Ref } from 'vue'
import type { Attachment } from '@/types'
import { errMsg } from '@/utils/i18n-error'

export interface UseAttachmentsOptions {
  /** 已选附件列表（组件持有，本组合式只读写内容） */
  uploadedFiles: Ref<Attachment[]>
  /** 当前会话 id（作为上传归属，后端按会话关联文件） */
  sessionId: () => string | undefined
  accountId?: () => string
  addAttachments: (sessionId: string | null, files: Attachment[]) => void
  updateAttachment: (sessionId: string | null, predicate: (file: Attachment) => boolean, update: (file: Attachment) => void) => void
  /** 隐藏的 file input（用于上传结束后重置 value） */
  fileInputRef: Ref<HTMLInputElement | undefined | null>
  t: (key: string, params?: Record<string, unknown>) => string
  /** 错误出口（组件传 naive-ui 的 message.error 之类） */
  onError: (msg: string) => void
  /** 上传接口，默认 /api/upload（测试可替换） */
  uploadUrl?: string
  /** OCR 接口，默认 /api/ocr（测试可替换） */
  ocrUrl?: string
}

export function useAttachments(opts: UseAttachmentsOptions) {
  const uploading = ref(false)
  let pendingUploads = 0, accountEpoch = 0
  const pendingByScope = ref(new Map<string, number>())
  const scope = (sid: string | undefined, owner: string) => JSON.stringify([owner, sid || null])
  const uploadingCurrent = computed(() => (pendingByScope.value.get(scope(opts.sessionId(), opts.accountId?.() || '')) || 0) > 0)
  if (opts.accountId) watch(opts.accountId, () => { accountEpoch++ }, { flush: 'sync' })
  const uploadUrl = opts.uploadUrl ?? '/api/upload'
  const ocrUrl = opts.ocrUrl ?? '/api/ocr'

  /** 上传成功后旁路跑 OCR，结果回填到附件上（失败静默，不影响发送） */
  function runOcr(file: Attachment, sessionId: string | null, ownerEpoch: number) {
    fetch(ocrUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: file.url }),
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((res) => {
        if (ownerEpoch === accountEpoch && res && Array.isArray(res.texts) && res.texts.length > 0) {
          opts.updateAttachment(sessionId, (a) => a.id === file.id, (a) => { a.ocrTexts = res.texts })
        }
      })
      .catch(() => { /* OCR 失败不影响发送 */ })
  }

  async function uploadFiles(rawFiles: File[], options?: { canAttach?: (files: Attachment[]) => boolean; mapFile?: (file: Attachment) => Attachment; onRejected?: (files: Attachment[]) => void }): Promise<Attachment[] | null> {
    if (!rawFiles.length) return null
    pendingUploads++
    uploading.value = true
    const formData = new FormData()
    const sid = opts.sessionId(), ownerEpoch = accountEpoch
    const uploadScope = scope(sid, opts.accountId?.() || '')
    pendingByScope.value.set(uploadScope, (pendingByScope.value.get(uploadScope) || 0) + 1)
    if (sid) formData.append('session_id', sid)
    for (const file of rawFiles) formData.append('files', file)
    try {
      const res = await fetch(uploadUrl, { method: 'POST', body: formData })
      if (!res.ok) {
        const err = await res.json().catch(() => ({}))
        throw new Error(errMsg(err.code, err.error || opts.t('chat.uploadFailed')))
      }
      const data = await res.json()
      if (ownerEpoch !== accountEpoch) { opts.onError(opts.t('chat.uploadAccountChanged')); return null }
      if (!Array.isArray(data.files) || data.files.length !== rawFiles.length) throw new Error(opts.t('chat.uploadFailed'))
      const files = (data.files as Attachment[]).map(file => options?.mapFile ? options.mapFile(file) : file)
      if (options?.canAttach && !options.canAttach(files)) { options.onRejected?.(files); return null }
      opts.addAttachments(sid || null, files)
      for (const f of files) if (f.type?.startsWith('image/') && f.url) runOcr(f, sid || null, ownerEpoch)
      return files
    } catch (err: any) {
      opts.onError(opts.t('chat.uploadFailMsg', { msg: err.message }))
      return null
    } finally {
      pendingUploads--
      const left = (pendingByScope.value.get(uploadScope) || 1) - 1
      if (left) pendingByScope.value.set(uploadScope, left); else pendingByScope.value.delete(uploadScope)
      uploading.value = pendingUploads > 0
    }
  }

  async function handleFileSelect(event: Event) {
    const input = event.target as HTMLInputElement
    try { await uploadFiles(Array.from(input.files || [])) }
    finally { input.value = '' }
  }

  function removeFile(index: number) {
    opts.uploadedFiles.value.splice(index, 1)
  }

  function openAttachment(att: Attachment) {
    // noopener: the opened tab must not be able to reach back into the app
    // via window.opener (same-origin hardening, matches useArtifacts).
    window.open(att.url, '_blank', 'noopener,noreferrer')
  }

  return { uploading, uploadingCurrent, uploadFiles, handleFileSelect, removeFile, openAttachment }
}
