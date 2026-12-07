import { defineStore } from 'pinia'
import i18n from '@/i18n'
import { ref, computed } from 'vue'
import type { ChatSession, ChatMessage, ContentBlock, TextBlock, ChatFlowNode } from '@/types'
import { reconcileAnswerText } from '@/utils/flow-reconcile'
import { parseResponseTextItems } from '@/utils/response-items'
import { extractSvgs, SVG_CODE_BLOCK_RE, SVG_BARE_RE } from '@/utils/svg-extract'
import { useAppStore } from './app'
import { useAccountStore } from './account'

/** 加载端对账补建的正文节点 id 序号（避免同毫秒内重复） */
let restoreSeq = 0

/** 将旧格式字符串 content 转为 ContentBlock[] */
function normalizeContent(content: any): ContentBlock[] {
  if (Array.isArray(content)) return content as ContentBlock[]
  if (typeof content === 'string') {
    // 尝试解析 JSON 数组（Agent 存储的消息格式）
    if (content.trim().startsWith('[')) {
      try {
        const parsed = JSON.parse(content)
        if (Array.isArray(parsed)) return parsed as ContentBlock[]
      } catch { /* fall through */ }
    }
    // 兼容 JSON.stringify 后的纯字符串（"你好" 带引号落库，旧数据）→ 解包，避免渲染时出现多余的引号
    if (content.trimStart().startsWith('"')) {
      try {
        const parsed = JSON.parse(content)
        if (typeof parsed === 'string') return parsed ? [{ type: 'text', text: parsed }] : []
      } catch { /* fall through */ }
    }
    return content ? [{ type: 'text', text: content }] : []
  }
  return []
}

/**
 * 空回复判定（2026-09-29 归因 #6）。
 *
 * ## 归因结论（真实运行库 `~/.supercrzy/data/supercrzy.db`，只读查证）
 *
 * 160 条 assistant 中 9 条（**5.6%**）content 为空。逐条比对后确认：
 * **这 9 条的 `created_at` 与它前面那条 user 消息精确到"同一秒"、`elapsed_ms` 为 NULL**
 * ⇒ 行是**轮次开始时**就建好的占位，随后这一轮始终没写入正文。
 * 按日分布：08-28 ×1 / 09-04 ×1 / **09-18 ×2（都在长会话 `3fc4d08f`，正是已知的
 * `reasoning_content` 400 那个会话）** / 09-25 ×4 / 09-26 ×1；**09-29 为 0/20**。
 * 且 9 条里有 7 条连 `attachments` 都是空的 ⇒ **不是"内容丢失"，是"这一轮没产出"**。
 *
 * ## 为什么仍要标注
 *
 * `stopReason` 只在内存里（`messages` 表**没有**该列）⇒ 刷新之后这条消息只剩一个
 * **空白气泡、没有任何解释**，看起来像"AI 坏了"。这里在历史加载时把"被中断"补回去，
 * 复用既有 stop-reason 横幅（`MessageFlowRenderer` 的 `.stop-reason-banner`），
 * **不新增 UI、不新增文案**（`chat.stopReasonDefault` 已存在且语义正好）。
 *
 * 判据刻意收紧到"连过程都没有"（无正文 **且** flow 里没有 text/tool 节点）——
 * 只有思考节点的行仍会显示思考块，不算空白，不该被标成中断。
 */
export function isBlankAssistantTurn(m: any, flow: ChatFlowNode[] | undefined): boolean {
  if (m?.role !== 'assistant') return false
  const text = normalizeContent(m.content)
    .filter((b: any) => b.type === 'text')
    .map((b: any) => String(b.text))
    .join('')
  if (text.trim()) return false
  return !(flow || []).some((n) => n.kind === 'text' || n.kind === 'tool')
}

/** 人性化时间显示 — 兼容多种日期格式 */
export function formatRelativeTime(dateStr: string): string {
  if (!dateStr) return ''
  // 兼容 SQLite 格式 "2026-05-07 06:44:42"
  const normalized = dateStr.includes(' ') && !dateStr.includes('T')
    ? dateStr.replace(' ', 'T') + 'Z'
    : dateStr
  const date = new Date(normalized).getTime()
  if (isNaN(date)) return dateStr.slice(0, 10)
  const now = Date.now()
  const diff = now - date
  const seconds = Math.floor(diff / 1000)
  const tt = i18n().global.t
  if (seconds < 60) return tt('common.justNow')
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}${tt('common.minAgo')}`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}${tt('common.hourAgo')}`
  const days = Math.floor(hours / 24)
  if (days < 7) return `${days}${tt('common.dayAgo')}`
  if (days < 30) return `${Math.floor(days / 7)}${tt('common.weekAgo')}`
  if (days < 365) return `${Math.floor(days / 30)}${tt('common.monthAgo')}`
  return `${Math.floor(days / 365)}${tt('common.yearAgo')}`
}

/** 会话默认标题（按当前语言）：新建会话未命名时的占位标题 */
export function defaultSessionTitle(): string {
  return i18n().global.t('nav.newTask')
}

