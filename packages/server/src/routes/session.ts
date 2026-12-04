import Router from 'koa-router'
import type { Context } from 'koa'
import { v4 as uuidv4 } from 'uuid'
import { getDB } from '../services/database'
import { upsertWorkspace } from './workspace'
import { readSession, isSignedIn } from '../services/account-store'
import { importCloudSession } from '../services/session-import'
import { createHash } from 'node:crypto'

function branchRevision(message: { role: string; content: string; attachments: string | null }): string {
  return createHash('sha256').update(JSON.stringify([message.role, message.content, message.attachments])).digest('hex')
}

export const sessionRouter = new Router({ prefix: '/api/sessions' })
/** Cross-session artifact listing, mounted at /api/artifacts. */
export const artifactsRouter = new Router({ prefix: '/api/artifacts' })

sessionRouter.post('/import', (ctx: Context) => {
  const account = isSignedIn() ? readSession() : null
  if (!account) { ctx.status = 401; ctx.body = { error: 'not_signed_in' }; return }
  if (ctx.get('X-Supercrzy-Account') !== account.accountId) { ctx.status = 409; ctx.body = { error: 'account_changed' }; return }
  try {
    const result = importCloudSession(getDB(), ctx.request.body)
    ctx.status = result === 'created' ? 201 : 409
    ctx.body = { result }
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    if (message === 'invalid_session' || message === 'invalid_message') { ctx.status = 400; ctx.body = { error: message }; return }
    if (message.includes('UNIQUE constraint failed')) { ctx.status = 409; ctx.body = { error: 'message_id_conflict' }; return }
    throw error
  }
})

// List sessions（归档过滤：默认只列未归档，?archived=1 列归档区，?archived=all 全部）
sessionRouter.get('/', (ctx: Context) => {
  const db = getDB()
  const q = String((ctx.query.archived as string) || '0')
  let sessions: Array<any>
  if (q === 'all') {
    sessions = db.prepare('SELECT * FROM sessions ORDER BY updated_at DESC').all() as Array<any>
  } else {
    sessions = db.prepare('SELECT * FROM sessions WHERE archived = ? ORDER BY updated_at DESC').all(Number(q)) as Array<any>
  }
  ctx.body = sessions
})

// Get session with messages
sessionRouter.get('/:id', (ctx: Context) => {
  const db = getDB()
  const session = db.prepare('SELECT * FROM sessions WHERE id = ?').get(ctx.params.id) as any
  if (!session) {
    ctx.status = 404
    ctx.body = { error: 'Session not found' }
    return
  }
  const messages = db
    .prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC')
    .all(ctx.params.id) as Array<any>
  // Parse attachments JSON for each message
  for (const msg of messages) {
    msg.branchRevision = branchRevision(msg)
    if (msg.attachments) {
      try {
        msg.attachments = JSON.parse(msg.attachments)
      } catch {
        // Preserve the rendering fallback, but let backup callers distinguish
        // corrupt metadata from a genuinely empty attachment list.
        msg.attachmentsCorrupt = true
        msg.attachments = []
      }
    } else {
      msg.attachments = []
    }
  }
  ctx.body = { ...session, messages }
})

// 会话产物列表：AI 在该会话生成/修改的文件（按时间倒序）
/**
 * Every artifact, across sessions.
 *
 * The per-session list above is what the chat panel needs; this is what a centre
 * view needs — the entry point is the file, not the conversation it came from. A
 * separate prefix keeps it out of the /:id route, where "all" would have been parsed
 * as a session id.
 */
artifactsRouter.get('/', (ctx: Context) => {
  const db = getDB()
  try {
    const rows = db.prepare(`
      SELECT a.*, s.title AS session_title
      FROM artifacts a
      LEFT JOIN sessions s ON s.id = a.session_id
      ORDER BY a.created_at DESC
      LIMIT 500
    `).all() as any[]
    ctx.body = rows
  } catch (e: any) {
    ctx.status = 500
    ctx.body = { error: e?.message || 'query failed' }
  }
})

sessionRouter.get('/:id/artifacts', (ctx: Context) => {
  const db = getDB()
  const artifacts = db
    .prepare('SELECT * FROM artifacts WHERE session_id = ? ORDER BY created_at DESC, rowid DESC')
    .all(ctx.params.id) as Array<any>
  ctx.body = artifacts
})

// 会话产物内容（文本类文件预览）
sessionRouter.get('/:id/artifacts/:artifactId/content', async (ctx: Context) => {
  const db = getDB()
  const art = db.prepare('SELECT * FROM artifacts WHERE id = ? AND session_id = ?').get(ctx.params.artifactId, ctx.params.id) as any
  if (!art) {
    ctx.status = 404
    ctx.body = { error: 'Artifact not found' }
    return
  }
  try {
    const { readFile } = await import('fs/promises')
    const content = await readFile(art.path, 'utf-8')
    ctx.body = { name: art.name, path: art.path, content: content.slice(0, 100000) }
  } catch (err: any) {
    ctx.status = 500
    ctx.body = { error: `读取文件失败: ${err.message}` }
  }
})

// 会话产物直出：HTML/图片等浏览器直接渲染打开，PPT/文档等触发下载
sessionRouter.get('/:id/artifacts/:artifactId/file', async (ctx: Context) => {
  const db = getDB()
  const art = db.prepare('SELECT * FROM artifacts WHERE id = ? AND session_id = ?').get(ctx.params.artifactId, ctx.params.id) as any
  if (!art) {
    ctx.status = 404
    ctx.body = { error: 'Artifact not found' }
    return
  }
  try {
    const { readFile } = await import('fs/promises')
    const data = await readFile(art.path)
    ctx.status = 200
    ctx.set('Content-Type', art.mime || 'application/octet-stream')
    // Generated files are untrusted. In particular, HTML/SVG must not execute
    // with the application's origin or call its local APIs. Omit
    // allow-same-origin even when scripts are needed for interactive previews.
    ctx.set('Content-Security-Policy', "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; form-action 'none'; base-uri 'none'")
    ctx.set('X-Content-Type-Options', 'nosniff')
    // 浏览器能内联渲染的类型直接打开；其余（pptx/docx 等）下载
    const inlineTypes = ['text/', 'image/', 'application/javascript', 'application/json', 'application/xml']
    const inline = inlineTypes.some((t) => (art.mime || '').startsWith(t))
    ctx.set('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${encodeURIComponent(art.name)}"`)
    ctx.body = data
  } catch (err: any) {
    ctx.status = 500
    ctx.body = { error: `读取文件失败: ${err.message}` }
  }
})

// 打开本地产物：直接调用系统默认程序（PPT→Keynote/PowerPoint、文档→对应软件），
// reveal=true 时在文件管理器中显示所在文件夹。产物在本机生成，无需重新下载。
sessionRouter.post('/:id/artifacts/:artifactId/open', async (ctx: Context) => {
  const db = getDB()
  const art = db.prepare('SELECT * FROM artifacts WHERE id = ? AND session_id = ?').get(ctx.params.artifactId, ctx.params.id) as any
  if (!art) {
    ctx.status = 404
    ctx.body = { error: 'Artifact not found' }
    return
  }
  const reveal = !!(ctx.request.body as any)?.reveal
  try {
    const { existsSync } = await import('fs')
    if (!existsSync(art.path)) {
      ctx.status = 404
      ctx.body = { error: '文件不存在（可能已被移动或删除）' }
      return
    }
    const { execFile } = await import('child_process')
    const isWin = process.platform === 'win32'
    await new Promise<void>((resolve, reject) => {
      if (isWin && !reveal) {
        // `start` is a cmd.exe builtin, not an executable: execFile('start', …)
        // fails with ENOENT on every Windows machine. Go through cmd /c, and
        // quote the path so spaces in the file name survive. The empty "" that
        // follows `start` is start's window-title argument — without it a quoted
        // path would be taken as the title and nothing would open.
        execFile('cmd', ['/c', 'start', '""', art.path], { windowsVerbatimArguments: true, windowsHide: true },
          (err) => (err ? reject(err) : resolve()))
        return
      }
      // On Windows `/select,<path>` must be a single token; splitting it into two
      // arguments made explorer treat the path as a second switch and do nothing.
      const cmd = isWin ? 'explorer' : 'open'
      const args = isWin ? [`/select,${art.path}`] : reveal ? ['-R', art.path] : [art.path]
      // windowsHide: a console window would otherwise flash on every reveal.
      execFile(cmd, args, { windowsHide: true }, (err) => (err ? reject(err) : resolve()))
    })
    ctx.body = { success: true, opened: art.path, reveal }
  } catch (err: any) {
    ctx.status = 500
    ctx.body = { error: `打开失败: ${err.message}` }
  }
})

// Create session
sessionRouter.post('/', (ctx: Context) => {
  const db = getDB()
  const body = ctx.request.body as { id?: string; title?: string; model?: string; workspace_dir?: string; permission_level?: string; collab_mode?: string }
  // 接受前端传入的 ID，没有则自动生成
  const id = body.id || uuidv4()
  const ws = (body.workspace_dir || '').trim()
  const level = ['workspace-only', 'sandbox', 'full'].includes(body.permission_level || '')
    ? body.permission_level
    : 'sandbox'
  // 超级协作平台：'semi'|'senate' 标记为协作任务会话，null=普通对话
  const collab = body.collab_mode === 'semi' || body.collab_mode === 'senate' ? body.collab_mode : null
  db.transaction(() => {
    db.prepare('INSERT INTO sessions (id, title, model, workspace_dir, permission_level, collab_mode) VALUES (?, ?, ?, ?, ?, ?)').run(
      id,
      body.title || 'New Chat',
      body.model || 'deepseek-v4-pro',
      ws,
      level,
      collab
    )
    // 工作区索引与会话必须一起提交，避免失败后留下半条记录。
    upsertWorkspace(ws)
  })()
  ctx.body = { id, title: body.title || 'New Chat', model: body.model || 'deepseek-v4-pro', workspace_dir: ws, permission_level: level, collab_mode: collab }
  ctx.status = 201
})

// Update session
sessionRouter.patch('/:id', (ctx: Context) => {
  const db = getDB()
  const body = ctx.request.body as { title?: string; model?: string; workspace_dir?: string; permission_level?: string; archived?: boolean }
  if (!db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(ctx.params.id)) {
    ctx.status = 404
    ctx.body = { error: 'Session not found' }
    return
  }
  if (body.archived !== undefined && typeof body.archived !== 'boolean') {
    ctx.status = 400
    ctx.body = { error: 'Invalid archived state' }
    return
  }
  if (body.title) {
    db.prepare("UPDATE sessions SET title = ?, updated_at = datetime('now') WHERE id = ?")
      .run(body.title, ctx.params.id)
  }
  if (body.model) {
    db.prepare("UPDATE sessions SET model = ?, updated_at = datetime('now') WHERE id = ?")
      .run(body.model, ctx.params.id)
  }
  if (body.workspace_dir !== undefined) {
    db.prepare("UPDATE sessions SET workspace_dir = ?, updated_at = datetime('now') WHERE id = ?")
      .run((body.workspace_dir || '').trim(), ctx.params.id)
  }
  if (body.permission_level !== undefined && ['workspace-only', 'sandbox', 'full'].includes(body.permission_level)) {
    db.prepare("UPDATE sessions SET permission_level = ?, updated_at = datetime('now') WHERE id = ?")
      .run(body.permission_level, ctx.params.id)
  }
  if (body.archived !== undefined) {
    db.prepare('UPDATE sessions SET archived = ?, updated_at = datetime(\'now\') WHERE id = ?')
      .run(body.archived ? 1 : 0, ctx.params.id)
  }
  ctx.body = { success: true }
})

// Delete session
sessionRouter.delete('/:id', (ctx: Context) => {
  const db = getDB()
  const result = db.prepare('DELETE FROM sessions WHERE id = ?').run(ctx.params.id)
  if (result.changes === 0) {
    ctx.status = 404
    ctx.body = { error: 'Session not found' }
    return
  }
  ctx.body = { success: true }
})

// Delete message from session（消息操作栏"删除"）
sessionRouter.delete('/:id/messages/:msgId', (ctx: Context) => {
  const db = getDB()
  const result = db.prepare('DELETE FROM messages WHERE id = ? AND session_id = ?').run(ctx.params.msgId, ctx.params.id)
  if (result.changes === 0) {
    ctx.status = 404
    ctx.body = { error: 'Message not found' }
    return
  }
  ctx.body = { success: true }
})

// 批量作废分支：删除指定消息及其之后的所有消息（编辑/重生成时旧分支作废，对齐 GPT regenerate 分支语义）
// DELETE /api/sessions/:id/messages?after=msgId
sessionRouter.delete('/:id/messages', (ctx: Context) => {
  const db = getDB()
  const after = String((ctx.query.after as string) || '')
  if (!after) {
    ctx.status = 400
    ctx.body = { error: 'after is required' }
    return
  }
  const row = db.prepare('SELECT created_at, rowid AS message_order FROM messages WHERE id = ? AND session_id = ?').get(after, ctx.params.id) as { created_at: string; message_order: number } | undefined
  if (!row) {
    ctx.status = 404
    ctx.body = { error: 'Message not found' }
    return
  }
  // 按 created_at 排序，删除 >= 目标消息序号之后的全部消息（含目标）
  db.prepare(
    'DELETE FROM messages WHERE session_id = ? AND (created_at > ? OR (created_at = ? AND rowid >= ?))',
  ).run(ctx.params.id, row.created_at, row.created_at, row.message_order)
  ctx.body = { success: true }
})

// Replace a conversation branch and insert its new user message atomically.
sessionRouter.post('/:id/messages/replace-branch', (ctx: Context) => {
  const db = getDB(), sessionId = ctx.params.id
  const body = ctx.request.body as { fromId?: unknown; expectedTailId?: unknown; expectedIds?: unknown; expectedRevisions?: unknown; message?: { id?: unknown; content?: unknown; attachments?: unknown } } | undefined
  const msg = body?.message
  if (typeof body?.fromId !== 'string' || !body.fromId || typeof body.expectedTailId !== 'string' || !body.expectedTailId || !Array.isArray(body.expectedIds) || !body.expectedIds.length || !body.expectedIds.every((id: unknown) => typeof id === 'string' && !!id) || body.expectedIds[0] !== body.fromId || body.expectedIds.at(-1) !== body.expectedTailId || !Array.isArray(body.expectedRevisions) || body.expectedRevisions.length !== body.expectedIds.length || !body.expectedRevisions.every((rev: unknown) => typeof rev === 'string' && /^[a-f0-9]{64}$/.test(rev)) || typeof msg?.id !== 'string' || !msg.id || typeof msg.content !== 'string' || (msg.attachments !== undefined && !Array.isArray(msg.attachments))) {
    ctx.status = 400; ctx.body = { error: 'invalid_branch_replacement' }; return
  }
  const replacementId = msg.id, content = msg.content, attachments = msg.attachments as Array<{ id?: unknown }> | undefined, expectedIds = body.expectedIds as string[], expectedRevisions = body.expectedRevisions as string[]
  const result = db.transaction(() => {
    const target = db.prepare('SELECT created_at, rowid AS message_order FROM messages WHERE id = ? AND session_id = ?').get(body.fromId, sessionId) as { created_at: string; message_order: number } | undefined
    const tail = db.prepare('SELECT id FROM messages WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(sessionId) as { id: string } | undefined
    if (!target || tail?.id !== body.expectedTailId || db.prepare('SELECT 1 FROM messages WHERE id = ?').get(replacementId)) return false
    const current = db.prepare('SELECT id, role, content, attachments FROM messages WHERE session_id = ? AND (created_at > ? OR (created_at = ? AND rowid >= ?)) ORDER BY created_at, rowid').all(sessionId, target.created_at, target.created_at, target.message_order) as Array<{ id: string; role: string; content: string; attachments: string | null }>
    if (current.length !== expectedIds.length || current.some((row, i) => row.id !== expectedIds[i] || branchRevision(row) !== expectedRevisions[i])) return false
    db.prepare('DELETE FROM messages WHERE session_id = ? AND (created_at > ? OR (created_at = ? AND rowid >= ?))').run(sessionId, target.created_at, target.created_at, target.message_order)
    db.prepare('INSERT INTO messages (id, session_id, role, content, attachments, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(replacementId, sessionId, 'user', content, attachments?.length ? JSON.stringify(attachments) : null, target.created_at)
    db.prepare("UPDATE sessions SET updated_at = datetime('now') WHERE id = ?").run(sessionId)
    const bind = db.prepare("UPDATE uploads SET session_id = ? WHERE id = ? AND (session_id IS NULL OR session_id = '')")
    for (const file of attachments || []) if (typeof file?.id === 'string') bind.run(sessionId, file.id)
    return true
  })()
  if (!result) { ctx.status = 409; ctx.body = { error: 'branch_changed' }; return }
  ctx.status = 201; ctx.body = { id: replacementId, branchRevision: branchRevision({ role: 'user', content, attachments: attachments?.length ? JSON.stringify(attachments) : null }) }
})

// 消息反馈（点赞/点踩持久化）：feedback = 'up' | 'down' | null（取消）
sessionRouter.post('/messages/:msgId/feedback', (ctx: Context) => {
  const { feedback } = (ctx.request.body as any) || {}
  if (!['up', 'down', null, ''].includes(feedback)) {
    ctx.status = 400
    ctx.body = { error: 'feedback must be up|down|null' }
    return
  }
  const db = getDB()
  const value = feedback || null
  const result = db.prepare('UPDATE messages SET feedback = ? WHERE id = ?').run(value, ctx.params.msgId)
  if (result.changes === 0) {
    ctx.status = 404
    ctx.body = { error: 'Message not found' }
    return
  }
  ctx.body = { ok: true, feedback: value }
})

// Add message to session (幂等：用 INSERT OR REPLACE 支持重复调用)
sessionRouter.post('/:id/messages', (ctx: Context) => {
  const db = getDB()
  const body = ctx.request.body as {
    id?: string
    role: string
    content: string
    token_count?: number
    /** true = token_count 由前端按字符估算；false/缺省 = 模型返回的真实 usage */
    token_estimated?: boolean
    cost?: number
    elapsed_ms?: number
    /** 真正产出这条回复的模型（usage 事件下发，fallback 后是备用模型） */
    model?: string
    attachments?: Array<{ id: string; name: string; type: string; size: number; url: string; thumbnailUrl?: string }>
  }

  if (!body.role || body.content === undefined) {
    ctx.status = 400
    ctx.body = { error: 'role and content are required' }
    return
  }

  const session = db.prepare('SELECT id FROM sessions WHERE id = ?').get(ctx.params.id)
  if (!session) {
    ctx.status = 404
    ctx.body = { error: 'Session not found' }
    return
  }

  // 接受前端传入的 ID，没有则自动生成
  const id = body.id || uuidv4()
  const attachmentsJson = body.attachments ? JSON.stringify(body.attachments) : null
  // 估算标记：只有前端明确声明估算时才置 1，避免把真实 usage 标成估算
  const tokenEstimated = body.token_estimated === true ? 1 : 0
  // 模型归属：只认前端从 usage 事件拿到的真实模型；缺省 NULL（= 归因不可靠）
  const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : null

  // 检查消息是否已存在（幂等）
  const existing = db.prepare('SELECT id, session_id FROM messages WHERE id = ?').get(id) as { id: string; session_id: string } | undefined
  if (existing && existing.session_id !== ctx.params.id) {
    ctx.status = 409
    ctx.body = { error: 'message_id_conflict' }
    return
  }
  const attachmentPayload: unknown = body.attachments
  const files = Array.isArray(attachmentPayload) ? attachmentPayload
    : attachmentPayload && typeof attachmentPayload === 'object' && 'attachments' in attachmentPayload && Array.isArray(attachmentPayload.attachments)
      ? attachmentPayload.attachments : []
  const attachmentIds = [...new Set(files.map((file: any) => typeof file?.id === 'string' ? file.id : '').filter(Boolean))]
  db.transaction(() => {
  if (existing) {
    // 更新已有消息内容
    db.prepare(
      'UPDATE messages SET content = ?, token_count = ?, token_estimated = ?, cost = ?, elapsed_ms = ?, model = ?, attachments = ? WHERE id = ? AND session_id = ?'
    ).run(body.content, body.token_count || null, tokenEstimated, body.cost || null, body.elapsed_ms || null, model, attachmentsJson, id, ctx.params.id)
  } else {
    db.prepare(
      'INSERT INTO messages (id, session_id, role, content, token_count, token_estimated, cost, elapsed_ms, model, attachments) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(id, ctx.params.id, body.role, body.content, body.token_count || null, tokenEstimated, body.cost || null, body.elapsed_ms || null, model, attachmentsJson)
  }

  // Update session timestamp
  db.prepare("UPDATE sessions SET updated_at = datetime('now') WHERE id = ?").run(ctx.params.id)
  if (attachmentIds.length) {
    const bind = db.prepare("UPDATE uploads SET session_id = ? WHERE id = ? AND (session_id IS NULL OR session_id = '')")
    for (const attachmentId of attachmentIds) bind.run(ctx.params.id, attachmentId)
  }
  })()

  const saved = db.prepare('SELECT role, content, attachments FROM messages WHERE id = ? AND session_id = ?').get(id, ctx.params.id) as { role: string; content: string; attachments: string | null }
  ctx.body = { id, ...body, branchRevision: branchRevision(saved) }
  ctx.status = 201
})