/** 判断是否仍是默认标题（新建后未发送首条消息、未自动命名） */
export function isDefaultTitle(title: string | null | undefined): boolean {
  if (!title) return true
  // 兼容：当前语言默认值 + 历史遗留的硬编码默认标题（含切换语言前的旧值）
  return title === defaultSessionTitle()
    || title === '新对话'
    || title === 'New Chat'
    || title === '新建对话'
}

export const useChatStore = defineStore('chat', () => {
  const sessions = ref<ChatSession[]>([])
  /** 当前会话：持久化到 localStorage，刷新后恢复上次查看的会话（与消息/产物保持一致） */
  const SESSION_KEY = 'supercrzy:current-session'
  const currentSessionId = ref<string | null>(localStorage.getItem(SESSION_KEY) || null)
  const messages = ref<Map<string, ChatMessage[]>>(new Map())
  /**
   * Which conversations have a turn in flight. A single boolean could not express
   * "A is running while I open a new task": starting a new chat inherited the old
   * session's flag and got queued behind a task it had nothing to do with. Tracks
   * per session so two turns can genuinely run at once.
   */
  const runningSessions = ref<Set<string>>(new Set())
  /** True when the *current* conversation has a turn in flight, not "anything is running". */
  const isLoading = computed(() => {
    const sid = currentSessionId.value
    return sid ? runningSessions.value.has(sid) : false
  })
  /** Any conversation at all is running — for banners that must warn regardless of where you are. */
  const anyRunning = computed(() => runningSessions.value.size > 0)
  const activeRunSessionId = computed(() => {
    const sid = currentSessionId.value
    return sid && runningSessions.value.has(sid) ? sid : null
  })
  const loaded = ref(false)
  /** 分支续跑信号：TimelinePanel 设置后，ChatView 监听并发起续跑 */
  const pendingResume = ref<string | null>(null)
  /** 幽灵建议信号：GhostPanel 设置后，ChatView 作为用户消息自动发送 */
  const pendingMessage = ref<string | null>(null)

  const currentSession = computed(() =>
    sessions.value.find((s) => s.id === currentSessionId.value)
  )

  const currentMessages = computed(() =>
    currentSessionId.value ? (messages.value.get(currentSessionId.value) ?? []) : []
  )

  /**
   * 会话按工作区目录分组（对齐主流实现 空间结构）：
   * - 有 workspace_dir 的会话按目录归组（组标题 = 目录名）
   * - 无目录的会话归入「临时任务」组（isPlayground）
   * 返回 [{ key, title, sessions }]，目录组按最新会话排序，临时组放最后
   */
  const workspaceVersion = ref(0)
  const groupedSessions = computed(() => {
    void workspaceVersion.value // 依赖信号，工作区变化后重算
    const groups = new Map<string, { key: string; title: string; sessions: ChatSession[] }>()
    const temp: ChatSession[] = []
    const superTasks: ChatSession[] = []  // 2026-08-29 超级协作平台：独立"超级任务"分类组
    for (const s of sessions.value) {
      if (s.archived) continue // 归档会话不显示在主列表（进归档区 archivedSessions）
      // 超级协作任务：无论有无 workspace，都收敛到"超级任务"分类，与普通对话天然区分
      if (s.collabMode) { superTasks.push(s); continue }
      if (s.workspaceDir) {
        let g = groups.get(s.workspaceDir)
        if (!g) {
          g = { key: s.workspaceDir, title: s.workspaceDir, sessions: [] }
          groups.set(s.workspaceDir, g)
        }
        g.sessions.push(s)
      } else {
        temp.push(s)
      }
    }
    const result: Array<{ key: string; title: string; sessions: ChatSession[] }> = []
    // 超级任务组置顶（最新优先）
    if (superTasks.length > 0) {
      superTasks.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
      result.push({ key: '__super__', title: '__super__', sessions: superTasks })
    }
    for (const g of groups.values()) {
      g.sessions.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
      result.push(g)
    }
    // 超级任务组固定置顶；其余普通会话按最新排序（__super__ 已 push 在最前，不参与全局 sort）
    const superIdx = result.findIndex((g) => g.key === '__super__')
    const nonSuper = result.filter((g, i) => g.key !== '__super__')
    nonSuper.sort((a, b) => new Date(b.sessions[0].updatedAt).getTime() - new Date(a.sessions[0].updatedAt).getTime())
    const finalGroups = superIdx >= 0 ? [result[superIdx], ...nonSuper] : nonSuper
    if (temp.length > 0) {
      temp.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
      finalGroups.push({ key: '__temp__', title: '', sessions: temp })
    }
    return finalGroups
  })

  /** 归档会话列表（按归档时间倒序；与 groupedSessions 互斥） */
  const archivedSessions = computed(() =>
    sessions.value.filter((s) => s.archived).sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()),
  )
  /** 工作区变化时调用：让 groupedSessions 重算 */
  function notifyWorkspaceChanged() {
    workspaceVersion.value++
  }

  // Both the layout and chat view mount together; share the initial request.
  let sessionsLoading: Promise<void> | null = null
  function loadSessions(force = false): Promise<void> {
    if (sessionsLoading) return force ? sessionsLoading.then(() => loadSessions(true)) : sessionsLoading
    const pending = loadSessionsOnce(force)
    sessionsLoading = pending
    void pending.finally(() => { if (sessionsLoading === pending) sessionsLoading = null })
    return pending
  }

  // ---- 从后端加载会话列表 ----
  async function loadSessionsOnce(force = false) {
    if (loaded.value && !force) return
    const initialSessionId = currentSessionId.value
    // 跨端同步：优先从后端 settings 恢复上次会话（App/网页共享），settings 无值才用 localStorage
    try {
      const st = await fetch('/api/settings').then((r) => r.json())
      if (currentSessionId.value === initialSessionId && typeof st.currentSessionId === 'string' && st.currentSessionId) {
        currentSessionId.value = st.currentSessionId
        localStorage.setItem(SESSION_KEY, st.currentSessionId)
      }
    } catch { /* settings 不可用时回退 localStorage */ }
    try {
      const res = await fetch('/api/sessions?archived=all')
      if (res.ok) {
        const data: any[] = await res.json()
        // 规范化字段名：后端返回 created_at → 前端用 createdAt
        sessions.value = data.map((s: any) => ({
          id: s.id,
          title: s.title || defaultSessionTitle(),
          createdAt: s.created_at || s.createdAt,
          updatedAt: s.updated_at || s.updatedAt,
          model: s.model || 'deepseek-v4-pro',
          workspaceDir: s.workspace_dir || '',
          permissionLevel: ['workspace-only', 'sandbox', 'full'].includes(s.permission_level) ? s.permission_level : 'sandbox',
          archived: s.archived === 1 || s.archived === true,
          // 超级协作平台：协作会话标记（后端 collab_mode）
          collabMode: s.collab_mode === 'semi' || s.collab_mode === 'senate' ? s.collab_mode : undefined,
        }))
        // 恢复上次会话：localStorage 里的 id 若已被删除则回退到最新会话
        const active = data.filter((s: any) => s.archived !== 1 && s.archived !== true)
        if (currentSessionId.value && !active.some((s: any) => s.id === currentSessionId.value)) {
          currentSessionId.value = active[0]?.id ?? null
        }
        // 没有当前会话，选第一个
        if (!currentSessionId.value && active.length > 0) {
          currentSessionId.value = active[0].id
        }
        loaded.value = true
        // 选中会话后必须同步加载消息：否则刷新后 messages 为空 → 显示欢迎页，
        // 而产物（watch currentSessionId → loadArtifacts）却正常加载 → 状态错位
        if (currentSessionId.value && (!messages.value.has(currentSessionId.value) || messages.value.get(currentSessionId.value)!.length === 0)) {
          await loadMessages(currentSessionId.value)
        }
      }
    } catch (err) {
      console.error('Failed to load sessions:', err)
    }
  }

  const messageLoadVersions = new Map<string, number>()
  const messageLoadState = ref(new Map<string, 'loading' | 'error'>())
  const unsavedMessages = ref(new Map<string, string[]>())
  const messageSaves = new Map<string, Promise<void>>()
  // ---- 加载指定会话的消息 ----
  async function loadMessages(sessionId: string) {
    const version = (messageLoadVersions.get(sessionId) || 0) + 1
    messageLoadVersions.set(sessionId, version)
    const initialList = messages.value.get(sessionId)
    const initialLength = initialList?.length
    messageLoadState.value.set(sessionId, 'loading')
    try {
      const res = await fetch(`/api/sessions/${sessionId}`)
      if (!res.ok) throw new Error(`history_load_failed:${res.status}`)
      {
        const data = await res.json()
        if (!Array.isArray(data.messages)) throw new Error('history_load_invalid')
        {
          // 兼容旧数据：将字符串 content 转为 ContentBlock[]；attachments.flow 还原执行过程（历史折叠条可展开）
          const normalized = data.messages.map((m: any) => {
            let flow = parseFlowFromAttachments(m.attachments)
            // 兜底：flow 正文与 content 对账（content 是完整真相）。
            // 2026-09-24 收敛：唯一实现 = utils/flow-reconcile.ts（判据是「末段是不是 content 前缀」，
            // **不是长度**）。旧实现两处按长度切片：先算「全部 text 段拼接长度」当偏移再 slice，
            // 把过程旁白长度也算进偏移 → 答案中间被挖洞（真实库 80 条中 59 条命中，其中 51 条长度还相等）。
            if (flow && flow.length > 0) {
              // 注意：content 可能含 ```svg 代码块（draw_diagram 前模型兜底输出），flow text 不含——
              // 必须先剥离 SVG 代码块再比较，否则会把 SVG 中段当成"缺失内容"补进正文（乱码）
              const rawText = normalizeContent(m.content)
                .filter((b: any) => b.type === 'text')
                .map((b: any) => String(b.text))
                .join('\n')
              const contentText = rawText
                .replace(SVG_CODE_BLOCK_RE, block => extractSvgs(block).length ? '' : block)
                .replace(SVG_BARE_RE, '')
              const reconciled = reconcileAnswerText(flow, contentText, () => `restored-${Date.now().toString(36)}-${restoreSeq++}`)
              flow = reconciled.flow
            }
            // P0-7 耗时订正（主流实现 correctAssistantCreateTimeFromTools 同款）：
            // 历史消息 elapsed_ms 缺失时，用 flow 内工具节点的最大 createTime 与 startedAt 之差兜底
            let elapsedMs = m.elapsed_ms
            if (!elapsedMs && Array.isArray(flow)) {
              let maxCreate = 0
              let minStart = Number.MAX_SAFE_INTEGER
              for (const n of flow) {
                if (n.kind !== 'tool') continue
                if (n.tool.createTime && n.tool.createTime > maxCreate) maxCreate = n.tool.createTime
                if (n.tool.startedAt && n.tool.startedAt < minStart) minStart = n.tool.startedAt
              }
              if (maxCreate > 0 && minStart !== Number.MAX_SAFE_INTEGER) elapsedMs = maxCreate - minStart
              else if (maxCreate > 0) elapsedMs = maxCreate - m.created_at
            }
            // A3（2026-10-22）：还原"被用户停止"这一事实。
            // 停止时前端会把在跑的工具节点置 cancelled，随 attachments.flow 落库；交付摘要也会
            // 带 cancelled 终态。刷新后若只按 elapsedMs 渲染，中断的那轮会被说成「已完成」。
            const deliverySummary = parseDeliveryFromAttachments(m.attachments)
            const storedStopReason = parseStopReasonFromAttachments(m.attachments)
            const isAborted = (Array.isArray(flow)
              && flow.some((n: any) => n.kind === 'tool' && n.tool?.status === 'cancelled'))
              || deliverySummary?.status === 'cancelled'
              || parseAbortedFromAttachments(m.attachments)
            return {
              ...m,
              createdAt: m.created_at || m.createdAt,
              elapsedMs,
              isAborted,
              tokenCount: m.token_count,
              tokenEstimated: m.token_estimated === 1,
              model: m.model || undefined,
              content: normalizeContent(m.content),
              flow,
              responseItems: parseResponseTextItems(m.attachments),
              inlineUserTextIds: parseInlineUserTextIds(m.attachments),
              // 2026-08-26：从 attachments 还原 deliverySummary，AI 回复底部"本会话产物"刷新后不丢
              deliverySummary,
              // 2026-09-29：空回复（被中断/失败且无任何产出）刷新后只剩空白气泡 ⇒ 补回"中断"横幅
              ...(storedStopReason ? { stopReason: storedStopReason } : isBlankAssistantTurn(m, flow)
                ? { stopReason: { reason: 'interrupted' as const, message: '', checkpointId: '' } }
                : {}),
            }
          })
          const currentList = messages.value.get(sessionId)
          if (messageLoadVersions.get(sessionId) === version && currentList === initialList && currentList?.length === initialLength) {
            messages.value.set(sessionId, normalized)
          } else if (messageLoadVersions.get(sessionId) === version && !initialLength && currentList?.length) {
            // History began loading into an empty session, then local messages
            // arrived. Preserve both, preferring the live copy on ID overlap.
            const localIds = new Set(currentList.map(m => m.id))
            messages.value.set(sessionId, [...normalized.filter((m: ChatMessage) => !localIds.has(m.id)), ...currentList])
          }
        }
      }
      if (messageLoadVersions.get(sessionId) === version) messageLoadState.value.delete(sessionId)
    } catch (err) {
      if (messageLoadVersions.get(sessionId) === version) messageLoadState.value.set(sessionId, 'error')
      console.error('Failed to load messages:', err)
    }
  }

  /**
   * 创建新会话（持久化到后端）
   * @param collabMode 2026-08-29 超级协作平台：传 'semi'/'senate' 则创建协作任务会话（侧边栏显示"超级"标）
   */
  let uncertainCreation: { key: string; session: ChatSession } | null = null
  async function createSession(title?: string, workspaceDir?: string, collabMode?: 'semi' | 'senate'): Promise<ChatSession> {
    const selectedBefore = currentSessionId.value
    const account = useAccountStore()
    const owner = account.accountId
    const key = JSON.stringify([owner, selectedBefore, title || '', workspaceDir || '', collabMode || ''])
    const session: ChatSession = uncertainCreation?.key === key ? uncertainCreation.session : {
      id: crypto.randomUUID(),
      title: title || defaultSessionTitle(),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      model: 'deepseek-v4-pro',
      workspaceDir: workspaceDir || '',
      collabMode,
    }
    // 持久化到后端
    try {
      const response = await fetch('/api/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: session.title, model: session.model, id: session.id, workspace_dir: session.workspaceDir, collab_mode: collabMode || null }),
      })
      if (!response.ok) throw new Error(`session_create_failed:${response.status}`)
    } catch (error) {
      if (account.accountId !== owner) throw new Error('account_changed')
      // The server may have committed the row before the response was lost.
      // Verify this specific generated ID before reporting a failure.
      let found = false
      try {
        const check = await fetch(`/api/sessions/${encodeURIComponent(session.id)}`)
        if (check.ok) {
          const stored = await check.json()
          found = stored?.id === session.id
        }
      } catch { /* still unknown; do not pretend creation succeeded */ }
      if (!found) {
        uncertainCreation = { key, session }
        throw error
      }
    }
    if (account.accountId !== owner) throw new Error('account_changed')
    if (uncertainCreation?.key === key) uncertainCreation = null
    sessions.value.unshift(session)
    messages.value.set(session.id, [])
    if (currentSessionId.value === selectedBefore) {
      currentSessionId.value = session.id
      localStorage.setItem(SESSION_KEY, session.id)
      void persistCurrentSession()
    }
    return session
  }

  /**
   * 回到欢迎页草稿态：不创建会话（列表不新增），
   * 用户发送第一条消息时 doSend 里才真正 createSession（避免一堆空"新对话"）
   */
  function resetToWelcome() {
    currentSessionId.value = null
    localStorage.removeItem(SESSION_KEY)
    // 顶部上下文环归零：新会话没有任何已用上下文，留着上个会话的数字等于撒谎
    useAppStore().resetCtxUsage()
    persistCurrentSession()
  }

  /** 把当前会话同步到后端 settings（跨端共享：App 与网页打开同一个会话，刷新/重启恢复一致） */
  let sessionSaveQueue: Promise<void> = Promise.resolve()
  function persistCurrentSession() {
    const selected = currentSessionId.value || ''
    sessionSaveQueue = sessionSaveQueue.then(async () => {
      try {
        await fetch('/api/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ currentSessionId: selected }),
        })
      } catch { /* 同步失败不影响主流程 */ }
    })
    return sessionSaveQueue
  }

  // ---- 选择会话并加载消息 ----
  async function selectSession(id: string) {
    // 切会话先清上下文用量：`ctxUsed` 是全局值，不清会把上个会话的"已用"带过来
    if (currentSessionId.value !== id) useAppStore().resetCtxUsage()
    currentSessionId.value = id
    localStorage.setItem(SESSION_KEY, id)
    persistCurrentSession()
    // 如果消息未加载，从后端加载
    if (!messages.value.has(id) || messages.value.get(id)!.length === 0) {
      await loadMessages(id)
    }
  }

  /** 设置会话的工作目录（AI 在该文件夹里工作），持久化到后端 */
  async function setSessionWorkspace(id: string, workspaceDir: string) {
    const session = sessions.value.find((s) => s.id === id)
    if (session) session.workspaceDir = workspaceDir
    try {
      await fetch(`/api/sessions/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspace_dir: workspaceDir }),
      })
    } catch {}
  }

  /** 设置会话的默认权限档位（workspace-only / sandbox / full），持久化到后端 */
  async function setSessionPermission(id: string, level: 'workspace-only' | 'sandbox' | 'full') {
    const session = sessions.value.find((s) => s.id === id)
    if (session) session.permissionLevel = level
    try {
      await fetch(`/api/sessions/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ permission_level: level }),
      })
    } catch {}
  }

  /** 重命名会话（本地即时生效 + 后端持久化） */
  async function setSessionTitle(id: string, title: string) {
    const session = sessions.value.find((s) => s.id === id)
    if (session) session.title = title
    try {
      await fetch(`/api/sessions/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title }),
      })
    } catch {}
  }

  // ---- 删除单条消息（消息操作栏"删除"） ----
  function removeMessage(sessionId: string, msgId: string) {
    const list = messages.value.get(sessionId)
    if (list) {
      messages.value.set(sessionId, list.filter((m) => m.id !== msgId))
    }
    const remaining = (unsavedMessages.value.get(sessionId) || []).filter(id => id !== msgId)
    if (remaining.length) unsavedMessages.value.set(sessionId, remaining)
    else unsavedMessages.value.delete(sessionId)
  }

  // ---- 删除会话 ----
  /** 重命名会话（PATCH /api/sessions/:id，更新本地列表） */
  async function renameSession(id: string, title: string) {
    const t = String(title || '').trim()
    if (!t) return
    const idx = sessions.value.findIndex((s) => s.id === id)
    if (idx !== -1) sessions.value[idx] = { ...sessions.value[idx], title: t }
    try {
      await fetch(`/api/sessions/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: t }),
      })
    } catch (err) { console.error('Failed to rename session:', err) }
  }

  /** 归档/恢复会话（PATCH archived；归档时若为当前会话则切走） */
  async function archiveSession(id: string, archived: boolean) {
    const res = await fetch(`/api/sessions/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ archived }),
    })
    if (!res.ok) throw new Error(`archive_failed:${res.status}`)
    const idx = sessions.value.findIndex((s) => s.id === id)
    if (idx !== -1) sessions.value[idx] = { ...sessions.value[idx], archived }
    if (archived && currentSessionId.value === id) {
      const next = sessions.value.find((s) => !s.archived && s.id !== id)
      if (next) await selectSession(next.id)
      else {
        currentSessionId.value = null
        localStorage.removeItem(SESSION_KEY)
        useAppStore().resetCtxUsage()
        void persistCurrentSession()
      }
    }
  }

  async function deleteSession(id: string) {
    // Only change the visible state after the server confirms deletion. Network
    // failures leave the local session and its selection available for retry.
    const res = await fetch(`/api/sessions/${id}`, { method: 'DELETE' })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const idx = sessions.value.findIndex((s) => s.id === id)
    if (idx !== -1) sessions.value.splice(idx, 1)
    messages.value.delete(id)
    if (currentSessionId.value === id) {
      const next = sessions.value.find((session) => !session.archived)
      if (next) await selectSession(next.id)
      else {
        currentSessionId.value = null
        localStorage.removeItem(SESSION_KEY)
        useAppStore().resetCtxUsage()
        void persistCurrentSession()
      }
    }
  }

  // ---- 添加消息（持久化到后端） ----
  async function addMessage(sessionId: string, message: ChatMessage) {
    const list = messages.value.get(sessionId) ?? []
    list.push(message)
    messages.value.set(sessionId, list)

    // 首次用户消息 → 自动命名会话
    if (message.role === 'user') {
      const userMsgs = list.filter((m) => m.role === 'user')
      if (userMsgs.length === 1) {
        const firstBlock = Array.isArray(message.content) ? message.content[0] : undefined
        const text = firstBlock && firstBlock.type === 'text' ? firstBlock.text : ''
        const title = text.slice(0, 40) || defaultSessionTitle()
        const session = sessions.value.find((s) => s.id === sessionId)
        if (session && isDefaultTitle(session.title)) {
          session.title = title
          // 持久化标题
          try {
            await fetch(`/api/sessions/${sessionId}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ title }),
            })
          } catch {}
        }
      }
    }

    // 持久化到后端（draw_diagram 的 SVG 合并进 content；flow 过程随 attachments 落库，刷新后可展开回看）
    await persistMessage(sessionId, message)
  }

  /**
   * 序列化 attachments：原附件 + 执行过程 flow（思考/工具/文本节点）。
   * 历史会话刷新后靠它还原"当时怎么做的"（折叠条可展开看过程）。
   * tool 的 result 截断到 3000 字符、reasoning 截断到 2000，防 DB 膨胀。
   */
  function serializeWithFlow(message: ChatMessage): any {
    let base: any = message.attachments || undefined
    if (typeof base === 'string') { try { base = JSON.parse(base) } catch { base = undefined } }
    if (base && !Array.isArray(base) && typeof base === 'object') {
      base = Array.isArray(base.attachments) ? base.attachments : Object.keys(base).filter(k => /^\d+$/.test(k)).map(k => base[k])
      if (!base.length) base = undefined
    }
    const flow = (message as any).flow || []
    const trimmed = flow.map((n: any) => {
      if (n.kind === 'tool') {
        return {
          ...n,
          tool: {
            ...n.tool,
            result: typeof n.tool?.result === 'string' ? n.tool.result.slice(0, 3000) : n.tool?.result,
            streamOutput: undefined,
          },
        }
      }
      if (n.kind === 'thinking') {
        return { ...n, reasoning: typeof n.reasoning === 'string' ? n.reasoning.slice(0, 2000) : n.reasoning }
      }
      return n
    })
    // attachments 保持原数组形态（防止 {...数组} 展开成对象导致前端 .filter() 报错），flow 并排存储
    // deliverySummary 一并序列化（2026-08-26 修复：否则 AI 回复底部的"本会话产物"刷新后丢失，
    // 而横栏产物列表（artifacts 表）还在 → 状态错位。老板反馈"产物刷新就没了"）
    // P1-05：交付页从"仅产物"扩展为"状态+结论+产物+改动" → 只要三者任一存在就必须持久化，
    // 否则只改代码/被中断的任务刷新后交付页整体丢失（沿用 2026-08-26 的产物持久化教训）。
    const ds = (message as any).deliverySummary
    const hasDelivery = !!ds && (
      (Array.isArray(ds.artifacts) && ds.artifacts.length > 0)
      || (Array.isArray(ds.changedFiles) && ds.changedFiles.length > 0)
      || !!ds.summary
    )
    if (!flow.length && !message.stopReason && !hasDelivery && !message.isAborted && !message.responseItems?.length && !message.inlineUserTextIds?.length) return base
    const extra = { ...(message.inlineUserTextIds?.length ? { inlineUserTextIds: message.inlineUserTextIds } : {}), ...(hasDelivery ? { deliverySummary: ds } : {}), ...(message.stopReason ? { stopReason: message.stopReason } : {}), ...(message.isAborted ? { isAborted: true } : {}), ...(message.responseItems?.length ? { responseItems: message.responseItems } : {}) }
    if (base) return { attachments: base, flow: trimmed, ...extra }
    return { flow: trimmed, ...extra }
  }

  function parseInlineUserTextIds(attachments: any): string[] | undefined {
    try {
      const parsed = typeof attachments === 'string' ? JSON.parse(attachments) : attachments
      if (!Array.isArray(parsed?.inlineUserTextIds)) return undefined
      return [...new Set(parsed.inlineUserTextIds.filter((id: unknown): id is string => typeof id === 'string' && id.length > 0 && id.length <= 200))].slice(0, 5) as string[]
    } catch { return undefined }
  }

  function parseAbortedFromAttachments(attachments: any): boolean {
    try {
      const parsed = typeof attachments === 'string' ? JSON.parse(attachments) : attachments
      return parsed?.isAborted === true
    } catch { return false }
  }

  function parseStopReasonFromAttachments(attachments: any): ChatMessage['stopReason'] | undefined {
    try {
      const parsed = typeof attachments === 'string' ? JSON.parse(attachments) : attachments
      const reason = parsed?.stopReason
      if (reason && typeof reason.reason === 'string' && typeof reason.message === 'string') {
        return { reason: reason.reason, message: reason.message, ...(typeof reason.checkpointId === 'string' ? { checkpointId: reason.checkpointId } : {}) }
      }
    } catch { /* legacy attachments */ }
    return undefined
  }

  /** 从后端返回的 attachments（JSON 字符串）还原 flow 执行过程 */
  function parseFlowFromAttachments(attachments: any): ChatFlowNode[] | undefined {
    try {
      const parsed = typeof attachments === 'string' ? JSON.parse(attachments) : attachments
      if (parsed && Array.isArray(parsed.flow) && parsed.flow.length > 0) {
        return parsed.flow as ChatFlowNode[]
      }
    } catch { /* 旧数据无 flow */ }
    return undefined
  }

  /** 从后端返回的 attachments 还原 deliverySummary（2026-08-26 修复：产物卡片刷新需持久化还原） */
  function parseDeliveryFromAttachments(attachments: any): any | undefined {
    try {
      const parsed = typeof attachments === 'string' ? JSON.parse(attachments) : attachments
      const ds = parsed && parsed.deliverySummary
      if (ds && (
        (Array.isArray(ds.artifacts) && ds.artifacts.length > 0)
        || (Array.isArray(ds.changedFiles) && ds.changedFiles.length > 0)
        || !!ds.summary
      )) {
        return ds
      }
    } catch { /* 旧数据无 deliverySummary */ }
    return undefined
  }

  /**
   * 序列化消息 content 时把 draw_diagram 生成的 SVG（diagrams）合并进去，
   * 这样 SVG 图随消息落库，刷新/历史会话都能从 content 重新提取恢复（autoExtractDiagrams）。
   */
  function serializeWithDiagrams(message: ChatMessage): string {
    const msgForSave = { ...message }
    const svgBlocks = ((msgForSave as any).diagrams || [])
      .map((d: { svg: string }) => { const fence = '```'; return fence + 'svg\n' + d.svg + '\n' + fence })
      .join('\n\n')
    if (svgBlocks && msgForSave.role === 'assistant') {
      if (typeof msgForSave.content === 'string') {
        msgForSave.content = msgForSave.content + (msgForSave.content ? '\n\n' : '') + svgBlocks
      } else if (Array.isArray(msgForSave.content)) {
        msgForSave.content = [...msgForSave.content, { type: 'text' as const, text: svgBlocks }]
      }
    }
    // 纯字符串 content 直接落库（不再 JSON.stringify——否则 "你好" 会带引号存库，刷新后渲染出多余引号）；
    // ContentBlock[] 才序列化
    return typeof msgForSave.content === 'string' ? msgForSave.content : JSON.stringify(msgForSave.content)
  }

  // ---- 更新最后一条消息内容（用于流式更新时本地暂存，不每次请求） ----
  function updateLastMessage(sessionId: string, content: string) {
    const list = messages.value.get(sessionId)
    if (list && list.length > 0) {
      const last = list[list.length - 1]
      last.content = normalizeContent(content)
    }
  }

  // ---- 持久化最后一条消息的最终内容（流式完成后调用） ----
  function enqueueMessageOperation<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    const previous = messageSaves.get(sessionId) || Promise.resolve()
    const result = previous.then(operation)
    const barrier = result.then(() => undefined, () => undefined)
    messageSaves.set(sessionId, barrier)
    void barrier.then(() => { if (messageSaves.get(sessionId) === barrier) messageSaves.delete(sessionId) })
    return result
  }

  function persistMessage(sessionId: string, message: ChatMessage): Promise<void> {
    return enqueueMessageOperation(sessionId, async () => {
      try {
        const list = messages.value.get(sessionId) || []
        const position = list.findIndex(m => m.id === message.id)
        if (position < 0) return
        const blocked = position >= 0 && (unsavedMessages.value.get(sessionId) || []).some(id => {
          const earlier = list.findIndex(m => m.id === id)
          return earlier >= 0 && earlier < position
        })
        if (blocked) throw new Error('earlier_message_not_saved')
        const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/messages`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: message.id, role: message.role, content: serializeWithDiagrams(message), token_count: message.tokenCount, token_estimated: message.tokenEstimated === true, model: message.model, cost: message.cost, elapsed_ms: message.elapsedMs, attachments: serializeWithFlow(message) }),
        })
        if (!res.ok) throw new Error(`message_save_failed:${res.status}`)
        const saved = typeof res.json === 'function' ? await res.json().catch(() => null) : null
        const current = messages.value.get(sessionId)?.find(item => item.id === message.id)
        if (current && typeof saved?.branchRevision === 'string') current.branchRevision = saved.branchRevision
        const remaining = (unsavedMessages.value.get(sessionId) || []).filter(id => id !== message.id)
        if (remaining.length) unsavedMessages.value.set(sessionId, remaining)
        else unsavedMessages.value.delete(sessionId)
      } catch (err) {
        const ids = unsavedMessages.value.get(sessionId) || []
        if (!ids.includes(message.id)) unsavedMessages.value.set(sessionId, [...ids, message.id])
        console.error('Failed to persist message:', err)
      }
    })
  }

  async function deleteStoredMessage(sessionId: string, messageId: string, allowMissing = false): Promise<void> {
    await enqueueMessageOperation(sessionId, async () => {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}`, { method: 'DELETE' })
      if (!res.ok && !(allowMissing && res.status === 404)) throw new Error(`HTTP ${res.status}`)
      removeMessage(sessionId, messageId)
    })
  }

  async function truncateStoredMessages(sessionId: string, fromMessageId: string): Promise<void> {
    await enqueueMessageOperation(sessionId, async () => {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/messages?after=${encodeURIComponent(fromMessageId)}`, { method: 'DELETE' })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const list = messages.value.get(sessionId) || []
      const index = list.findIndex(m => m.id === fromMessageId)
      if (index >= 0) for (const message of list.slice(index)) removeMessage(sessionId, message.id)
    })
  }

  async function replaceStoredBranch(sessionId: string, fromId: string, expectedTailId: string, message: ChatMessage): Promise<void> {
    await enqueueMessageOperation(sessionId, async () => {
      const list = messages.value.get(sessionId) || []
      const index = list.findIndex(item => item.id === fromId)
      if (index < 0 || list.at(-1)?.id !== expectedTailId || (unsavedMessages.value.get(sessionId) || []).length) throw new Error('branch_changed')
      const expectedRevisions = list.slice(index).map(item => item.branchRevision)
      if (expectedRevisions.some(revision => !revision)) throw new Error('branch_revision_missing')
      const content = serializeWithDiagrams(message)
      let response: Response
      try {
        response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/messages/replace-branch`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fromId, expectedTailId, expectedIds: list.slice(index).map(item => item.id), expectedRevisions, message: { id: message.id, content, attachments: serializeWithFlow(message) } }),
        })
        if (!response.ok) throw new Error(`branch_replace_failed:${response.status}`)
      } catch (error) {
        // A lost response can follow a successful commit. Probe by the unique new ID;
        // never retry the mutation or assume that an absent row means it cannot commit later.
        if (!(error instanceof Error) || !/^branch_replace_failed:4\d\d$/.test(error.message)) {
          try {
            const check = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}`, { cache: 'no-store' })
            const data = check.ok ? await check.json() : null
            if (Array.isArray(data?.messages) && data.messages.some((row: any) => row.id === message.id && row.role === 'user' && row.content === content && typeof row.branchRevision === 'string')) {
              await loadMessages(sessionId)
              if (messages.value.get(sessionId)?.at(-1)?.id === message.id) return
            }
          } catch { /* The outcome is still unknown; leave the local branch untouched. */ }
        }
        throw error
      }
      const result = await response.json().catch(() => null)
      if (typeof result?.branchRevision === 'string') message.branchRevision = result.branchRevision
      if (messages.value.get(sessionId) === list && list.at(-1)?.id === expectedTailId) messages.value.set(sessionId, [...list.slice(0, index), message])
      else await loadMessages(sessionId)
    })
  }

  async function retryUnsavedMessages(sessionId: string) {
    const ids = [...(unsavedMessages.value.get(sessionId) || [])]
    for (const id of ids) {
      const message = messages.value.get(sessionId)?.find(m => m.id === id)
      if (message) await persistMessage(sessionId, message)
    }
  }

  async function persistLastMessage(sessionId: string) {
    const list = messages.value.get(sessionId)
    if (!list || list.length === 0) return
    const last = list[list.length - 1]
    await persistMessage(sessionId, last)
  }

  async function persistMessageById(sessionId: string, messageId: string) {
    const message = messages.value.get(sessionId)?.find(m => m.id === messageId)
    if (message) await persistMessage(sessionId, message)
  }

  /** Mark a conversation as running. Without a session id this is a no-op: a draft
   *  new chat has nothing in flight, which is exactly why it must not inherit another. */
  function setLoading(v: boolean, sessionId: string | null = currentSessionId.value) {
    if (!sessionId) return
    const next = new Set(runningSessions.value)
    if (v) next.add(sessionId)
    else next.delete(sessionId)
    runningSessions.value = next
  }

  return {
    sessions,
    currentSessionId,
    messages,
    messageLoadState,
    unsavedMessages,
    retryUnsavedMessages,
    isLoading,
    anyRunning,
    runningSessions,
    activeRunSessionId,
    loaded,
    pendingResume,
    pendingMessage,
    currentSession,
    currentMessages,
    groupedSessions,
    archivedSessions,
    notifyWorkspaceChanged,
    loadSessions,
    loadMessages,
    createSession,
    resetToWelcome,
    selectSession,
    setSessionWorkspace,
    setSessionPermission,
    setSessionTitle,
    deleteSession,
    archiveSession,
    renameSession,
    removeMessage,
    addMessage,
    updateLastMessage,
    persistLastMessage,
    persistMessageById,
    deleteStoredMessage,
    truncateStoredMessages,
    replaceStoredBranch,
    setLoading,
  }
})
