/**
 * Agent Loop 核心逻辑
 * 实现智能体的自主决策循环：思考 → 行动 → 观察 → 思考 ...
 *
 * P0 改造：
 * - 动态 maxTurns：根据任务复杂度 10~60 轮弹性伸缩
 * - 中间检查点：每 N 轮落盘状态，超限可从检查点续跑
 * - Planner 模式：复杂任务先规划再执行
 */
import { createHash, randomUUID } from 'crypto'
import os from 'os'
import { join } from 'path'
import { writeFile, mkdir, appendFile } from 'fs/promises'
import { existsSync, readdirSync } from 'fs'
import type { Context } from 'koa'
import { config } from '../config'
import { rankMemories, memoryRankedSearch, selectMemoryCandidates, applyCategoryQuota } from './memory-search'
import { requestChat, chatCompletion, normalizeBaseUrl, buildApiError, modelTemperature } from './model-client'
import { getDB } from '../services/database'
import { parseAttachmentVersions } from './attachment-versions'
import { describeAttachmentRead } from './attachment-read-display'
import { toolDefinitions, executeToolCalls, type ToolCall, type ToolResultWithMeta, type ToolExecCtx, DEFERRED_TOOLS, classifySensitiveTool, setApprovalWorkspaceRoot, SENSITIVE_TOOLS } from './tools'
import { createCapabilityManifest, addCapability, countBySourceKind, type CapabilityManifest } from './capability-manifest'
import { resolveToolSearchHits } from '../tools/tool-search'
import { pushMemorySync, pushReflection } from './memory-worker'
import { upsertMemory } from './memory-service'
import { safeWriteSse } from './sse-health'
import { isRemoteRunStopRequested } from './remote-run-control'
import { waitForToolBatch } from './tool-batch-wait'
import { isGoalNetworkEvidence } from './goal-network-evidence'
import { delayUntilAbort } from './abortable-delay'
import {
  createTask as createTaskState,
  setTaskStatus,
  setTaskStep,
  setTaskCheckpoint,
  isCancelRequested,
  isPauseRequested,
  pauseTask,
  clearTaskPause,
  getTaskBySession,
  mapAgentOutcome,
  statusLabel,
  recordTaskOutcome,
  type TaskRecord,
} from './task-state'
import { resolveApprovalMode, decideToolApproval, resolveConfirmationWait, CONFIRMATION_TIMEOUT_MS } from './permission'
import { resolveContextWindow, DEFAULT_CONTEXT_WINDOW } from './model-context-window'
import { estimateCostCny, type UsageLike } from './model-pricing'
import { resolveApprovalRisk } from './approval-risk'
import { planToolApprovals } from './tool-approval-plan'
import { isFfmpegAvailable, refreshFfmpegAvailability, ffmpegInstallHint } from './ffmpeg'

// ---- 敏感工具确认机制（先确认后执行）----
const pendingConfirmations = new Map<string, (decision: 'allow' | 'deny') => void>()
// Red-team fix (Gemini audit #4): remember what each pending toolCallId ACTUALLY
// belongs to, so /tool-confirm can never trust client-supplied sessionId/toolName.
const pendingMeta = new Map<string, { sessionId: string; toolName?: string }>()
export function getPendingConfirmationMeta(id: string): { sessionId: string; toolName?: string } | undefined {
  return pendingMeta.get(id)
}

// 工具流式输出累计字节（按 toolCallId 计数，防单工具输出刷爆死循环）
const toolStreamBytes = new Map<string, number>()

// 会话级授权：用户点过"本会话全部允许"后，该会话内所有敏感工具自动放行（除 file_delete 永远确认）。
// 2026-08-26 修复：① 语义由"单个工具"改为"整会话所有敏感工具"（不再按 toolName 记，否则后续不同工具仍要询问）；
// ② 从"进程内存 Set"改为**持久化到 settings 表**（key=sessionAllowedIds，JSON 数组），服务重启后仍保持。
const sessionApprovedTools = new Set<string>()
let sessionApprovalsLoaded = false

function loadSessionApprovals() {
  if (sessionApprovalsLoaded) return
  sessionApprovalsLoaded = true
  try {
    const row = getDB().prepare('SELECT value FROM settings WHERE key = ?').get('sessionAllowedIds') as any
    if (row?.value) {
      const ids: unknown = JSON.parse(row.value)
      if (Array.isArray(ids)) ids.filter(Boolean).forEach(id => sessionApprovedTools.add(String(id)))
    }
  } catch { /* settings 无该键或损坏则忽略 */ }
}

function persistSessionApprovals() {
  try {
    getDB()
      .prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('sessionAllowedIds', ?, datetime('now'))")
      .run(JSON.stringify(Array.from(sessionApprovedTools)))
  } catch { /* 持久化失败不阻塞授权 */ }
}

/** 本会话全部允许：记录整会话（**故意忽略 toolName** —— 按钮语义是"这个会话别再问我了"），
 *  之后该会话任何敏感工具自动放行；`block` 类（删除/高危命令/装代码/操作本机/系统路径写入）除外，
 *  它们在 permission.ts 的 decideToolApproval 里被挡在白名单**之前**，任何档位都拦。持久化跨重启。 */
export function approveSessionTools(sessionId: string, toolName?: string) {
  if (!sessionId) return
  loadSessionApprovals()
  sessionApprovedTools.add(sessionId)
  persistSessionApprovals()
}

export function revokeSessionApproval(sessionId: string) {
  loadSessionApprovals()
  if (sessionApprovedTools.delete(sessionId)) persistSessionApprovals()
}

// ---- "拦一次后记住"（老板 2026-09-24 17:57 裁决）----
// block 类（删除/高危命令/装代码/操作本机/系统路径写入）第一次弹窗，用户点「允许」后
// 本会话记住、后续不再拦；点「拒绝」不记。与 sessionAllowedIds 分开存：
// 后者语义是「本会话全部允许」按钮，前者是"用户对高危操作做过一次明确放行"。
const sessionApprovedBlockTools = new Set<string>()
let sessionBlockApprovalsLoaded = false

function loadSessionBlockApprovals() {
  if (sessionBlockApprovalsLoaded) return
  sessionBlockApprovalsLoaded = true
  try {
    const row = getDB().prepare('SELECT value FROM settings WHERE key = ?').get('sessionAllowedBlockIds') as any
    if (row?.value) {
      const ids: unknown = JSON.parse(row.value)
      if (Array.isArray(ids)) ids.filter(Boolean).forEach(id => sessionApprovedBlockTools.add(String(id)))
    }
  } catch { /* settings 无该键或损坏则忽略 */ }
}

function persistSessionBlockApprovals() {
  try {
    getDB()
      .prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('sessionAllowedBlockIds', ?, datetime('now'))")
      .run(JSON.stringify(Array.from(sessionApprovedBlockTools)))
  } catch { /* 持久化失败不阻塞授权 */ }
}

/** block 类工具被用户显式允许 → 本会话记住（"拦一次后记住"）。跨重启持久化。 */
export function approveSessionBlockTools(sessionId: string) {
  if (!sessionId) return
  loadSessionBlockApprovals()
  if (!sessionApprovedBlockTools.has(sessionId)) {
    sessionApprovedBlockTools.add(sessionId)
    persistSessionBlockApprovals()
  }
}

export function resolveToolConfirmation(id: string, decision: 'allow' | 'deny') {
  pendingConfirmations.get(id)?.(decision)
  pendingConfirmations.delete(id)
  pendingMeta.delete(id)
}

function waitForToolConfirmation(
  id: string,
  timeoutMs = CONFIRMATION_TIMEOUT_MS,
  opts: { irreversible?: boolean; signal?: AbortSignal; meta?: { sessionId: string; toolName?: string } } = {},
): Promise<'allow' | 'deny' | 'timeout' | 'cancelled'> {
  if (opts.meta) pendingMeta.set(id, opts.meta)
  // 自动允许等待（设置 toolAutoApproveSeconds：>0 秒后无人确认自动放行；0=关闭，保持超时拒绝兜底）
  //
  // 🔴 2026-10-22 老板裁决：**不可逆操作（block / 删除）永不自动放行**。
  //   改前：`autoSec > 0` 即对任何待确认操作到点放行 —— 老板库该值为 5，
  //   于是 `rm -rf` / `file_delete` 弹窗 5 秒没人点就静默执行，与 10-18「删除永远必问」冲突。
  //   现在由 `resolveConfirmationWait` 统一裁决：irreversible ⇒ 忽略该设置、走满超时。
  let autoSec = 0
  try { autoSec = Number(readSetting('toolAutoApproveSeconds') || 0) } catch { autoSec = 0 }
  const wait = resolveConfirmationWait(autoSec, { irreversible: opts.irreversible, timeoutMs })
  const autoAllow = wait.autoAllow
  const effective = wait.effectiveMs
  return new Promise((resolve) => {
    let settled = false
    const finish = (decision: 'allow' | 'deny' | 'timeout' | 'cancelled') => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onAbort)
      if (pendingConfirmations.get(id) === onDecision) { pendingConfirmations.delete(id); pendingMeta.delete(id) }
      resolve(decision)
    }
    const onDecision = (decision: 'allow' | 'deny') => finish(decision)
    const onAbort = () => finish('cancelled')
    const timer = setTimeout(() => {
      // 🔴 2026-10-14（#13）：超时必须与"用户点了拒绝"区分开。
      // 旧实现两者都返回 'deny' ⇒ 下游一律告诉模型"用户拒绝执行此操作"，
      // 而真实情况可能是**根本没人能点按钮**（客户端名单失配），
      // 模型据此换方案或放弃，用户只看到 BOT 卡了 2 分钟。这属于「对模型说假话」。
      finish(autoAllow ? 'allow' : 'timeout')
    }, effective)
    pendingConfirmations.set(id, onDecision)
    opts.signal?.addEventListener('abort', onAbort, { once: true })
    if (opts.signal?.aborted) onAbort()
  })
}

/**
 * 未获授权的真实原因（#13 / I11）。
 * 三者语义不同，不能都说成"用户拒绝"：
 *   - 'timeout' 弹了但 120s 内无人确认（用户可能没看到 / 界面没渲染出按钮）
 *   - 'deny'    被授权档位或安全策略**直接**拒绝（压根没弹窗）
 * 只有用户在弹窗上显式点了拒绝，才谈得上"用户拒绝"。
 */
function approvalDenialText(kind: 'deny' | 'timeout' | 'cancelled', toolName: string): string {
  if (kind === 'cancelled') return `已请求停止：${toolName} 未执行。`
  return kind === 'timeout'
    ? `等待授权超时：${toolName} 需要授权，但 120 秒内没有人确认，已按拒绝处理。`
    : `该操作未获授权：${toolName} 属于敏感操作，被当前授权档位或安全策略直接拒绝。`
}

// ---- AskQuestion：Agent 结构化提问（结构化提问）----
const pendingQuestions = new Map<string, (answer: string) => void>()
export function hasPendingQuestion(id: string): boolean { return pendingQuestions.has(id) }

/** 前端回复提问（chat.ts 路由调用） */
export function resolveQuestion(id: string, answer: string) {
  const handler = pendingQuestions.get(id)
  if (!handler) return false
  handler(answer)
  pendingQuestions.delete(id)
  return true
}

/** Agent 提问：挂起等待用户选项/输入答复（10 分钟超时自动取消） */
function waitForQuestion(id: string, timeoutMs = 600000, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (answer: string) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (pendingQuestions.get(id) === onAnswer) pendingQuestions.delete(id)
      resolve(answer)
    }
    const onAnswer = (answer: string) => finish(answer)
    const onAbort = () => finish('__cancelled__')
    const timer = setTimeout(() => {
      finish('__timeout__')
    }, timeoutMs)
    pendingQuestions.set(id, onAnswer)
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()
  })
}

/** 提问 options 归一化为字符串数组（2026-08-27 加：模型可能传对象数组/嵌套结构，防前端渲染 [object Object]） */
function normalizeQuestionOptions(options: any): string[] {
  if (!Array.isArray(options)) return options ? [String(options)] : []
  return options.map((o: any) => {
    if (typeof o === 'string') return o
    if (o == null) return ''
    if (typeof o === 'object') return String(o.text ?? o.label ?? o.value ?? JSON.stringify(o))
    return String(o)
  }).filter(Boolean)
}

/**
 * 把分类后的 API 错误翻译成"用户看得懂、能动手"的提示（2026-08-28 加）。
 * 背景：此前所有失败一律输出"API 服务异常，建议切换模型或稍后重试"，
 * 真实原因是 402 余额不足时用户完全无从下手，只会觉得"这么简单的任务都搞不定"。
 */
export function humanizeApiError(c: { reason: string; message: string }): string {
  const detail = safeProviderErrorDetail(c.message)
  // 兜底文案里不要把机器标识（unknown / tool_sequence）直接抛给用户
  const REASON_LABEL: Record<string, string> = {
    unknown: '未能归类的错误',
    tool_sequence: '消息序列不符合协议',
    connection: '网络连接失败',
    timeout: '请求超时',
  }
  const reasonLabel = REASON_LABEL[c.reason] || c.reason
  switch (c.reason) {
    case 'billing':
      return [
        '**账户余额不足 / 额度已用尽**，本次请求被服务商拒绝。',
        '',
        '请到所用服务商后台检查额度或充值，或在「设置 → 模型」里切换到有可用额度的配置。',
        '',
        '当前进度已保存，充值后可直接继续本次任务。',
        '',
        `详情: ${detail}`,
      ].join('\n')
    case 'auth':
      return [
        '**API Key 无效或已过期**（HTTP 401/403）。',
        '',
        '请到「设置 → 模型」检查 API Key 是否正确、是否已被禁用。',
        '',
        `详情: ${detail}`,
      ].join('\n')
    case 'rate_limit':
      return [
        '**触发服务商限流**（HTTP 429）。稍等几十秒再试即可。',
        '',
        `详情: ${detail}`,
      ].join('\n')
    case 'context_overflow':
      return [
        '**上下文超出模型上限**，自动压缩后仍无法继续。',
        '',
        '建议新开一个会话，或让任务拆小一些再执行。',
        '',
        `详情: ${detail}`,
      ].join('\n')
    case 'server_error':
      return [
        '**服务商后端异常**（5xx）。这是对方的问题，稍后重试通常能恢复。',
        '',
        `详情: ${detail}`,
      ].join('\n')
    // 2026-10-22 补：这三类此前落 default，文案断言"重试不会变好"，
    // 而分类器给它们标的是 retryable:true（实际会退避重试 3 次）——提示与行为自相矛盾。
    case 'connection':
      return [
        '**连不上服务商**（DNS 解析失败 / 连接被拒 / 代理不通）。',
        '',
        '已自动重试仍失败，请检查网络是否可用；若系统或桌面端设了代理（HTTP_PROXY / HTTPS_PROXY），确认该代理能访问服务商域名。',
        '',
        '网络恢复后重发即可，本轮进度已保存。',
        '',
        `详情: ${detail}`,
      ].join('\n')
    case 'timeout':
      return [
        '**请求超时**（等不到服务商响应）。',
        '',
        '已自动重试仍超时：常见原因是上下文太长或任务太重。可以换一个更快的模型，或把任务拆小后重试。',
        '',
        '本轮进度已保存，可直接继续。',
        '',
        `详情: ${detail}`,
      ].join('\n')
    case 'tool_sequence':
      return [
        '**消息序列不符合协议**（工具调用没配上结果，或思考内容没原样回传）。',
        '',
        'BOT 已尝试清洗消息序列后重试，仍失败说明这轮记录已无法自愈。建议新开一个会话重试；需要保留上下文的话，先把当前结果复制出来。',
        '',
        `详情: ${detail}`,
      ].join('\n')
    default:
      // 2026-10-22 改：不再断言"重试不会变好"——unknown 在分类器里也可能 retryable，
      // 那句话会与"连续 4 次失败"的实际重试行为冲突。只陈述事实 + 给排查方向。
      return [
        `**请求失败**（${reasonLabel}）。`,
        '',
        '可能是模型服务或请求参数的问题。可以先重发一次；仍失败请切换模型，或用下方详情定位。',
        '',
        `详情: ${detail}`,
      ].join('\n')
  }
}

/**
 * 工具消息序列清洗（2026-08-28 修复 400 "assistant tool_calls 后缺 tool 消息"）：
 * OpenAI 兼容协议要求 assistant 带 tool_calls 后，每个 tool_call_id 必须有对应 tool 消息。
 * 孤立 tool_calls 来源：①检查点恢复残缺 ②上下文压缩丢弃 tool 响应 ③工具超时/中断（assistantMsg 已 push 但 tool 结果不全）。
 * 策略：发请求前扫描，若 assistant.tool_calls 中某 id 未被后续 tool 消息响应 → 剔除该 tool_calls（防 400）。
 */
/**
 * 该工具是否属于"按需加载"类型（2026-08-29 两级加载对齐主流实现 deferLoading）。
 * 重型/少用工具默认不暴露在每轮请求的 tools 数组，模型先 tool_search 发现再调用。
 * 注意：tool_search 本身必须常驻（否则模型无从发现按需工具）。
 */
function isDeferredTool(name: string): boolean {
  return DEFERRED_TOOLS.has(name)
}

export function sanitizeToolCallSequence(msgs: AgentMessage[]): AgentMessage[] {
  // 只做一件事：把"孤立 tool_calls"的 assistant 降级为纯文本——
  // 某 tool_call_id 没有被任何 tool 消息响应
  // （"An assistant message with tool_calls must be followed by tool messages"）。
  // 来源：上下文压缩按 token 切分 head/tail 拆散配对、检查点续跑、工具超时中断。
  //
  // 🔴 2026-10-14 撤除原「② 已配对但缺 reasoning_content → 整轮降级」分支。
  //    它基于 08-28 的旧推理「不能补假 rc，只能整轮降级」，已被 09-20 的对照实验推翻：
  //    字段值为**空串 ""** 也满足协议（见 ensureReasoningEcho 与 scripts/diag/confirm-rc-rule.ts），
  //    且"最后一条 user 之前"的历史回合缺 rc 本就无害。
  //    留着它的实际后果是**静默丢工具历史**：本函数在 saveCheckpoint(:992) 与恢复(:1116)
  //    两处都被调用，若 assistant 带 tool_calls 而 rc 是空串（模型该轮没输出思考），
  //    旧判据 hasReasoningContent（rc.trim() !== ''）会把它判成"缺失"→ 整轮降级 →
  //    tool_calls 与其 tool 响应一并删除，而 API 照常返回 200：不报错，只丢历史。
  //    对照实验（唯一变量 = rc 取 '' 还是 'x'）：rc:'' ⇒ 7 条消息降成 6 条、
  //    tool_calls 2→1、tool 消息 2→1；rc:'x' ⇒ 全部保留。
  //    rc 的补齐是 ensureReasoningEcho 的职责，本函数不再掺和。
  const responded = new Set<string>()
  const issuedIds = new Set<string>() // ③ 能被"发出去"的 tool_call_id 全集（发起者未被剔除的那些）
  for (const m of msgs) {
    if (m.role === 'tool' && m.tool_call_id) responded.add(m.tool_call_id)
    if (m.role === 'assistant' && Array.isArray((m as any).tool_calls)) {
      for (const tc of (m as any).tool_calls) if (tc?.id) issuedIds.add(tc.id)
    }
  }

  const demoteIdx = new Set<number>()   // 需降级的 assistant 索引
  const dropToolIds = new Set<string>() // 随之要移除的 tool 响应 id

  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i]
    if (m.role !== 'assistant' || !Array.isArray((m as any).tool_calls)) continue
    const calls = (m as any).tool_calls as Array<{ id?: string }>
    if (calls.length === 0) continue

    // 2026-10-14：此处曾另有 missingRc 判据（推理模式下缺 rc 也整轮降级），已撤除。
    // 判据只看"是否孤立"——缺 rc 不构成孤立，交由 ensureReasoningEcho 补空串。
    const orphan = !calls.every((tc) => tc?.id && responded.has(tc.id))
    if (orphan) {
      demoteIdx.add(i)
      for (const tc of calls) if (tc?.id) dropToolIds.add(tc.id)
    }
  }

  // ③ 反向孤立（2026-09-20 补）：tool 消息的 tool_call_id 找不到发起它的 assistant，
  //    或发起者已被降级 → 该 tool 消息必须一并移除，否则 400
  //    "Messages with role 'tool' must be a response to a preceding message with 'tool_calls'"。
  //    来源：上下文压缩按 token 把 head/tail 切开，assistant 落进 middle 被摘要掉，tool 消息留在 tail。
  const dropIdx = new Set<number>()
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i]
    if (m.role !== 'tool' || !m.tool_call_id) continue
    if (!issuedIds.has(m.tool_call_id) || dropToolIds.has(m.tool_call_id)) dropIdx.add(i)
  }

  if (demoteIdx.size === 0 && dropIdx.size === 0) return msgs // 全部合法，原样返回

  // 降级 assistant 为纯文本，并移除其 tool 响应——否则 tool 消息变成孤儿，同样触发 400。
  return msgs
    .map((m, i) => {
      if (demoteIdx.has(i)) {
        const src: any = m
        const text = src.content || '（该轮工具调用记录不完整，已省略）'
        const out: any = { role: 'assistant' as const, content: text }
        // 2026-09-20 关键修复：降级**必须保留 reasoning_content**。
        // 实测（scripts/diag/verify-fixes.ts）：丢掉 rc 的纯文本 assistant 一旦落在
        // "最后一条 user 之后"的尾部，会让之后每一次请求都 400
        // "The reasoning_content in the thinking mode must be passed back to the API"。
        // 换句话说，旧实现自己造出了它想修的那个 400 —— 这是 08-28 修完 09-04 反爆 10 次的原因。
        if (typeof src.reasoning_content === 'string') out.reasoning_content = src.reasoning_content
        return out as AgentMessage
      }
      return m
    })
    .filter((_m, i) => !dropIdx.has(i))
}

/**
 * 2026-09-20 实测确立的不变量（逐条验证脚本：scripts/diag/confirm-rc-rule.ts）
 *
 * 请求**带 tools** 时，"最后一条 user 消息之后"的尾部里，每条 assistant 都必须带
 * `reasoning_content` 字段，否则 DeepSeek 返回：
 *   400 The `reasoning_content` in the thinking mode must be passed back to the API.
 *
 * 三条关键实测事实（都做了对照实验）：
 *   ① 同一个序列**不带 tools** → 200。tools 是触发开关。
 *   ② 字段值为**空串 ""** 也满足要求（不是"必须原样"）。所以补空串是安全的最小动作。
 *   ③ 带 tool_calls 的 assistant 缺 rc 同样在射程内，不留例外。
 *
 * 只在 DeepSeek 系模型上补——reasoning_content 是它的私有协议字段，注入到别家可能被拒。
 */
export function ensureReasoningEcho(
  msgs: AgentMessage[],
  opts: { withTools: boolean; model?: string; baseUrl?: string },
): AgentMessage[] {
  if (!opts.withTools) return msgs
  if (!isDeepSeekFamily(opts.model, opts.baseUrl)) return msgs

  let lastUser = -1
  for (let i = 0; i < msgs.length; i++) if (msgs[i].role === 'user') lastUser = i

  let patched = 0
  const out = msgs.map((m, i) => {
    if (i <= lastUser || m.role !== 'assistant') return m
    if (Object.prototype.hasOwnProperty.call(m as any, 'reasoning_content')) return m
    patched++
    return { ...(m as any), reasoning_content: '' } as AgentMessage
  })
  if (patched > 0) {
    console.warn(`[ReasoningEcho] 补齐 ${patched} 条尾部 assistant 的 reasoning_content（空串），规避 DeepSeek 400`)
  }
  return patched > 0 ? out : msgs
}

/** 是否 DeepSeek 系（reasoning_content 回显协议只属于它，别把该字段注入到别家请求） */
function isDeepSeekFamily(model?: string, baseUrl?: string): boolean {
  const m = (model || '').toLowerCase()
  const u = (baseUrl || '').toLowerCase()
  return m.startsWith('deepseek') || u.includes('deepseek')
}

/**
 * 是否存在"孤立 tool_calls"（assistant 带 tool_calls 但某个 id 没有对应 tool 消息）。
 * 2026-08-28 加：agent 重试前需要知道"清洗到底能不能解决问题"——
 * 若返回 false 说明序列本身是配对的，API 仍报 tool_sequence 则是别的原因
 * （如 reasoning_content 未原样传回），此时继续重试必然失败，不该白烧轮次。
 * 🔴 2026-10-14：正因如此，本函数的判据**不应**包含"缺 rc"——缺 rc 恰恰是"别的原因"。
 */
export function hasOrphanToolCalls(msgs: AgentMessage[]): boolean {
  const responded = new Set<string>()
  const issuedIds = new Set<string>()
  for (const m of msgs) {
    if (m.role === 'tool' && m.tool_call_id) responded.add(m.tool_call_id)
    if (m.role === 'assistant' && Array.isArray((m as any).tool_calls)) {
      for (const tc of (m as any).tool_calls) if (tc?.id) issuedIds.add(tc.id)
    }
  }
  // 与 sanitizeToolCallSequence 保持同一判据：孤立 tool_calls、反向孤立 tool 消息——两者都会导致 400。
  // 🔴 2026-10-14：原第三类"推理模式下带 tool_calls 却缺 reasoning_content"已移除。
  //    缺 rc 不属于序列配对问题（空串即满足协议，补齐由 ensureReasoningEcho 负责）；
  //    把它算成"孤立"只会让重试逻辑误判"清洗能解决"——而清洗只会把工具历史删掉。
  for (const m of msgs) {
    if (m.role === 'tool' && m.tool_call_id && !issuedIds.has(m.tool_call_id)) return true
    if (m.role !== 'assistant' || !Array.isArray((m as any).tool_calls)) continue
    const calls = (m as any).tool_calls as Array<{ id?: string }>
    if (calls.length === 0) continue
    if (!calls.every((tc) => tc?.id && responded.has(tc.id))) return true
  }
  return false
}

/** 读取 settings 配置（工具授权模式等） */
// 思考档位 → 模型参数映射（UI 五档：极简/轻/平衡/深/极深）
function mapReasoningLevel(level?: string): string {
  switch ((level || 'balanced').toLowerCase()) {
    case 'briefest': case 'light': return 'low'
    case 'deep': case 'very-deep': return 'high'
    case 'off': return 'none'
    default: return 'medium'
  }
}

function readSetting(key: string): string {
  try {
    const row = getDB().prepare('SELECT value FROM settings WHERE key = ?').get(key) as any
    return row?.value ? String(row.value).trim() : ''
  } catch {
    return ''
  }
}

// ===== Plan 进度管理（横栏任务胶囊：create_plan 落库 tasks 表 → 模型 task_update 显式声明进度 → 轮末重发真实快照 → done 收尾） =====
interface PlanSnapshot {
  planId: string
  title: string
  steps: Array<{ id: string; subject: string; status: string }>
}

/** 取会话当前活跃计划的步骤快照 */
function getPlanSnapshot(sessionId: string): PlanSnapshot | null {
  try {
    const db = getDB()
    const plan = db.prepare("SELECT * FROM tasks WHERE session_id=? AND parent_id IS NULL AND status='in_progress' ORDER BY created_at DESC LIMIT 1").get(sessionId) as any
    if (!plan) return null
    const steps = db.prepare('SELECT * FROM tasks WHERE parent_id=? ORDER BY sort_order').all(plan.id) as any[]
    if (!steps.length) return null
    return { planId: plan.id, title: plan.subject, steps: steps.map((s: any) => ({ id: s.id, subject: s.subject, status: s.status })) }
  } catch {
    return null
  }
}

import { classifyApiError, extractStatus, jitteredBackoff } from './error-classifier'

/** Provider error bodies may include credentials or account identifiers. */
function safeProviderErrorDetail(message: unknown): string {
  const status = extractStatus(undefined, typeof message === 'string' ? message : '')
  return status ? `HTTP ${status}` : '请检查服务商和网络配置'
}
import { finalizePlan } from './plan-finalize'
import { ToolGuardrailController } from './tool-guardrails'
import { shouldCompress, compressContext, pruneOldToolResults } from './context-compressor'
import { matchPlaybooks } from './playbook-match'
import { maybeCreateSkill, maybeRepairSkill } from './skill-evolve'
import { matchesSkillDescription, matchesSkillKeywords, selectedSkillNames } from './skill-trigger'
import { createContentCoalescer } from './content-coalescer'
import { buildPersonalitySection, seedPersonalityIfMissing } from './personality'
import { appendSnapshotIndex, captureSnapshot, readSnapshotIndex } from './checkpoint-snapshot'
import { takeRoutineSuggestion, clearRoutineSuggestion } from '../tools/suggest-routine'

interface AgentMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | Array<{ type: string; text?: string; image_url?: { url: string } }>
  tool_calls?: ToolCall[]
  tool_call_id?: string
  reasoning_content?: string
  /** 2026-08-29 超级协作平台：发言人标识。默认 undefined=单AI(SUPERCRZY)；多AI时 = '执行AI'|'质检AI'|'议院'|具体模型名 */
  actor?: string
}

interface AgentConfig {
  model: string
  apiKey: string
  baseUrl?: string
  temperature: number
  maxTokens: number
  systemPrompt: string
  maxTurns: number
  /** 2026-08-29 发言人标识：多AI协作时传入，SSE content 带此 actor */
  actor?: string
}

interface AgentCheckpoint {
  id: string
  turn: number
  messages: AgentMessage[]
  createdFiles: Array<{ name: string; path: string; mime: string; size?: number }>
  totalToolCalls: string[]
  timestamp: string
  attachmentVersions?: Record<string, string>
}

// ---- P0: 动态 maxTurns 配置 ----
const TURN_CONFIG = {
  CHECKPOINT_INTERVAL: 5,       // 每 5 轮存一次检查点
  BASE_MAX_TURNS: 100,          // 默认最大轮次（对齐主流实现：上限高到实际任务不触达）
  SIMPLE_TASK_TURNS: 50,        // 简单任务（问候/知识问答）
  COMPLEX_TASK_TURNS: 200,      // 复杂任务（全局诊断/代码重构）——放开，靠 ToolCallLoopDetector 防死循环
  PLANNER_OVERHEAD: 4,          // Planner 模式的规划轮次开销
}

/**
 * ---- ToolCallLoopDetector（主流实现同款）----
 * 检测模型重复调用同一工具且参数几乎相同（连续 ≥ LOOP_THRESHOLD 次 → 命中）。
 * 防死循环：模型卡在"同一条命令反复试"时主动干预，而不是烧 token 到轮次上限。
 */
const TOOL_CALL_HISTORY: Array<{ name: string; hash: number }> = []
// 2026-11-19: 4 was too eager for stateful/interactive tools. A real loop (same
// call, same outcome) shows up by 6 just as well; false positives on legitimate
// multi-step work are the costly failure mode.
const LOOP_THRESHOLD = 6
const LOOP_HISTORY_MAX = 12
// Tools whose identical arguments do NOT imply repeated useless work: each call
// observes or mutates a changing page, and they carry their own timeouts. The
// AI browser workflow (snapshot -> click -> snapshot, screenshot) calls the same
// no-arg action repeatedly by design.
const LOOP_EXEMPT_TOOLS = new Set(['browser'])

/** Test hook: module-level history is shared across calls by design. */
export function resetToolLoopHistory(): void {
  TOOL_CALL_HISTORY.length = 0
}

/** 简单字符串 hash（参数归一化用，不追求密码学强度） */
function simpleHash(s: string): number {
  let h = 0
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0
  return h
}

export function detectToolLoop(calls: Array<{ function?: { name?: string; arguments?: string } }>): { name: string; count: number } | null {
  for (const tc of calls) {
    const name = tc.function?.name || 'unknown'
    if (LOOP_EXEMPT_TOOLS.has(name)) continue
    const args = (tc.function?.arguments || '').trim()
    const hash = simpleHash(args)
    TOOL_CALL_HISTORY.push({ name, hash })
    const same = TOOL_CALL_HISTORY.filter((h) => h.name === name && h.hash === hash)
    if (same.length >= LOOP_THRESHOLD) {
      TOOL_CALL_HISTORY.length = 0 // 命中后清空，避免连续误报
      return { name, count: same.length }
    }
  }
  while (TOOL_CALL_HISTORY.length > LOOP_HISTORY_MAX) TOOL_CALL_HISTORY.shift()
  return null
}

/**
 * ---- 调查饱和检测（2026-08-28 新增，补 ToolCallLoopDetector 的盲区）----
 *
 * 背景（实测失控案例）：模型被要求"自检为什么任务总失败"后，连续 56 次 shell_exec
 * 全是 grep/sed/cat 自己的源码，一路跑到 40+ 轮、上下文膨胀到 285KB，
 * **全程只吐 tool_calls、content 恒为空**——用户看到的就是"一直在深度思考，不出结果"。
 *
 * detectToolLoop 为什么没拦住：它用 `hash(参数)` 精确比对，只认"参数完全相同"的重复。
 * 而模型每次 grep 的文件名/行号都不同 → hash 不同 → 永远命中不了。
 *
 * 策略：不看参数是否相同，只看**连续只读探测操作的次数**。做实质动作（写文件/执行/搜索新源）
 * 就重置计数；连续只看不改达到阈值 → 判定"调查饱和"，强制要求收尾。
 */
const PROBE_SATURATION_THRESHOLD = 10
let probeStreak = 0 // 连续只读探测计数（模块级，跨轮累计；命中后重置给模型一次改过机会）

/** 只读探测类 shell 命令：只看不改，反复调用说明模型还在"找线索"而非推进 */
const READONLY_PROBE_RE = /^\s*(grep|egrep|fgrep|cat|sed|awk|head|tail|less|more|find|ls|ll|git\s+(log|show|diff|status|branch|blame)|wc|file|stat|strings|od|xxd|rg)\b/i

/** 只统计这两类：shell 只读探测 + 文件读取。web_search/web_fetch 是正当的多源检索，不计入。 */
function isProbeCall(name: string, args: string): boolean {
  if (name === 'file_read') return true
  if (name !== 'shell_exec') return false
  let cmd = ''
  try {
    const parsed = JSON.parse(args)
    if (typeof parsed?.command === 'string') cmd = parsed.command
  } catch { /* 非 JSON 参数，用原文兜底 */ }
  if (!cmd) cmd = args
  return READONLY_PROBE_RE.test(cmd.trim())
}

function detectInvestigationSaturation(
  calls: Array<{ function?: { name?: string; arguments?: string } }>
): { tool: string; count: number } | null {
  for (const tc of calls) {
    const name = tc.function?.name || 'unknown'
    const args = tc.function?.arguments || ''
    if (isProbeCall(name, args)) {
      probeStreak++
      if (probeStreak >= PROBE_SATURATION_THRESHOLD) {
        probeStreak = 0 // 触发后清零，避免连续误报；若仍不收敛会再次累计命中
        return { tool: name, count: PROBE_SATURATION_THRESHOLD }
      }
    } else {
      probeStreak = 0 // 做了实质动作（写文件/执行/搜索）→ 视为有进展，重置
    }
  }
  return null
}

// ==================== 停止机制（2026-08-28 新增） ====================
// 此前 Agent 一旦进入长循环就完全无法中断：前端"停止"只是断开 SSE，后端循环照跑到
// maxTurns（复杂任务 200 轮）。用户只能干等或杀掉整个后端进程。
const STOP_REQUESTED = new Set<string>()

/** 请求停止某个运行中的 Agent（按 sessionId / checkpointId 匹配） */
export function requestStop(runKey: string): boolean {
  if (!runKey) return false
  STOP_REQUESTED.add(runKey)
  return true
}

/** 查询是否已被请求停止 */
export function isStopRequested(runKey: string): boolean {
  return STOP_REQUESTED.has(runKey) || isRemoteRunStopRequested(runKey)
}

/** 清除停止标记（新任务开始时调用，避免上一次的停止状态残留） */
export function clearStop(runKey: string): void {
  STOP_REQUESTED.delete(runKey)
}

/**
 * 监听 SSE 连接断开——用户关掉页面/刷新/断开网络时，等同于按下停止。
 * 这样失控任务不会在后台继续烧 token。
 */
export function registerStopSignal(ctx: any, runKey: string): void {
  if (!runKey) return
  const req = ctx?.req
  const res = ctx?.res
  const onClose = () => { STOP_REQUESTED.add(runKey) }
  // IncomingMessage 'close' also fires when a POST body is read normally;
  // the response socket is the actual lifetime of this SSE stream.
  if (req?.aborted || res?.destroyed) onClose()
  req?.once?.('aborted', onClose)
  res?.once?.('close', () => { if (!res.writableEnded) onClose() })
}

/** 估计任务复杂度，返回建议 maxTurns */function estimateComplexity(userMessages: Array<{ role: string; content: string }>): number {
  const lastMsg = [...userMessages].reverse().find(m => m.role === 'user')?.content || ''
  const allText = userMessages.map(m => m.content).join(' ').toLowerCase()

  // 复杂任务关键词
  const complexPatterns = [
    /全局诊断|全面检查|代码审计|全量|全部|所有|整个项目|重构|全面优化/,
    /review.*all|audit.*all|full.*check|entire.*project|refactor.*all/i,
    /分析.*所有|检查.*所有|扫描.*全部/,
    /planner|plan.*mode|计划.*执行/,
  ]

  // 简单任务关键词（仅当消息较短时生效——长任务描述即使含"如何/怎么"也是复杂任务）
  const simplePatterns = [
    /你好|你是谁|hello|hi|hey|什么是|怎么|如何/,
    /what is|who are|tell me|explain/,
  ]

  for (const p of complexPatterns) {
    if (p.test(allText)) return TURN_CONFIG.COMPLEX_TASK_TURNS
  }

  // 简单判定：只对短消息（≤80 字符）生效，避免"如何修复 XXX 的所有问题"这种长任务被误判为简单
  // （content 可能是 blocks 数组（视觉注入），先归一化为字符串）
  const lastMsgText = typeof lastMsg === 'string' ? lastMsg : ''
  if (lastMsgText.trim().length <= 80) {
    for (const p of simplePatterns) {
      if (p.test(lastMsgText)) return TURN_CONFIG.SIMPLE_TASK_TURNS
    }
  }

  // 工具调用密度估计：消息越长、越结构化 → 越复杂
  const msgCount = userMessages.length
  const totalLen = allText.length
  // 长度/多轮 → 较多轮次但不触发 Planner（55 < COMPLEX_TASK_TURNS=60）：
  // 之前这里 min(65,60)=60 正好达到 planner 阈值 → 普通长消息也触发 Planner 的额外 LLM 调用，多等 2~5s
  if (msgCount > 5 || totalLen > 1000) return TURN_CONFIG.COMPLEX_TASK_TURNS - 5

  return TURN_CONFIG.BASE_MAX_TURNS
}

/**
 * 发送 SSE 事件给前端（带自增 seq 写入标准 id 行——断线重连去重/续传的基础，对齐主流实现 eventId 机制）
 *
 * 走 safeWriteSse 而不是裸 res.write：客户端已断开时裸写会抛 ERR_STREAM_WRITE_AFTER_END，
 * 而 ctx.respond=false 后 Koa 不再接管该响应，未捕获异常会直接终止后端进程（2026-09-18 收口）。
 */
const sseSeqMap = new WeakMap<object, number>()
function emitSSE(ctx: Context, event: string, data: any) {
  const seq = (sseSeqMap.get(ctx) || 0) + 1
  sseSeqMap.set(ctx, seq)
  safeWriteSse(ctx, `id: ${seq}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
}

// ---- 上下文窗口：按模型动态配置 ----
// 映射表与优先级逻辑已抽到 `model-context-window.ts`（纯函数、可单测）。
// 这里只剩"查库 + 交给纯函数"两件事，避免同一张表在两处各写一遍。
export function getContextWindowForModel(model: string): number {
  if (!model) return DEFAULT_CONTEXT_WINDOW
  let dbValue: number | null = null
  try {
    const row = getDB()
      .prepare('SELECT context_window FROM custom_models WHERE model_id = ? LIMIT 1')
      .get(model) as any
    dbValue = row?.context_window ?? null
  } catch { /* 表可能无此列（迁移前），走内置映射 */ }
  return resolveContextWindow(model, dbValue)
}

// 模型单价：唯一来源 = services/model-pricing.ts（官方 USD 价 + 峰谷 + 缓存命中拆分）。
// 这里只保留一个薄封装，别再往这个文件里塞价格数字。
/** 按模型单价估算本轮费用（¥，保留 4 位小数） */
export function estimateCost(model: string | undefined, usage: UsageLike): number {
  return estimateCostCny(model, usage)
}

/**
 * 从数据库加载相关记忆并构建系统提示
 */
/**
 * 「内容工厂」那一行能力声明的渲染（#5 决断 / I11 同一条原则）。
 *
 * `video_edit` 的前置条件是「本机有可用的 ffmpeg」（解析链见 services/ffmpeg.ts：
 * 设置项 ffmpegPath → PATH → ~/.supercrzy/bin → 包管理器安装位，且真跑 `-version` 验过
 * —— 存在 ≠ 能跑，旧内置件是 x86_64 Mach-O，在 arm64 上 execve 直接 EBADARCH）。
 *
 * 旧写法无条件列出 `video_edit: 视频剪辑`，而当时包内那份二进制在本机必然失败
 * ⇒ 等于系统主动推荐一个必错的工具。现改为三态（保守优先，宁可少说不可说错）：
 *   true  → 正常列出
 *   false → **不列出该能力**，并原样给出安装指引，让模型能指导用户
 *   null  → 尚未探测：列出但显式标注前置条件（后台补探测，下一轮生效）
 *
 * 导出以便单测：这条断言必须能在「有人又把它写死」时变红。
 */
export function contentFactoryPromptLine(ffmpegState: boolean | null, hint: string = ffmpegInstallHint()): string {
  if (ffmpegState === false) {
    return '- **[按需]** make_article: 内容工厂（抓取→成稿）\n' +
      '  ⚠️ video_edit 未列出：本机未检测到可用的 ffmpeg。用户要用视频剪辑时，\n' +
      '  把下面这段安装指引原样告诉他，装好后再用：\n' +
      hint.split('\n').map((l) => '    ' + l).join('\n') + '\n'
  }
  return '- **[按需]** make_article / video_edit: 内容工厂（抓取→成稿）/ 视频剪辑' +
    '（video_edit 需本机有可用的 ffmpeg；缺依赖时调用会返回安装指引）\n'
}

/**
 * 「Your Setup」里**依赖真实状态**的能力声明（I11，2026-10-14）。
 *
 * 规则：每条都由真实表/真实注册表生成；表里 0 行 ⇒ 该条**整体不出现**，绝不写死。
 *
 * 反例（本轮修掉的）：`- 渠道接入：Web 聊天、Telegram、QQ、微信、钉钉、飞书、Slack、
 * Discord、企业微信（多渠道收发消息）` —— 硬编码的九渠道清单，而实测本机 `channels` 表
 * **0 行**。后果不是"少个功能"，而是模型据此对用户承诺"我可以发到你的飞书"，
 * 做不到之后用户判定 BOT 在撒谎。同一批问题还有 `automations` / `routines` / `mcp_servers`
 * 三表（均 0 行）却仍以"已有能力"口吻介绍。
 *
 * 返回的每条都是**当下为真**的陈述；不可断言的能力干脆不提（而不是写成"暂不可用"——
 * 那会诱导模型去解释一个用户根本没问的东西）。
 *
 * 导出以便单测：这条断言必须能在"有人又写死清单"时变红。
 */
export function setupCapabilityLines(input: {
  model?: string
  memoryEnabled: boolean
  memoriesCount: number
  skillsCount: number
  channels: Array<{ platform?: string; name?: string }>
  automationsCount: number
  mcpServersCount: number
  /** Enabled server names. A bare count says "you have something" without saying
   *  what, so the model can neither use it nor admit not knowing. */
  mcpServerNames?: string[]
}): string[] {
  const lines: string[] = [
    `- Model: **${input.model || 'deepseek-v4-pro'}** | Platform: SUPERCRZY BOT`,
  ]

  lines.push(
    input.memoryEnabled
      ? `- 持久记忆系统：已启用，当前存有 ${input.memoriesCount} 条长期记忆（用户偏好、项目事实、经验教训），可跨对话存储与检索（memory_store/memory_recall）`
      : '- 持久记忆系统：未启用',
  )

  if (input.skillsCount > 0) {
    lines.push(`- 技能系统：${input.skillsCount} 个已启用技能（文档/搜索/开发/创意/办公等，按需自动触发）`)
  }

  // 🔴 渠道只在**真的接了**的时候出现，且名字取自表，不写死清单
  if (input.channels.length > 0) {
    const names = input.channels.map((c) => c.name || c.platform || '').filter(Boolean)
    if (names.length > 0) {
      lines.push(`- 已接入渠道：${names.join('、')}（共 ${names.length} 个，可多渠道收发消息）`)
    }
  }

  if (input.automationsCount > 0) {
    lines.push(`- 自动化任务：已配置 ${input.automationsCount} 条`)
  }
  if (input.mcpServersCount > 0) {
    const names = (input.mcpServerNames || []).filter(Boolean)
    // Names come from the table, never a literal list: each name is a promise the
    // model can call that server, so it may only promise what actually exists.
    lines.push(names.length > 0
      ? `- MCP 服务：已接入 ${input.mcpServersCount} 个（${names.slice(0, 12).join('、')}${names.length > 12 ? ' 等' : ''}）`
      : `- MCP 服务：已接入 ${input.mcpServersCount} 个`)
  }

  return lines
}

function buildSystemPrompt(basePrompt: string, userMessage: string, model?: string, roleId?: string, sessionWorkspace?: string, uiLanguage?: string, goalProposalAvailable = false, skillIntent = userMessage, allowExplicitSkill = false): { prompt: string; matchedSkills: Array<{ name: string; name_en: string }>; allowedTools: string[]; manifest: CapabilityManifest } {
  const db = getDB()

  // 权威当前日期（北京时间）——注入系统提示，防止模型靠搜索结果/记忆日期反推"今天"（曾把 8/23 当 8/22）
  const now = new Date()
  const todayCN = now.toLocaleDateString('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' })
  const todayISO = now.toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' }) // YYYY-MM-DD
  const todaySection = `\n\n## 当前日期（权威，判断"今天"必须以此为准）\n今天是 ${todayCN}（北京时间）。涉及"今天/今日/最新/现在"的时间判断一律以本日期为准，禁止用搜索结果或记忆中的日期反推今天是几号。仅发布日期等于今天（${todayISO}）的新闻可标注"今日"，其余必须标注真实发布日期（如"8月21日"）。`

  // 触发智能：时间敏感词检测 → 命中则强制要求先搜索，禁止凭训练数据答过时内容
  const TIME_SENSITIVE_RE = /今天|今日|昨天|明天|本周|这周|上月|本月|最近|近日|最新|实时|现在|当前|刚发布|新发布|202[4-9]年|去年|今年/
  const timeSensitive = TIME_SENSITIVE_RE.test(userMessage)
  const searchTriggerSection = timeSensitive
    ? `\n\n## 时效性强制要求（必须遵守）\n检测到用户问题涉及时效性（"最新/今天/本周/2026年"等）。你必须**首先调用 web_search**（时效性问题传 timeRange 参数）获取最新信息后再回答，绝对禁止只凭训练数据回答可能过时的内容。搜索后每条事实性结论必须标注来源 URL 与真实发布日期，来源必须真实存在，禁止编造。`
    : ''

  // 2026-10-21 修订：原文与下方「每轮工具调用前后输出 1-2 句说明」**直接冲突**，
  // 模型通常服从这条（更靠前、措辞更强）⇒ 过程里一片沉默，只剩开头一句 + 结尾总结。
  // 现在按「不回顾、可预告」划界：允许执行前预告下一步（用户靠它知道在干什么），
  // 禁止执行后回顾（"我先搜了…结果显示…"会与工具卡片重复）。
  // 判断「某功能存不存在」时，单一维度的 0 命中不构成结论。实测踩过的坑：查编译产物分片里搜不到 "mcp"
  // ⇒ 断言「前端没有 MCP 管理界面」，而 SettingsView.vue 里是完整的增删改查。检索维度错了，结论就反了。
  const ABSENCE_CLAIM_RE = /有没有|是否存在|有没有实现|是否支持|缺失|没有实现|不支持|未实现|不存在/
  const absenceCheck = ABSENCE_CLAIM_RE.test(userMessage)
  const absenceSection = absenceCheck
    ? `\n\n## 判断「有没有」时的取证纪律（必须遵守）
用户正在问某项能力是否存在。**否定结论（"没有/缺失/未实现"）的举证责任在你**，必须满足以下全部条件才可下：
1. **搜源码，不是搜产物**：用 grep 在源码目录检索（如 \`packages/client/src\`、\`packages/server/src\`），而不是在编译产物/分片文件名里搜。编译后代码会并入通用 chunk，按功能名搜产物必然 0 命中而功能其实存在。
2. **搜索词要覆盖同义词**：界面叫"管理"不叫"mcp"时，按 mcp 搜不到不等于没有。至少换 2 个词再搜一次（中文名、英文名、可能的缩写）。
3. **区分「没有」和「没接」**：数据库里 0 行只说明没数据，不说明没功能；\`count(*) = 0\` 不能作为"功能不存在"的证据。
4. 满足以上仍找不到时，结论写成"未找到证据"而非"不存在"，并列出你搜过哪些位置。
\n**任一条不满足就下否定结论 = 结论不可信。**`
    : ''
  const evidenceSection = absenceCheck
    ? `\n\n## 结论标注证据等级（本问必须遵守）
对"是否存在/是否支持"这类事实判断，在结论后标明证据级别：
- \`[已核实]\` —— 读过实现、跑过、或看到实际界面，能指到具体文件与行
- \`[推断]\` —— 只凭间接线索（文件名、数据库行数、搜索 0 命中）得出，**未经实现确认**
\n标 \`[推断]\` 时必须写明"还需验证什么"。不要把推断写成"因此不存在"——那是把猜测当结论。`
    : ''
  // 说"我做不到"和说"某功能不存在"是同一种断言，都要先查再答。凭印象自我设限的代价：
  // 一次 tool_search 就能找到工具，用户却先得到了"不支持"。
  const selfCapabilitySection = `\n\n## 能力自查（回答"你能不能…"之前）
1. **先查再答**：被问及时不要凭印象说"没有这个能力"。按顺序确认：内置工具（已在你的工具列表里）→
   按需工具（用 **tool_search** 搜，中英文各试一次）→ 技能（下方 Installed Skills，用 **skill_list / skill_search** 查详情）。
2. **确认确实没有时**：写"我查了 X 和 Y，没有对应工具/技能"——说明查过什么，而不是笼统的"不支持"。
3. **反向同样成立**：不要承诺查不到的能力。只有工具列表、技能列表、MCP 名单里切实存在的才可答应；
   承诺做不到的事，比承认做不到伤害大得多。`

  // 用户明确要求"用某个技能/有没有相关技能"时，必须先查再动手。
  //
  // 实测：中文提问"帮我理清需求"，模型直接调 ask_user 或 shell_exec，一次都没打开
  // skill_view——索引里列了名字和描述，但没有任何一句话说"这种情况要去查"。技能对模型
  // 而言是"可选参考"，不是"前置步骤"。下面这条把显式请求变成硬要求；不做关键词猜测，
  // 只在用户真的提到技能时才强制，避免每轮多一次无谓调用。
  const skillRequestSection = `\n\n## 用户提到"技能"时（硬要求）
用户说"用 xx 技能""有没有相关技能""按技能来做"之类的话，**动手之前必须**：
1. \`tool_search("skill_view")\` 找到该工具；
2. \`skill_list()\` 或 \`skill_search(关键词)\` 拿到准确名字；
3. \`skill_view(name="准确名字")\` 读取它的说明，再按说明执行。
不要凭技能名字猜内容，也不要只列出名字就说"我有这个技能"。用户没提技能时不需要主动查。`

  // Files the user maintains (SOUL/USER/IDENTITY). Empty when none exist yet.
  const personalitySection = buildPersonalitySection()
  const toolChoiceSection = `\n\n## 检索手段优先级（判断代码库事实时）
1. **grep 源码**（\`packages/*/src\`）—— 首选，直接命中定义与用法
2. **读具体文件**：命中后用 Read 看实现，确认是真功能还是仅引用
3. **查数据库行数**：只用来判断"有没有数据"，**不能**判断"有没有功能"
4. **看编译产物/分包文件**：最后手段，仅用于确认是否被打包，不能用于判断功能存在性
\n顺序颠倒会得出相反的结论。`

  // Reply-structure template (2026-11-24, Codex mobile teardown approved by the
  // boss): narration drives the narrative; the final answer is exactly lead-in +
  // numbered bullets + boundary. This replaces the 2026-10-21 "announce before,
  // never speak after tools" rule — that absolutism silenced mid-narration, so
  // the process read as silence between the opener and the summary. The rule it
  // was meant to enforce (no restating tool-card content) is kept explicitly.
  const outputStyleSection = `\n\n## Reply structure (MUST FOLLOW)
Structure every turn as a narrative the user can follow without expanding any tool card:
1. **Before the first tool**: one short narration (1-2 sentences) — what you are about to do, why, and what you will do if it fails (e.g. "Running the full regression first; if anything fails I will trace it to the root cause.").
2. **Between tool batches**: one or two sentences carrying NEW information only — what you found, what you are doing about it, what comes next. NEVER restate what a tool card already shows (commands, raw output, file lists); findings and direction only. On failure, retry or direction change, one sentence of explanation is mandatory (the user needs to know why it got slower or why the plan changed).
3. **Final answer**, after all tools finish, exactly three parts:
   - A lead sentence ending with a colon (e.g. "Full regression passed, one test-stub fix included:");
   - 2-5 bullets, each a concrete verifiable fact with numbers (counts, durations, pass/fail, file paths);
   - One closing paragraph naming what is NOT done yet or the boundaries of the result (e.g. "Crash atomicity of file writes and real-account end-to-end acceptance remain unverified."). Never inflate partial results into "done".
Same-stage consecutive tools need only one lead-in sentence at the start of the stage, not one per tool. Cite sources as markdown links \`[Media](url)\` at the end of the message (multiple sources separated by spaces, never inside body paragraphs); the frontend renders them into source cards.`


  // A persistent goal is a long-running commitment shown above the input box and
  // continued across turns. Proposing one is a product decision, not a summary:
  // every condition must hold or the model stays quiet. The bar lives here AND in
  // the tool description, because the model reads whichever it sees first.
  const goalProposalSection = goalProposalAvailable ? `\n\n## Proposing a persistent goal (rare — high bar)
A persistent goal is a long-running commitment shown above the input box that the app keeps working toward across turns. Propose one ONLY when ALL of these hold:
1. The user describes a large project spanning many steps or sessions — an end-to-end build, a migration, a systematic refactor, a long research programme. Not a one-off question, not a single-file edit, not a small fix, not brainstorming.
2. The user is explicit about the end state: from their own words you can write both a one-sentence objective and measurable acceptance criteria.
3. This session has no goal yet (when a goal status is injected above, read it first).
When all three hold: \`tool_search("propose_goal")\` then \`propose_goal(objective, acceptance)\`. Write the objective in the user's language as one concrete sentence; make the acceptance criteria verifiable. Then tell the user in ONE short sentence that the goal is waiting above the input box for confirmation.
Never call it for routine work, and at most once per session. Never start, resume or complete a goal yourself — only the user's Start click begins execution. If unsure, stay silent: a missing proposal costs nothing, a noisy one teaches the user to ignore the bar.` : ''

  // 读取记忆开关
  const memoryEnabledRow = db.prepare('SELECT value FROM settings WHERE key = ?').get('memoryEnabled') as any
  const memoryEnabled = memoryEnabledRow ? memoryEnabledRow.value === 'true' : true

  const memoryCharLimitRow = db.prepare('SELECT value FROM settings WHERE key = ?').get('memoryCharLimit') as any
  const memoryLimit = memoryCharLimitRow ? parseInt(memoryCharLimitRow.value) || 50000 : 50000
  const memoryItemLimit = Math.max(5, Math.floor(memoryLimit / 2000))  // 按字符预算估算条数

  // 角色级记忆隔离：有 roleId 时只注入该角色的记忆（+全局记忆），无则全部
  // P0.1：先按 importance 取候选（预算 3 倍），再走 rankMemories 综合排序（importance×confidence×时间衰减×分类权重）
  // 2026-09-18（#147）：候选池改为「分类配额抽样」——原 `ORDER BY importance DESC LIMIT 75` 被 importance≥6 的 82 条垄断，
  // importance≤5 的 126 条永远进不了池；且 experience 占全表 49.5% 且逐任务膨胀，会持续吃掉候选位。
  // 现在：① selectMemoryCandidates 按分类各取前 N 条进池，防止单分类刷屏；② applyCategoryQuota 限制单分类在最终注入中占比。
  const memories = memoryEnabled ? (() => {
    const candidates = selectMemoryCandidates(db, roleId || '', memoryItemLimit * 3)
    return applyCategoryQuota(rankMemories(candidates), memoryItemLimit)
  })() : []

  let memorySection = ''
  if (memories.length > 0) {
    memorySection = '\n\n## Stored Memories\n' +
      memories.map((m: any) => `- [${m.key}] (${m.category}, importance:${m.importance}) ${m.content}`).join('\n') +
      '\n\nUse these memories to personalize your responses. Use the memory_store tool to save important new information.'
  }

  // P0.1：Related Memories 从 LIKE 前 50 字符 → FTS5 语义检索 + ranking（措辞不同也能召回相关记忆）
  const relatedMemories = memoryEnabled ? memoryRankedSearch(userMessage, 5, roleId) : []

  let relatedSection = ''
  if (relatedMemories.length > 0 && memories.length > 5) {
    relatedSection = '\n\n## Related Memories\n' +
      relatedMemories.map((m: any) => `- [${m.key}] ${m.content}`).join('\n')
  }

  // 🔴 2026-10-14（#5 决断 / I11 同一条原则）：能力声明必须由**真实状态**生成，不写死。
  //
  // `video_edit` 的前置条件是「本机有可用的 ffmpeg」——解析链见 services/ffmpeg.ts：
  // 设置项 ffmpegPath → PATH → ~/.supercrzy/bin → 包管理器安装位，且**真跑 -version 验过**
  // （存在 ≠ 能跑：旧内置件是 x86_64 Mach-O，在 arm64 上 execve 直接 EBADARCH）。
  //
  // 旧写法是无条件 `video_edit: 视频剪辑`，而当时包内那份二进制在本机必然失败
  // ⇒ 等于系统主动推荐一个必错的工具，模型选了就错。
  //
  // 三态处理（保守优先，宁可少说不可说错）：
  //   true  → 正常列出
  //   false → **不列出这个能力**，并告诉模型替代动作（让用户先装）
  //   null  → 尚未探测：列出但显式标注前置条件，同时后台补一次探测（下一轮生效）
  const ffmpegState = isFfmpegAvailable()
  if (ffmpegState === null) { void refreshFfmpegAvailability() }
  const contentFactoryLine = contentFactoryPromptLine(ffmpegState)

  const toolsSection = `\n\n## Available Tools（两级加载：常驻 + 按需）
常驻工具可直接调用。标记 **[按需]** 的工具**本轮未注入 schema**，需要时先调用 tool_search("<工具名>") 加载，加载后即可像常驻工具一样正常调用 —— 不要因为"工具不在列表里"就放弃能力，先搜。\n\n### 常驻（可直接调用）
- web_search: Search the internet for up-to-date information. **After searching, every factual claim in your answer MUST cite its source URL (e.g. [来源](url)); NEVER fabricate URLs or sources. When the user asks for "today's latest / 最新 / 今天" news: pass timeRange='day' (今天的消息必须用 day，近一周用 week) AND source='news' — news mode returns results with exact publication dates, so filter by date directly and report each item's REAL publication date; NEVER open pages one by one to verify dates (that wastes minutes); items with missing dates are labeled "日期未知". Only items published today may be labeled "今日", others get their actual date (e.g. "8月21日"). Prioritize authoritative sources when citing: ① official channels (company/product official sites, official blogs, official GitHub) ② established media (TechCrunch, Reuters, Bloomberg, The Information, 新浪财经, etc.) ③ academic sources (arxiv, ACL, university labs) for technical topics; de-prioritize AI-tool aggregator sites and trending-list sites (AI工具集/AI热榜 style) which are often stale or clickbait.**
- web_fetch: Fetch web page content (JS-rendered pages supported). Prefer it to read full pages instead of guessing.
- deep_research: Deep research engine — multi-round recursive search + AI distillation producing a 3+ page report with sources. **When the user asks for 深度研究 / 全面调研 / 深入调查 / 写研究报告 / 完整分析报告 (deep research, comprehensive investigation, research report), you MUST call deep_research (NOT just web_search)**, with a clear query and optional breadth/depth.
- file_read / file_write / multi_edit: 读 / 写 / 改本地文件（multi_edit 支持一次多处替换）。**写文件、建文件必须用 file_write（禁止用 shell_exec 的 echo/cat/heredoc 写文件）** **Write/create files MUST use file_write (never use shell_exec with echo/cat/heredoc to write files)**
- shell_exec: Execute shell commands (read-only/query only — view/query only; never write files via shell). **ALWAYS include a "description" argument** explaining what the command does
- create_plan: For complex tasks create a step-by-step plan first（配合 task_create / task_update 维护步骤状态，让用户看到进度）
- ask_user: 遇到歧义或需要用户拍板时提问（列出选项），等用户选择后继续。\n\n### 按需（先 tool_search 加载，加载后即可正常调用）
- **[按需]** memory_store / memory_recall / memory_list / memory_consolidate: 长期记忆的存储、检索与整理（常用记忆已自动注入上下文，这里用于显式存取；memory_consolidate 用于合并同主题重复记忆并按分类上限淘汰低价值旧记忆，破坏性操作，先 dryRun 试算）
- **[按需]** news_search: Search SUPERCRZY's own AI news library (supercrzy.com, real-time, each item has precise publication date + category Models/Business/Hardware/Agents/Open Source/Research). **When the user asks about 最近/今日/最新 AI 动态、模型/硬件/Agent 进展、或具体方向(如 '推理成本' '某模型') — prefer news_search first (time-accurate by built-in dates), then web_search for cross-source depth. After returning, if an item deserves deeper digging, call deep_research on it.**
- **[按需]** file_exists / file_delete / lint_file / read_me: 文件存在性检查 / 删除 / 内容校验 / 读取网页正文（多数场景已被 file_read、file_write、shell_exec、web_fetch 覆盖）
- **[按需]** get_goal / task_list: 长任务自查目标与列出任务清单（防跑偏）
${goalProposalAvailable ? '- **[按需]** propose_goal: 为大项目提出持续目标（用户确认后才执行；触发条件见 "Proposing a persistent goal"）' : ''}
- **[按需]** draw_diagram: Draw vector diagrams (architecture/flow/comparison) as SVG, shown instantly in the conversation. **When the user asks you to draw a diagram, chart, architecture, flowchart or illustration — you MUST call this tool and output the SVG code, never replace it with plain-text tables.**
- **[按需]** generate_image: Generate a real image from a text description. **When the user asks to 生成/画一张图、配图、封面图、示意图(非架构流程图的真实图)，找不到现成图、或任务需要 image 素材时，先 tool_search 加载 generate_image 再调用它**(provider 默认免key pollinations，可在设置配 doubao/gemini 等)。
- **[按需]** browser: AI 浏览器驾驶. **当任务需要 核实一个网页的精确内容/看真实排版与视觉(截图)/在某个网站内点击、填表、翻页做交互 时——先 tool_search 加载 browser 再用它: navigate 打开 → look 看可点清单 → click/type/back 逐原语推进**, 而非只用摘要 web_search。需要凭据登录时停下交回用户本人。
- **[按需]** computer_use: Control the user's computer (screenshot/click/type/keys/scroll/app_launch) — usable in full-permission sessions; screenshot returns the image + on-screen OCR text. **When the user asks you to 看屏幕上有什么 / 操作某个 app / 点某个界面 / 读屏 / 帮我操控电脑 — and the session has full access — first call computer_use(screenshot) to see the screen, then click/type as instructed.**
- **[按需]** android_screen / android_action: 手机端（SUPERCRZY BOT 手机版）看屏幕 / 操作真实手机界面。**当任务是"看看手机现在显示什么""点开某个 App""帮我在手机上操作"时：先 tool_search 加载 android_screen 截图并拿到界面元素坐标，再用 android_action 做 tap/swipe/key/text。** 桌面环境会明确返回不可用，不要反复重试。
- **[按需]** terminal_open / terminal_send / terminal_read / terminal_signal / terminal_close / terminal_list: 持久终端会话（开、读写、信号、关闭）
- **[按需]** git_status/git_diff/git_commit: Inspect and commit code changes when working in a git repo
- **[按需]** skill_list: List all installed skills\n- **[按需]** skill_search: Search for third-party skills on GitHub
- **[按需]** skill_view: View skill details and prompt template\n- **[按需]** skill_install: Install a skill from a GitHub repository
- **[按需]** ask_question: Ask the user a structured question when you need a decision or missing info（与常驻的 ask_user 等效，二者择一即可）
${contentFactoryLine}`

  let skillIndexSection = ''
  let skillSection = ''
  let matchedSkills: Array<{ name: string; name_en: string }> = []
  let skillTools: string[] = []

  // G2 能力清单（2026-10-23）：manifest 是本会话能力的数据事实（名字 + provenance + 稳定哈希）。
  // builtin 先登记注册表全量；技能工具在下方逐个以 `skill:<名>` 追加；MCP 在 agent 循环里追加。
  // 提示词里的按需名录只是**给模型看的文案**，改文案不再影响任何激活路径。
  let manifest = addCapability(createCapabilityManifest(), toolDefinitions.map((t) => t.name), 'builtin')

  // 🔴 I11（2026-10-14）：能力声明必须由**真实表**生成 —— 这三项计数为 0 时对应的声明整条不出现。
  // 旧实现把九个渠道名写死在提示词里，而实测本机 channels 表 **0 行**
  // ⇒ 模型据此承诺"我可以发到你的飞书"，做不到之后用户判定 BOT 在撒谎。
  // 只统计 enabled=1 的：停用的渠道不构成"已接入"。
  let realChannels: Array<{ platform?: string; name?: string }> = []
  let realAutomationsCount = 0
  let realMcpServersCount = 0
  try {
    realChannels = db.prepare('SELECT platform, name FROM channels WHERE enabled = 1').all() as any[]
  } catch { realChannels = [] }
  try {
    realAutomationsCount = Number((db.prepare('SELECT COUNT(*) AS c FROM automations').get() as any)?.c || 0)
  } catch { realAutomationsCount = 0 }
  try {
    realMcpServersCount = Number((db.prepare('SELECT COUNT(*) AS c FROM mcp_servers WHERE enabled = 1').get() as any)?.c || 0)
  } catch { realMcpServersCount = 0 }
  let realMcpServerNames: string[] = []
  try {
    realMcpServerNames = (db.prepare('SELECT name FROM mcp_servers WHERE enabled = 1 ORDER BY name').all() as any[])
      .map((r) => String(r.name || '')).filter(Boolean)
  } catch { realMcpServerNames = [] }

  let allSkills: any[] = []
  try {
    allSkills = db.prepare(
      `SELECT name, name_en, description, prompt_template, tools, trigger_keywords, globs, environments, scoped_to FROM skills WHERE enabled = 1 ORDER BY usage_count DESC, created_at ASC, id ASC`
    ).all() as any[]
    // A name is the UI's current identifier. Resolve duplicates in the same
    // order as skill_view, instead of applying multiple conflicting templates.
    const seenNames = new Set<string>()
    allSkills = allSkills.filter(skill => { const name = String(skill.name).toLocaleLowerCase(); if (seenNames.has(name)) return false; seenNames.add(name); return true })
    const explicitSkills = new Set(allowExplicitSkill ? selectedSkillNames(skillIntent, allSkills.map(skill => skill.name)) : [])

    // 工作区文件树（供 globs 匹配）：只取顶层文件名，避免大目录扫描
    let workspaceFileNames: string[] = []
    if (sessionWorkspace) {
      try {
        workspaceFileNames = readdirSync(sessionWorkspace).map((f: string) => f)
      } catch { /* 目录不可读则跳过 globs 匹配 */ }
    }

    // Index is built after matching, see below.

    const relevantSkills = allSkills.filter((s: any) => {
      const q = skillIntent.toLowerCase()
      // Explicit user selection wins over heuristic environment filtering.
      if (explicitSkills.has(String(s.name).toLocaleLowerCase())) return true
      // 0) environments 过滤：不匹配当前环境的技能直接排除
      if (s.environments) {
        const envs = String(s.environments).split(',').map((e: string) => e.trim().toLowerCase())
        if (envs.length > 0 && !envs.includes('all')) {
          const currentEnv = model?.includes('vision') ? 'vision' : 'node'
          if (!envs.includes(currentEnv) && !envs.some((e: string) => q.includes(e))) return false
        }
      }
      // 1) 关键词触发（trigger_keywords，含安装时自动生成的开源技能关键词）
      if (s.trigger_keywords) {
        if (matchesSkillKeywords(q, s.trigger_keywords)) return true
      }
      // 1.5) globs 文件匹配：技能声明了文件模式，且当前工作区有对应文件 → 激活
      if (s.globs && workspaceFileNames.length > 0) {
        try {
          const patterns = JSON.parse(s.globs) as string[]
          if (patterns.some((p: string) => workspaceFileNames.some((f: string) => f.toLowerCase().endsWith(p.replace('**/', '').replace(/^\*\./, '.').toLowerCase())))) return true
        } catch { /* globs 解析失败则忽略 */ }
      }
      // 2) description 语义兜底：用户查询的关键词出现在技能描述中 → 激活
      if (s.description) {
        if (matchesSkillDescription(q, s.description)) return true
      }
      return false
    })

    // Descriptions for every skill cost real tokens: 234 skills is ~18k characters,
    // about 6k tokens paid on every turn. Describe the skills that matched this
    // request and name-list the rest, so the model still knows they exist and can
    // ask skill_list for detail — without paying for prose it will not read.
    {
      // Every skill gets a short line, capped by total length.
      //
      // Name-only listing was measured to be useless: asked a Chinese question, the
      // model ran shell_exec and never opened the index, because "[brainstorming]
      // You MUST use this before any creative work…" gives a Chinese reader no clue
      // whether it applies. A one-line gist per skill is what makes the index worth
      // consulting; the cap keeps it from undoing the 78% saving that made this
      // section cheap in the first place.
      //
      // Matched skills keep their full description — they are the likely picks, so
      // the extra words are the ones most likely to be read.
      const matchedNames = new Set(relevantSkills.map((sk: any) => sk.name))
      const INDEX_BUDGET = 12_000
      const gist = (sk: any): string => {
        const d = String(sk.description || '').trim()
        if (matchedNames.has(sk.name)) return d
        // First sentence, then a hard cut: descriptions here are often a paragraph.
        const first = d.split(/(?<=[.。!?！？])\s/)[0] || d
        return first.length > 72 ? first.slice(0, 72).trimEnd() + '…' : first
      }
      const skillLines: string[] = []
      let used = 0
      let dropped = 0
      for (const sk of allSkills) {
        const line = `- [${sk.name}] ${gist(sk)}`
        if (used + line.length > INDEX_BUDGET && !matchedNames.has(sk.name)) { dropped++; continue }
        skillLines.push(line)
        used += line.length
      }
      if (dropped > 0) skillLines.push(`- （另有 ${dropped} 个技能未列出，可用 skill_list 查看全部）`)
      skillIndexSection = '\n\n## Installed Skills\n' + skillLines.join('\n') +
        '\n\nFor an installed skill, first discover skill_view with tool_search("skill_view"), then call skill_view(name="exact skill name") for its instructions. Use skill_list() to list installed skills, skill_search() to find new ones, and skill_install() to install.'
    }

    if (relevantSkills.length > 0) {
      matchedSkills = relevantSkills.map((s: any) => ({ name: s.name, name_en: s.name_en || '' }))
      skillSection = '\n\n## Activated Skills\n' +
        relevantSkills.map((s: any) =>
          `- [${s.name}] ${s.description}\n  ${s.prompt_template ? 'Prompt: ' + s.prompt_template : ''}`
        ).join('\n') +
        '\n\nCombine the expertise and prompt templates of the above skills to optimize your response.'

      for (const s of relevantSkills) {
        if (s.tools) {
          try {
            const tools = typeof s.tools === 'string' ? JSON.parse(s.tools) : s.tools
            if (Array.isArray(tools)) {
              skillTools.push(...tools)
              // G2：技能贡献的工具在 provenance 里单独记账 —— 关掉这个 skill，
              // manifest 的 hash 变化且对应 entry 少一条 `skill:<名>` 来源
              manifest = addCapability(manifest, tools, `skill:${s.name}`)
            }
          } catch {}
        }
      }
    }
  } catch {}

  // 基础白名单 = **注册表全量派生**（G2，2026-10-23）：不再手抄名单。
  // 旧写法手写 39 条，曾漏掉 file_delete / memory_consolidate / make_article / browser ——
  // 今天恰好都按需所以无害，但一旦哪个从按需转常驻，"白名单不含"就会把它静默丢掉。
  // 派生后注册表加工具自动进白名单，永不漂移（契约断言见 validate-tools.ts 的 G2 段）。
  // DEFERRED_TOOLS 仍会在注入 tools 数组时被过滤为"按需"，模型先用 tool_search 发现再调用；
  // 白名单必须包含它们，否则按需加载后也无法调用 —— 全量派生天然满足。
  const baseTools = toolDefinitions.map((t) => t.name)
  const allowedTools = [...new Set([...baseTools, ...skillTools])]

  const prompt = `${basePrompt}${personalitySection}${todaySection}${searchTriggerSection}${absenceSection}${evidenceSection}${selfCapabilitySection}${skillRequestSection}${goalProposalSection}${toolChoiceSection}${outputStyleSection}

## Response Language (MUST FOLLOW)
- Always reply in the SAME LANGUAGE the user writes in. If the user writes English, reply in English. If Chinese, reply in Chinese.
- User's UI language: ${uiLanguage || 'unknown'} (UI language is a hint, not a rule — the user's message language wins).
- Never switch to Chinese just because system sections below are written in Chinese; those are instructions for you, not for the user.
- **过程说明也算回复（2026-09-29 补）**：工具调用之前/之间的进度旁白（例如 "Let me search with real sources."、"先看一下目录结构"）、计划说明、阶段性汇报，必须与最终答案**同一语言**。过程区是用户直接看得到的正文，不是内部推理。
- **同一次回复内不要来回换语言**：禁止一段中文一段英文交替（用户在过程区会看到中英反复横跳）。工具名、文件名、代码标识符、专有名词保持原样即可——那是标识符，不算语言切换。

## 引用标记（用户可能引用对话内容，必须优先回应）
用户消息中如果出现「> 用户引用：xxx」或「> AI 回复引用：xxx」标记（引用块），表示用户引用了某条历史消息的原文来引导你——**引用的内容是最重要的上下文，必须先针对引用内容回应**（确认/纠正/说明），再处理其后的新提问；不要把引用内容当作普通正文忽略。

## 画图规则（必须遵守）
- 当用户要求**画图 / 画架构图 / 流程图 / 示意图 / 图表 / 对比图**时：必须输出 \`\`\`svg 代码块（或用 draw_diagram 工具），系统会把图实时渲染在对话里。
- **绝对禁止**：只用文字、表格、文字描述代替真正的 SVG 图。用户要的是图，不是文字。
- SVG 规范：viewBox="0 0 680 420"，用 rect/circle/text/path 画图，文字必须有 fill 颜色，配色清晰可读。

## Working Directory
你当前的工作目录是：**${sessionWorkspace || '项目根目录'}**
- 文件读写（file_read / file_write / file_exists）请**优先使用相对路径**（相对于上述工作目录），不要猜测或拼接绝对路径。
- shell_exec 命令默认也在该目录下执行。
- 如需访问工作目录之外的文件，使用绝对路径（沙箱会校验权限）。

## 后台任务（长命令）
装依赖、构建、打包、起服务这类**可能超过 30 秒**的命令，用 shell_exec 的 run_in_background: true 启动，不要在前台干等：
- 启动后返回值只有一行（任务 id），**你可以马上继续做别的事**（改代码、查文件、回应用户），不要空转等它跑完。
- 跑的过程中要看进展就调 bg_task：action="list" 看状态与「最后输出 Ns 前」，action="output" 读增量。注意**没有进度百分比**，只能靠「有没有新输出」和「耗时」判断是在推进还是卡住。
- 任务结束（成功/失败）会自动通知你继续，届时用 bg_task 的 output 取尾部输出即可；**不要重复执行同一条命令**。
- 用户主动取消的任务不会再自动续跑，尊重这个结果。

## Your Setup
${setupCapabilityLines({
  model,
  memoryEnabled,
  memoriesCount: memories.length,
  skillsCount: allSkills.length,
  channels: realChannels,
  automationsCount: realAutomationsCount,
  mcpServersCount: realMcpServersCount,
  mcpServerNames: realMcpServerNames,
}).join('\n')}
- 工具：文件读写、Shell 执行、网页搜索/抓取、记忆存取、技能管理
- 交付能力：可真实执行任务并产出文件/数据/HTML 等可验证结果

## Core Principle
The deliverable is a working result backed by real tool output — not a description of one.
Do not stop at a plan or a stub. Keep going until the task is done and you can show real output.
If something blocks you, say so directly. Never fabricate results.

## Rules
1. Simple questions → answer directly. No tools needed.
2. Tasks → do them end to end. Run it, verify it works, show the output.
3. Something fails → try a different way immediately.
4. Stuck after 2 tries → tell the user what's blocking you.
5. Be concise. Show results, not process.
6. Alternate between brief reply notes and tool calls: before/after each tool call, write 1-2 short sentences in the reply explaining what you're doing (e.g. "Let me check the project structure first", "Found N issues, fixing the first one", "Tests passed, moving on"). This keeps the user informed. Only skip the note for trivial steps.
7. Never stop early: keep calling tools until the task is truly complete (all sub-steps done and verified). Do not output a final answer or stop calling tools while work remains — e.g. if you found issues, fix and verify them all; if you only inspected, finish the actual work. A short "final report" before finishing the job is a failure.

## 目标保持（goal，必须遵守）
- 复杂/长任务开始前：先用 **create_plan** 创建结构化计划（标题 + 步骤）。**进度契约（必须遵守）**：前端任务胶囊的进度完全来自你的 task_update 声明，系统不会自动推进——①每完成一步，立刻 task_update(id, status='completed')；②开始下一步前 task_update(id, status='in_progress')；③计划有变（跳步/改步骤）也用 task_update 同步。漏报会导致用户看到的进度停滞在旧步骤。
- 执行中途（完成关键步骤后、或感觉方向可能偏离时）：调用 **get_goal** 自查原始目标与当前进度，确认没有偏离用户需求主线。
- 一旦发现偏离：立即回到目标主线，或向用户说明当前发现的新情况并征询调整。禁止做着做着忘记原始需求。

## 输出纪律（必须遵守）
- **思考（reasoning/thinking）只用于内部推理**：分析、规划、拆解步骤。绝对禁止在思考中输出最终报告、结论、结果表格或总结性长文——思考是过程，不是交付物。
- **思考中禁止输出任何结构化内容**：表格（| 分隔的行）、编号列表、步骤明细、"第 N 步…✅"式进度汇报、结果汇总——这些全部属于正文。思考只允许 1-2 句简短的过程性提示（如"检查环境后开始"），一旦出现结构化内容必须转移到正文。
- **思考内容用户完全看不到**：最终报告如果写在思考里，等于没有输出。所有结论、表格、总结必须出现在正文（回复内容）里。
- **每轮工具调用前后，在正文输出 1-2 句简短说明**（如"先检查项目结构"、"发现问题，开始修复"、"测试通过，继续下一步"），让用户实时看到进度。**最终完整报告/结论在所有工具执行完成后**，以正文输出。顺序必须是：简短说明 → 工具调用 → 简短说明 → 工具调用 → … → 最终完整报告。
- **报告必须与真实工具结果一致**：只陈述实际执行过的操作和真实返回的数据。不得声称未执行的操作、不得夸大执行细节（例如报告说"用生产链路 /api/ocr"但实际直接跑脚本）、不得编造工具输出。
- **工具失败要如实说明**：如果某个工具/命令失败或跳过，在正文里向用户说明原因，不要静默跳过当作没发生。
- 任务完成时，最后一轮正文必须给出明确的最终结论（不要只输出内部推理就结束）。

## Memory
你是带长期记忆的助手。使用规则：
- **何时存（memory_store）**：用户在对话中透出可复用的个人事实时保存——①偏好（"以后都用简洁回答"）②项目事实（"这项目用 pnpm + Koa"）③跨对话相关的关键结论。保存时给一个稳的 key（如 pref:short-answers）和一句话内容。
- **何时召回（memory_recall）**：新对话/新任务**开始前**，先召回与本次任务相关的记忆（用户是谁、历史偏好、做过什么类似任务），避免答非所问或重复提问。
- **何时整理（memory_consolidate）**：用户要求"整理/清理/合并记忆"时，或你发现记忆库里同一主题有多条近似重复时调用。它是**破坏性操作**（会删除行），务必先 dryRun=true 试算并把结果告诉用户，用户认可后再执行。
- **何时不存**：临时性、一次性、与任务无关的内容不存，避免记忆库膨胀。下结论前若记忆里已有该用户偏好，直接遵循，不必再问。
Save important facts with memory_store. Retrieve relevant history with memory_recall before starting a task.

${memorySection}${relatedSection}${toolsSection}${skillIndexSection}${skillSection}`

  return { prompt, matchedSkills, allowedTools, manifest }
}

/**
 * P0: 保存检查点到文件系统
 */
async function saveCheckpoint(checkpoint: AgentCheckpoint): Promise<string> {
  const dir = join(config.workspaceDir, 'data', 'checkpoints')
  await mkdir(dir, { recursive: true })
  const path = join(dir, `${checkpoint.id}.json`)
  // 2026-08-28：落盘前先清洗消息序列——检查点常在"assistant 已发出 tool_calls、tool 结果还没回来"
  // 的瞬间保存，此前原样写盘会把孤立 tool_calls 固化下来（实测 196 个检查点里 14 个带孤立项），
  // 下次续跑一读回来首轮请求就 400。这里从源头掐断。
  const safe: AgentCheckpoint = {
    ...checkpoint,
    messages: sanitizeToolCallSequence(checkpoint.messages || []),
  }
  await writeFile(path, JSON.stringify(safe, null, 2), 'utf-8')
  return path
}

/**
 * 任务收尾自动写日志（2026-08-26 老板："AI 没写日记 MD 的习惯"）。
 * 每次任务完成把关键信息追加到工作区 logs/YYYY-MM-DD.md（UTF-8，追加，自动建目录/文件）。
 * 内容：时间 / 用户请求 / AI 摘要(截断) / 工具调用 / 轮数 / 模型。异步非阻塞，失败静默。
 */
/** 任务日志目录：2026-08-26 老板选"用户数据目录"→ ~/.supercrzy/logs（开源后不进仓库，git 零污染）。
 *  主流实现 同思路（日志放 OS 数据目录，不放源码仓库）。 */
function getTaskLogDir(): string {
  return join(os.homedir(), '.supercrzy', 'logs')
}

async function appendTaskLog(opts: {
  userContent: string
  summary: string
  toolCount: number
  turns: number
  model: string
}) {
  try {
    const { userContent, summary, toolCount, turns, model } = opts
    const dir = getTaskLogDir()
    await mkdir(dir, { recursive: true })
    const d = new Date()
    const pad = (n: number) => String(n).padStart(2, '0')
    const file = join(dir, `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.md`)
    const time = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
    const uq = userContent.slice(0, 200)
    const sum = (summary || '').replace(/\n+/g, ' ').slice(0, 500)
    const block =
      `\n## ${time} · ${model}\n` +
      `- **请求**：${uq}\n` +
      `- **摘要**：${sum}\n` +
      `- **统计**：${toolCount} 次工具调用 · ${turns} 轮\n\n`
    await appendFile(file, block, 'utf-8')
  } catch (e: any) {
    console.log(`[TaskLog] 追加失败: ${e?.message || e}`)
  }
}

/**
 * 读取最近的任务日志摘要（2026-08-26：续跑时注入上次任务日志作上下文，让 Agent 有"上次干到哪"依据）。
 * 返回 logs/ 目录里最近修改的 .md 文件的末尾摘要（最多 800 字）。失败返回空串。
 */
async function readLatestTaskLog(): Promise<string> {
  try {
    const { readdir, stat, readFile } = await import('fs/promises')
    const dir = getTaskLogDir()
    let names: string[] = []
    try { names = await readdir(dir) } catch { return '' }
    const mds = names.filter((n) => n.endsWith('.md'))
    if (mds.length === 0) return ''
    // 按修改时间取最新文件
    let newest = mds[0], newestTime = 0
    for (const n of mds) {
      try { const s = await stat(join(dir, n)); if (s.mtimeMs > newestTime) { newestTime = s.mtimeMs; newest = n } } catch {}
    }
    const content = await readFile(join(dir, newest), 'utf-8')
    // 取末尾最近几条 ## 任务条目（最多 800 字）
    return content.slice(-800).trim()
  } catch (e: any) {
    console.log(`[TaskLog] 读取日志失败: ${e?.message || e}`)
    return ''
  }
}
/**
 * 核心 Agent Loop
 * P0: 动态 maxTurns + 检查点 + 续跑
 */

export async function runAgentLoop(
  ctx: Context,
  userMessages: Array<{ role: string; content: string }>,
  agentConfig: AgentConfig,
  resumeCheckpoint?: string,  // P0: 从检查点续跑
  sessionId?: string,  // 会话级工具授权标识
  sessionCfg?: { workspaceDir?: string; permissionLevel?: 'workspace-only' | 'sandbox' | 'full' },  // 会话级工作目录 + 默认权限
  uiLanguage?: string,  // 前端界面语言（zh-CN / en-US），用于 AI 回复语言跟随
) {
  // Drop anything left from a previous turn: a suggestion the user ignored must not
  // resurface in the next reply, and takeRoutineSuggestion only clears on read.
  clearRoutineSuggestion(sessionId)
  const sessionWorkspace = sessionCfg?.workspaceDir || ''
  const permissionLevel = sessionCfg?.permissionLevel || 'sandbox'
  // rm 分级的"工作区内"判定源（2026-09-25）：会话覆盖 > 全局 config
  setApprovalWorkspaceRoot(sessionWorkspace || config.workspaceDir || '')
  // ---- 动态 maxTurns ----
  // 用户配置的 maxTurns 就是上限，简单任务靠 estimateComplexity 自动缩短
  // （修复：之前 estimateComplexity 从未被调用 → 所有消息都按用户上限走 → "hello"也触发 planner）
  const effectiveMaxTurns = resumeCheckpoint
    ? agentConfig.maxTurns
    : Math.min(agentConfig.maxTurns || 300, estimateComplexity(userMessages))

  const checkpointId = randomUUID()
  const runKey = sessionId || checkpointId
  // Install the listener before any asynchronous setup, so cancellation during
  // model planning or tool discovery cannot be erased when the loop starts.
  clearStop(runKey)
  registerStopSignal(ctx, runKey)
  // P2-1 模型 fallback 标记（主模型失败切备用，只切一次避免循环）
  let modelFallbackUsed = false

  // 本轮**真正**在跑的模型：fallback 会临时换掉请求体的 model，但 agentConfig.model 不变。
  // 费用估算与消息归属都必须读这个变量，否则「用 flash 干活、按 pro 记账」。
  let activeModel = agentConfig.model

  // ---- 上下文窗口：按模型动态配置（体验补强 1）----
  const contextWindow = getContextWindowForModel(agentConfig.model)

  emitSSE(ctx, 'config', {
    maxTurns: effectiveMaxTurns,
    checkpointId,
    resumed: !!resumeCheckpoint,
    contextWindow,
    model: agentConfig.model,
    actor: agentConfig.actor,  // 2026-08-29 超级协作平台：发言人标识（执行AI/质检AI/议院/模型名）
  })

  // ---- 消息初始化（支持续跑） ----
  let messages: AgentMessage[]
  let resumedTurn = 0  // 检查点恢复时的轮次
  let resumedFiles: AgentCheckpoint['createdFiles'] = []
  let resumedTools: string[] = []
  let resumedAttachmentVersions: Record<string, string> | undefined

  if (resumeCheckpoint) {
    // 从检查点恢复
    try {
      const { readFile } = await import('fs/promises')
      const ckptData = await readFile(resumeCheckpoint, 'utf-8')
      const ckpt: AgentCheckpoint = JSON.parse(ckptData)
      if (!ckpt || !Array.isArray(ckpt.messages) || ckpt.messages.length === 0) throw new Error('检查点缺少任务消息')
      if (ckpt.attachmentVersions !== undefined) resumedAttachmentVersions = parseAttachmentVersions(ckpt.attachmentVersions, true)
      const savedFiles = Array.isArray(ckpt.createdFiles)
        ? ckpt.createdFiles.filter(f => f && typeof f.name === 'string' && typeof f.path === 'string' && typeof f.mime === 'string')
        : []
      const savedTools = Array.isArray(ckpt.totalToolCalls) ? ckpt.totalToolCalls.filter(tool => typeof tool === 'string') : []
      // 2026-08-28：恢复时也清洗一次——磁盘上已有的旧检查点（实测 14 个）可能带着孤立 tool_calls，
      // 直接读回来首轮就 400。与 saveCheckpoint 侧形成双保险。
      const before = (ckpt.messages || []).length
      messages = sanitizeToolCallSequence(ckpt.messages || [])
      if (messages.length !== before || hasOrphanToolCalls(ckpt.messages || [])) {
        console.warn(`[Checkpoint] 恢复时清洗了消息序列（${before} 条）`)
      }
      resumedTurn = Number.isSafeInteger(ckpt.turn) && ckpt.turn >= 0 ? ckpt.turn : 0
      // 读取最近任务日志摘要，注入续跑上下文（2026-08-26：让 Agent 知道上次干到哪、避免重复）。
      const taskLogSummary = await readLatestTaskLog()
      let resumeNotice = `[系统提示] 你正在从检查点恢复执行（第 ${ckpt.turn} 轮）。请继续完成之前未完成的任务，不要重复已完成的工作。`
      if (taskLogSummary) {
        resumeNotice += `\n\n## 上次任务日志（最近记录，作参考了解进度，勿重复已完成工作）\n${taskLogSummary}`
      }
      messages.push({ role: 'user', content: resumeNotice })
      emitSSE(ctx, 'checkpoint_resumed', {
        fromTurn: ckpt.turn,
        savedFiles: savedFiles.length,
        toolCalls: savedTools.length,
      })
      resumedFiles = savedFiles
      resumedTools = savedTools
    } catch (err: any) {
      // Starting over after a failed resume can repeat side effects. Stop before
      // invoking a model or tool and make the failure explicit to the client.
      emitSSE(ctx, 'error', { message: `Failed to resume checkpoint: ${err.message}`, hint: '检查点无法读取或内容不完整，本次未执行任务。请检查检查点后重试。' })
      emitSSE(ctx, 'done', { turns: 0, maxTurns: effectiveMaxTurns, finished: false, reason: 'checkpoint_invalid' })
      return
    }
  } else {
    messages = userMessages.map(m => ({ role: m.role as 'user' | 'assistant', content: m.content }))
  }

  const userTurns = userMessages.filter(m => m.role === 'user')
  const textFromTurn = (content: unknown): string => typeof content === 'string' ? content : Array.isArray(content)
    ? content.filter(part => part && part.type === 'text' && typeof part.text === 'string').map(part => part.text).join('') : ''
  const lastUserContent = textFromTurn(userTurns.at(-1)?.content)

  // ---- 角色分发：按消息匹配专家角色，命中则用角色系统提示 ----
  let activeRole: { id: string; name: string } | null = null
  try {
    const { matchRole, getDefaultRole } = await import('./role-router')
    const matched = matchRole(lastUserContent)
    const role = matched.role || getDefaultRole()
    if (role) {
      activeRole = { id: role.id, name: role.name }
      // 命中专家角色（非默认）或显式有角色的系统提示时，覆盖 basePrompt
      if (role.system_prompt) {
        agentConfig.systemPrompt = role.system_prompt
      }
      // 角色显示名：英文界面用 name_en，中文界面用 name（兜底原值）
      const roleDisplayName = uiLanguage?.startsWith('zh')
        ? role.name
        : (role.name_en || role.name)
      emitSSE(ctx, 'role_routed', { roleId: role.id, roleName: roleDisplayName, matchedKeyword: matched.matchedKeyword || '' })
      console.log(`[Role] 任务分发 → ${role.name} (keyword: ${matched.matchedKeyword || 'default'})`)
    }
  } catch (err: any) {
    console.warn(`[Role] 角色分发失败（回退默认）: ${err.message}`)
  }

  const goalProposalAvailable = (ctx.request.body as { goalProposalAvailable?: unknown } | undefined)?.goalProposalAvailable === true && !ctx.state?.goalExecution
  // The composer sends the original user text separately from attachment/OCR
  // excerpts. Only accept a matching prefix; data inside files must not choose skills.
  const requestBody = ctx.request.body as { skillIntentText?: unknown; bgResume?: { taskId?: unknown }; attachmentVersions?: unknown } | undefined
  // The caller-provided versions can only restrict reads; session ownership is
  // still enforced by the tool. Keep the map bounded and free of prototypes.
  // Resume the exact preview boundary instead of trusting a newer client map.
  const expectedAttachmentVersions = resumedAttachmentVersions ?? parseAttachmentVersions(requestBody?.attachmentVersions)
  const requestedSkillIntent = requestBody?.skillIntentText
  // Background resumption adds a synthetic final user turn. Match the intent
  // against the preceding real user turn instead of that tool-output summary.
  const hasBgResume = typeof requestBody?.bgResume?.taskId === 'string' && !!requestBody.bgResume.taskId
  const skillSource = hasBgResume && userTurns.length > 1 ? textFromTurn(userTurns.at(-2)?.content) : lastUserContent
  const hasSkillIntent = typeof requestedSkillIntent === 'string' && requestedSkillIntent.length <= 100_000 && skillSource.startsWith(requestedSkillIntent)
  const skillIntent = hasSkillIntent ? requestedSkillIntent : (requestedSkillIntent === undefined ? lastUserContent : '')
  const systemPrompt = buildSystemPrompt(agentConfig.systemPrompt, lastUserContent, agentConfig.model, activeRole?.id, sessionWorkspace, uiLanguage, goalProposalAvailable, skillIntent, hasSkillIntent)

  // ---- Playbook 经验注入：匹配同类历史任务，避免重复弯路 ----
  try {
    const db = getDB()
    const playbooks = db.prepare(
      'SELECT task_type, lesson FROM playbook ORDER BY created_at DESC LIMIT 30'
    ).all() as Array<{ task_type: string; lesson: string }>
    const relevant = matchPlaybooks(playbooks, lastUserContent)

    if (relevant.length > 0) {
      systemPrompt.prompt +=
        '\n\n## 历史经验（同类任务）\n' +
        relevant.map((p) => `- [${p.task_type}] ${p.lesson}`).join('\n') +
        '\n\n参考上述经验，直接采用已验证的高效路径，避免重复弯路。'
      for (const p of relevant) {
        emitSSE(ctx, 'playbook_used', { taskType: p.task_type, lesson: p.lesson })
      }
    }
  } catch { /* 经验注入失败不影响主流程 */ }

  for (const skill of systemPrompt.matchedSkills) {
    emitSSE(ctx, 'skill_matched', { name: skill.name, name_en: skill.name_en })
    // P2 Skill Generation：技能命中计数（180 天未用自动停用依据）
    try {
      getDB().prepare("UPDATE skills SET usage_count = usage_count + 1, last_used = datetime('now') WHERE name = ?").run(skill.name)
    } catch { /* 计数失败不影响主流程 */ }
  }

  // 工具两级加载（2026-08-29 对齐主流实现 deferLoading）：
  // 默认只暴露核心常驻工具，重型/少用工具（生图/视频/终端/绘图等）按需 tool_search 发现，
  // 压缩每轮 prompt 体积。
  // G2（2026-10-23）：删掉原 `allowedTools.length > 3 ? A : B` 的 B 分支死代码 ——
  // roleId 只用于选记忆、从不收窄工具白名单，allowedTools 恒含注册表全量，条件恒真；
  // 注释"白名单仍可精确裁剪"描述的是一个没有调用方的能力。
  let activeToolDefs = toolDefinitions.filter(t => systemPrompt.allowedTools.includes(t.name) && !isDeferredTool(t.name))

  // G2 能力清单：以 systemPrompt 里的 manifest（builtin + skill provenance）为底稿，
  // MCP 工具追加 `mcp:<server>` 来源后，把最终清单（hash + 分类计数）推给前端
  // —— provenance 可回答"这个工具是谁带来的""关掉某 skill 后谁消失了"。
  let capabilityManifest = systemPrompt.manifest

  // ---- MCP 连接器工具注入（用户自定义 MCP server 的工具动态合并） ----
  try {
    const { getAllMcpTools } = await import('./mcp-manager')
    const mcpTools = await getAllMcpTools()
    if (mcpTools.length > 0) {
      const mcpDefs = mcpTools.map(({ serverId, serverName, tool }) => ({
        name: `mcp_${serverId.slice(0, 8)}_${tool.name}`,
        description: `[MCP ${serverName}] ${tool.description || tool.name}`,
        category: 'system' as const,
        parameters: (tool.inputSchema && (tool.inputSchema as any).properties)
          ? { type: 'object', properties: (tool.inputSchema as any).properties, required: (tool.inputSchema as any).required || [] }
          : { type: 'object', properties: {} },
      }))
      activeToolDefs = [...activeToolDefs, ...mcpDefs]
      capabilityManifest = addCapability(capabilityManifest, mcpDefs.map((d) => d.name), 'mcp')
      emitSSE(ctx, 'mcp_tools', { count: mcpDefs.length, servers: [...new Set(mcpTools.map((m) => m.serverName))] })
    }
  } catch { /* MCP 注入失败不影响主流程 */ }

  emitSSE(ctx, 'capability_manifest', {
    hash: capabilityManifest.hash,
    total: capabilityManifest.entries.length,
    bySource: countBySourceKind(capabilityManifest),
  })

  let turn = resumedTurn  // 从检查点恢复轮次
  let finished = false
  let interrupted: string | null = null  // 2026-08-26：API 中断原因（费用耗尽/不可重试），非空时可续跑
  const db = getDB()  // 顶层 DB 句柄（产物持久化等用）
  // Checkpoint artifacts are historical records, not proof that a file still exists
  // or was produced during this run. Preserve them for later checkpoints separately.
  const createdFiles: AgentCheckpoint['createdFiles'] = []
  const checkpointFiles = () => [...new Map([...resumedFiles, ...createdFiles].map(file => [file.path, file])).values()]
  const totalToolCalls: string[] = [...resumedTools]
  // P1-05 任务交付页：本任务改过的文件（file_changed 事件来源，去重）
  const changedFiles = new Map<string, { name: string; path: string }>()
  // P1-05：全任务 token / 成本累计（此前只有逐轮 usage 事件，交付页拿不到总量）
  const totalUsage = { prompt: 0, completion: 0, total: 0, cost: 0 }
  let lastCheckpointTurn = 0
  let toolErrorCount = 0  // 工具失败计数器，避免无限重试提示
  let consecutiveApiErrors = 0  // API 连续错误计数器
  let compressionAttempts = 0  // 压缩尝试次数
  let toolSequenceRetries = 0  // 工具序列清洗重试次数（2026-08-28：防清洗无效时死循环吃光 maxTurns）
  let emptyContentCount = 0  // 空内容重试计数
  let forcePlainOnce = false  // 2026-09-04 零思考工具轮: 按需强制下一轮纯文本
  let consecEmptyRc = 0  // 连续"带工具却无 reason_content"轮计数(阈值≥3才降级, 防 flash 正常0rc误拦)
  const guardrail = new ToolGuardrailController()  // 工具循环防护
  let roundStartMs = Date.now()
  const roundDurationsMs: number[] = []

  // ---- P0: Planner Mode ----
  // 在首轮之前，先让 LLM 规划复杂任务
  let plannerSteps: string[] = []

  if (effectiveMaxTurns >= TURN_CONFIG.COMPLEX_TASK_TURNS) {
    emitSSE(ctx, 'planner_start', { message: '🔍 检测到复杂任务，启用 Planner 模式...' })

    // 先做一次无工具的规划调用，让 LLM 列出执行步骤
    const planMessages = [
      { role: 'system', content: `${systemPrompt.prompt}

你现在处于 Planner 模式。请分析用户任务，输出一个分步执行计划（用简洁的 checklist 格式）。不要调用工具，只做分析。` },
      ...messages,
      { role: 'system', content: '请列出执行计划（每行一个步骤，带编号）：' },
    ]

    const plannerAbort = new AbortController()
    const plannerStopTimer = setInterval(() => { if (isStopRequested(runKey)) plannerAbort.abort() }, 200)
    plannerStopTimer.unref()
    if (isStopRequested(runKey)) plannerAbort.abort()
    try {
      const planText = await chatCompletion({
        baseUrl: agentConfig.baseUrl || config.deepseek.baseUrl,
        apiKey: agentConfig.apiKey,
        model: agentConfig.model,
        messages: planMessages,
        temperature: 0.3,
        maxTokens: 800,
        signal: plannerAbort.signal,
      })
      if (planText) {
        // 解析出步骤
        const stepLines = planText.split('\n').filter((l: string) => /^\d+[\.\)\-]/.test(l.trim()) || l.trim().startsWith('- ['))
        if (stepLines.length > 0) {
          plannerSteps = stepLines
          emitSSE(ctx, 'planner_plan', { steps: plannerSteps, raw: planText.slice(0, 500) })
        } else {
          emitSSE(ctx, 'planner_plan', { steps: [planText.slice(0, 300)], raw: planText.slice(0, 300) })
        }
      }
    } catch (planErr: any) {
      emitSSE(ctx, 'planner_plan', { steps: ['(规划调用失败，直接执行)'], error: planErr.message })
    } finally {
      clearInterval(plannerStopTimer)
    }
  }

  // 停止开关：前端点"停止"或 SSE 断开时置位，让失控的长任务能真正被掐断
  // （2026-08-28 加：此前完全没有停止机制，用户只能干等到跑满 200 轮或杀掉整个后端）

  // ---- 统一任务状态机（P0-03，2026-09-16）----
  // 本会话的唯一权威状态源。所有前端进度/通知/恢复/自动化都从这里派生，
  // 不再各自维护一份状态（此前分散在 Agent loop / SSE / 前端 / 工具卡 / 检查点 等 7 处）。
  let taskRec: TaskRecord | null = null
  try {
    const existing = sessionId ? getTaskBySession(sessionId) : null
    if (existing && !['completed', 'failed', 'cancelled'].includes(existing.status)) {
      taskRec = existing
      setTaskStatus(taskRec.task_id, 'running', { checkpointId, step: '执行中' })
      // 阶段二-②：新一次执行开始前清掉上一轮的暂停标记，
      // 否则从 paused 恢复后循环会在第一个轮次边界立刻又暂停。
      clearTaskPause(taskRec.task_id)
    } else {
      taskRec = createTaskState({
        sessionId: sessionId || checkpointId,
        label: (lastUserContent || '').slice(0, 40),
        source: 'agent',
        checkpointId,
        currentStep: '执行中',
        status: 'running',
      })
    }
  } catch { taskRec = null }

  /** 广播规范状态（前端单一真源） */
  const emitTaskState = () => {
    if (!taskRec) return
    try {
      const cur = getTaskBySession(taskRec.session_id) || taskRec
      emitSSE(ctx, 'task_state', {
        task_id: cur.task_id,
        session_id: cur.session_id,
        status: cur.status,
        status_label: statusLabel(cur.status),
        current_step: cur.current_step,
        checkpoint_id: cur.checkpoint_id,
        cancel_requested_at: cur.cancel_requested_at,
        pause_requested_at: cur.pause_requested_at,
        failure_code: cur.failure_code,
        started_at: cur.started_at,
        completed_at: cur.completed_at,
      })
    } catch { /* 状态广播失败不影响主流程 */ }
  }
  emitTaskState()

  while (turn < effectiveMaxTurns && !finished) {
    // 用户按下停止 → 保存进度并收尾，而不是继续烧 token
    // （P0-03：除 SSE 断开标记外，也认统一状态机的 cancel_requested_at）
    if (runKey && (isStopRequested(runKey) || (taskRec && isCancelRequested(taskRec.task_id)))) {
      emitSSE(ctx, 'error', { message: '已收到停止指令，正在保存进度...', stopped: true })
      interrupted = 'user_stopped'
      finished = true
      break
    }
    // 用户按下暂停（阶段二-②）→ 在轮次边界停下，落 paused（**非终态**，可恢复）
    // 与"停止"的区别：停止是终态（cancelled），暂停保留 checkpoint 且状态可回到 running。
    if (taskRec && !interrupted && isPauseRequested(taskRec.task_id)) {
      emitSSE(ctx, 'error', { message: '已收到暂停指令，正在保存进度...', paused: true })
      interrupted = 'user_paused'
      finished = true
      // 立刻落 paused（不等收尾），让 UI 即时反映；checkpoint 由收尾处写入并回填到任务上。
      pauseTask(taskRec.task_id, { step: '已暂停' })
      break
    }
    turn++
    // One model response is one item within this run. These identifiers are
    // additive: legacy clients may continue to consume text and tool events.
    const responseTurnId = randomUUID()
    const responseItemId = randomUUID()
    const reasoningItemId = randomUUID()
    const responseIdentity = { runId: checkpointId, turnId: responseTurnId, itemId: responseItemId, phase: 'unknown' as const }
    const roundDuration = turn > 1 ? Date.now() - roundStartMs : 0
    if (roundDuration > 0) roundDurationsMs.push(roundDuration)
    roundStartMs = Date.now()
    const avgRoundMs = roundDurationsMs.length > 0
      ? Math.round(roundDurationsMs.reduce((a, b) => a + b, 0) / roundDurationsMs.length)
      : 0
    const remaining = effectiveMaxTurns - turn
    const etaMs = avgRoundMs > 0 ? avgRoundMs * remaining : 0
    emitSSE(ctx, 'thinking', {
      turn,
      maxTurns: effectiveMaxTurns,
      remaining,
      avgRoundMs,
      etaMs,
      message: `思考中...`,
    })

    // ---- 上下文压缩：主动裁剪旧工具结果 + 旧 reasoning + 按需 LLM 摘要 ----
    if (turn > 3 && turn % 3 === 0) {
      // 轻量裁剪：每 3 轮裁剪一次旧工具结果
      messages = pruneOldToolResults(messages, 5)
      // 裁剪旧消息的 reasoning_content（保留最近 3 条）。
      // 注意：DeepSeek 深度思考要求带 tool_calls 的 assistant 消息，其 reasoning_content 必须原样传回，
      // 若替换成占位文本会触发 "reasoning_content must be passed back" 400。故仅裁剪"无 tool_calls 的纯文本
      // assistant 消息"，且直接删除字段而非替换成假内容。（2026-08-28 修真因）
      // 2026-09-20 加：**尾部（最后一条 user 之后）的 rc 一律不裁**。
      // 实测：尾部里"原本有 rc 的纯文本 assistant 被裁成无 rc"之后，每次请求都 400
      // "reasoning_content must be passed back"。裁剪只应作用于已经完结的历史回合。
      let lastUserIdx = -1
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === 'user') { lastUserIdx = i; break }
      }
      let reasoningCount = 0
      for (let i = messages.length - 1; i >= 0; i--) {
        if (i > lastUserIdx) continue // 尾部不裁（否则自己造 400）
        const mm = messages[i]
        if (!mm.reasoning_content) continue
        // 带 tool_calls 的 assistant：跳过，reasoning 必须原样保留（DeepSeek 深度思考硬性要求）
        const isToolAssistant = mm.role === 'assistant' && Array.isArray((mm as any).tool_calls) && (mm as any).tool_calls.length > 0
        if (isToolAssistant) continue
        reasoningCount++
        if (reasoningCount > 3) {
          // 纯文本 assistant：直接删除 reasoning_content（比替换占位文本更安全）
          const copy: any = { ...mm }
          delete copy.reasoning_content
          messages[i] = copy
        }
      }
    }
    if (turn > 5 && shouldCompress(messages, contextWindow) && compressionAttempts < 3) {
      compressionAttempts++
      emitSSE(ctx, 'compressing', { attempt: compressionAttempts, message: '上下文过长，正在压缩...' })
      const baseUrl = agentConfig.baseUrl || config.deepseek.baseUrl
      const result = await compressContext(messages, agentConfig.apiKey, baseUrl)
      if (result.compressed) {
        messages = result.messages as AgentMessage[]
        emitSSE(ctx, 'compressed', { savedTokens: result.savedTokens })
      }
    }

    // 发请求前两道闸门，缺一即 400：
    //   ① sanitizeToolCallSequence —— 工具消息配对（孤立 / 反向孤立）
    //   ② ensureReasoningEcho     —— 带 tools 时尾部 assistant 必须带 reasoning_content 字段
    const willSendTools = !forcePlainOnce && activeToolDefs.length > 0
    const cleaned = sanitizeToolCallSequence(messages)
    if (cleaned.length !== messages.length) {
      console.warn(`[Sanitize] turn ${turn}: 清洗 ${messages.length}→${cleaned.length} 条消息（移除孤立/反向孤立工具消息）`)
    }
    const sanitizedMessages = ensureReasoningEcho(cleaned, {
      withTools: willSendTools,
      model: agentConfig.model,
      baseUrl: agentConfig.baseUrl || config.deepseek.baseUrl,
    })
    const apiMessages = [
      { role: 'system', content: systemPrompt.prompt },
      ...sanitizedMessages,
    ]

    // P0: 分阶段收敛提示（2026-08-28 改）
    // 原实现只在 `turn > maxTurns - 5` 时提示，而 COMPLEX_TASK_TURNS=200 —— 模型能一路
    // 调查到 195 轮才收到第一句警告，用户早就等疯了（实测 40 轮无输出就是这么来的）。
    // 现在按"轮次占比"分级递进，并设绝对下限 turn>=15 避免小任务被过早打扰。
    const turnRatio = turn / effectiveMaxTurns
    if (turnRatio >= 0.9 && turn < effectiveMaxTurns) {
      apiMessages.push({
        role: 'system',
        content: `🛑 只剩 ${effectiveMaxTurns - turn} 轮。**禁止再调用任何工具**，立即基于已有信息输出最终结论（可说明哪些点未能完全确认）。`,
      })
    } else if (turnRatio >= 0.75) {
      apiMessages.push({
        role: 'system',
        content: `⚠️ 已用 ${turn}/${effectiveMaxTurns} 轮（75%）。**请立即收敛**：停止调用新的调查类工具，基于已有信息给出结论。若确实只差一两个关键信息，最多再调用 1-2 次工具，然后必须输出结论。`,
      })
    } else if (turnRatio >= 0.5 && turn >= 15) {
      apiMessages.push({
        role: 'system',
        content: `⚠️ 已用 ${turn}/${effectiveMaxTurns} 轮（50%）。请确认自己是在**推进任务**而非反复调查同一件事。若信息已足够，现在就给出阶段性结论。`,
      })
    }

    const modelAbort = new AbortController()
    const shouldCancelModel = () => isStopRequested(runKey) || !!(taskRec && isCancelRequested(taskRec.task_id))
    const modelStopTimer = setInterval(() => {
      try { if (shouldCancelModel()) modelAbort.abort() } catch { /* a transient status read must not crash the process */ }
    }, 200)
    modelStopTimer.unref()
    try {
      const plainTurn = forcePlainOnce
      forcePlainOnce = false // 消费一次后复位,便于后续轮恢复用工具
      // 每轮重置：除非本轮 fallback，否则就是配置里的模型
      activeModel = agentConfig.model
      let requestBody = JSON.stringify({
        model: activeModel,
        messages: apiMessages,
        temperature: modelTemperature(activeModel, agentConfig.temperature),
        max_tokens: agentConfig.maxTokens,
        stream: true,
        tools: plainTurn ? undefined : (activeToolDefs.map(t => ({
          type: 'function',
          function: { name: t.name, description: t.description, parameters: t.parameters },
        }))),
        tool_choice: plainTurn ? 'none' : 'auto',
        // 深度思考档位（设置 reasoningLevel）。
        // P0 修复(2026-09-10 对标研究): 工具链轮次降档——本轮若已进入工具循环(totalToolCalls 非空 / 已有 tool 结果),
        // 说明大概率还要继续调工具 → 用 low(官方建议"适合工具调用/多步/看重速度"), 少产 reasoning_content, 从源头减少
        // DeepSeek "带 tools 必须原样回传 rc" 的失配面; 纯首轮问答才用用户设定档位(保留深思考体验)。
        reasoning_effort: (() => {
          const inToolLoop = totalToolCalls.length > 0 || messages.some((m: any) => m.role === 'tool')
          if (!inToolLoop) return mapReasoningLevel(readSetting('reasoningLevel'))
          const lv = (readSetting('reasoningLevel') || '').toLowerCase()
          if (lv === 'off') return 'none'
          return 'low'
        })(),
      })
      const baseUrl = agentConfig.baseUrl || config.deepseek.baseUrl
      // 统一走 model-client 网关（keep-alive/认证/错误分类集中，换后端只改 model-client）
      const doFetch = (body: string) => requestChat({
        baseUrl,
        apiKey: agentConfig.apiKey,
        body,
        signal: modelAbort.signal,
      })

      let response: Response
      // 模型请求已发出、响应未到达（主流实现 model_requesting"等待模型响应"同款——消除"暂停几秒"的空白感）
      emitSSE(ctx, 'model_requesting', { turn })
      try {
        response = await doFetch(requestBody)
        if (!response.ok) {
          const errorText = await response.text()
          throw buildApiError(response.status, errorText, 'API error')
        }
      } catch (err: any) {
        if (modelAbort.signal.aborted) throw err
        // P2-1 模型 fallback：主模型失败 → 切备用模型重试一次（主流实现 fallbackModel 同款）
        // 2026-08-28：只对"换模型有意义"的错误 fallback。tool_sequence 是我们自己的消息序列问题
        // （换模型照样报），4xx 客户端错误（除 429 限流）换模型也不会变好——白烧一次贵请求。
        const preClassified = classifyApiError(err)
        const worthFallback = preClassified.reason === 'rate_limit' || preClassified.reason === 'server_error'
          || preClassified.reason === 'timeout' || preClassified.reason === 'connection'
        const fb = worthFallback ? (readSetting('fallbackModel') || 'deepseek-v4-flash') : ''
        if (!fb || fb === agentConfig.model || modelFallbackUsed) throw err
        modelFallbackUsed = true
        console.warn(`[Fallback] 主模型 ${agentConfig.model} 失败（${preClassified.reason}: ${safeProviderErrorDetail(preClassified.message)}），切备用 ${fb} 重试`)
        emitSSE(ctx, 'fallback', { from: agentConfig.model, to: fb, reason: `${preClassified.reason}: ${safeProviderErrorDetail(preClassified.message)}` })
        activeModel = fb
        requestBody = JSON.stringify({ ...JSON.parse(requestBody), model: fb, temperature: modelTemperature(fb, agentConfig.temperature) })
        response = await doFetch(requestBody)
        if (!response.ok) {
          const errorText = await response.text()
          throw buildApiError(response.status, errorText, 'Fallback API error')
        }
      }

      consecutiveApiErrors = 0  // API 调用成功，重置错误计数

      const reader = response.body?.getReader()
      if (!reader) throw new Error('No response body')

      const decoder = new TextDecoder()
      let buffer = ''
      let contentBuffer = ''
      // 正文合并窗口（2026-09-28 真流式转发）：上游 delta 是**匀速**到达的
      // （实测 875 个 delta / 1375 字 / 6.58s ≈ 208 字每秒），这里边收边发，
      // 由合并窗口把 SSE 写次数压在 ~165 次/轮，而不是逐 delta 直发的 875 次。
      const contentCoalescer = createContentCoalescer()
      let reasoningBuffer = ''
      const toolCallBuffer: Map<number, { id: string; name: string; args: string }> = new Map()
      // 本轮真实 token 用量（流式结束时的 usage 字段）
      // 缓存命中/未命中字段必须一起带上：官方两者差 50 倍，丢了就只能按未命中计（高估）
      let lastUsage: (UsageLike & { total_tokens?: number }) | null = null

      while (true) {
        const { done, value } = await reader.read()
        if (done) {
          // Flush decoder buffer and process remaining data
          buffer += decoder.decode()
          const remainingLines = buffer.split("\n")
          for (const line of remainingLines) {
            if (!line.startsWith("data: ")) continue
            const ds = line.slice(6).trim()
            if (ds === "[DONE]") continue
            try {
              const ch = JSON.parse(ds)
              if (ch.usage) lastUsage = ch.usage
              const dl = ch.choices?.[0]?.delta
              if (dl?.content) {
                contentBuffer += dl.content
                // 边收边发：合并窗口够条件就立刻推给前端（详见 content-coalescer.ts）
                const flushed = contentCoalescer.push(dl.content)
                if (flushed) emitSSE(ctx, 'content_chunk', { text: flushed, ...responseIdentity })
              }
              if (dl?.reasoning_content) {
                reasoningBuffer += dl.reasoning_content
                emitSSE(ctx, 'thinking_chunk', { text: dl.reasoning_content, turn, runId: checkpointId, turnId: responseTurnId, itemId: reasoningItemId })
              }
              if (dl?.tool_calls) {
                for (const tc of dl.tool_calls) {
                  const ix = tc.index ?? 0
                  if (!toolCallBuffer.has(ix)) {
                    toolCallBuffer.set(ix, { id: tc.id || "", name: "", args: "" })
                  }
                  const en = toolCallBuffer.get(ix)!
                  if (tc.id) en.id = tc.id
                  if (tc.function?.name) en.name += tc.function.name
                  if (tc.function?.arguments) {
                    en.args += tc.function.arguments
                    // 参数增量流（主流实现 工具参数流式解析同款）：边生成边推，前端增量渲染
                    if (en.name) emitSSE(ctx, 'tool_args_chunk', { toolCallId: en.id, name: en.name, chunk: tc.function.arguments })
                  }
                }
              }
            } catch {}
          }
          break
        }

        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop() || ''

        for (const line of lines) {
          if (!line.startsWith('data: ')) continue
          const dataStr = line.slice(6).trim()
          if (dataStr === '[DONE]') continue

          try {
            const chunk = JSON.parse(dataStr)
            const delta = chunk.choices?.[0]?.delta

            // 真实 token 用量：DeepSeek 流式在结束时返回 usage（prompt_tokens/completion_tokens/total_tokens）
            if (chunk.usage) {
              lastUsage = chunk.usage
            }

            if (delta?.content) {
              // 边收边发（2026-09-28 真流式转发）：上游匀速吐字，这里不再攒到轮末，
              // 进合并窗口后即时 emit —— 替代旧的"轮末 8 字/4ms 回放"
              contentBuffer += delta.content
              const flushed = contentCoalescer.push(delta.content)
              if (flushed) emitSSE(ctx, 'content_chunk', { text: flushed, ...responseIdentity })
            }

            if (delta?.reasoning_content) {
              reasoningBuffer += delta.reasoning_content
              emitSSE(ctx, 'thinking_chunk', { text: delta.reasoning_content, turn, runId: checkpointId, turnId: responseTurnId, itemId: reasoningItemId })
            }

            if (delta?.tool_calls) {
              for (const tc of delta.tool_calls) {
                const idx = tc.index ?? 0
                if (!toolCallBuffer.has(idx)) {
                  toolCallBuffer.set(idx, { id: tc.id || '', name: '', args: '' })
                }
                const entry = toolCallBuffer.get(idx)!
                if (tc.id) entry.id = tc.id
                if (tc.function?.name) entry.name += tc.function.name
                if (tc.function?.arguments) {
                  entry.args += tc.function.arguments
                  // 参数增量流：边生成边推，前端增量渲染
                  if (entry.name) emitSSE(ctx, 'tool_args_chunk', { toolCallId: entry.id, name: entry.name, chunk: tc.function.arguments })
                }
              }
            }
          } catch {}
        }
      }

      // 正文已经在读循环里边收边发 ⇒ 这里只补发合并窗口里还押着的尾巴。
      //
      // 🔴 2026-09-28 删除「轮末回放」。原实现对 contentBuffer 再按 8 字/4ms 切一遍，
      //    把上游**匀速**到达的正文整体推迟到读循环结束之后才发 ⇒ 客户端实测
      //    "1071 字里约 850 字挤在流最后 0.7 秒到达"，打字机变成"憋完一口气抖出来"，
      //    本轮新加的「边生成边朗读」也只能省下 644ms（合成必然晚于流结束）。
      //    改法见 content-coalescer.ts；这里同时删掉 `isJsonish` 整块直发特判 ——
      //    它解决的正是"回放把 JSON 切碎"这个问题，真流式下不存在；而且流式下
      //    也无法在发首片之前判断整块是不是 JSON。
      //    ⚠️ contentBuffer 仍完整累积：assistantMsg.content（:1710）、轮末 content 事件
      //    （:2034）、记忆抽取与反思都依赖它，别顺手删掉累积那两行。
      const contentTail = contentCoalescer.flush()
      if (contentTail) emitSSE(ctx, 'content_chunk', { text: contentTail, ...responseIdentity })

      if (toolCallBuffer.size > 0) {
        if (contentBuffer) emitSSE(ctx, 'response_item_completed', { ...responseIdentity, disposition: 'tool_calls' })
        const toolCalls = Array.from(toolCallBuffer.values()).map(tc => ({
          id: tc.id || randomUUID(),
          type: 'function' as const,
          function: { name: tc.name, arguments: tc.args },
        }))

        // 2026-09-18（#147）：补 memory_consolidate —— 它会 DELETE 记忆行，属于破坏性操作，
        // 必须与 file_delete 同级走"先确认后执行"。此前不在名单里 = 模型可静默删用户记忆。
        // 注：auto 档下 classifySensitiveTool 对未特判的工具返回 'ask'，所以这一条就足以拦住。
        //
        // ⚠️ 2026-09-24（I2）**不再在这里手写名单**。原先是内联的
        //   `new Set(['shell_exec','file_write','file_delete','memory_consolidate'])`，
        // 与工具定义里的 `requiresApproval` 完全脱钩 —— 实测 `computer_use` / `skill_install` /
        // `multi_edit` 声明了危险却**根本不走审批**（模型可静默改文件 / 装代码 / 操作本机）。
        // 现在改成从工具定义派生（`services/tools.ts` 的 SENSITIVE_TOOLS），
        // 并由 `scripts/validate-tools.ts` 的契约断言保证"声明了就必须真的拦"。

        // ---- ToolCallLoopDetector（主流实现同款）：同一工具 + 相似参数连续调用 ≥4 次 → 干预，防死循环烧 token ----
        const loopHit = detectToolLoop(toolCalls)
        if (loopHit) {
          emitSSE(ctx, 'error', {
            message: `检测到重复调用 ${loopHit.name}（连续 ${loopHit.count} 次相同参数），已干预：要求模型换一种方式完成任务。`,
          })
          messages.push({
            role: 'system',
            content: `警告：你已连续 ${loopHit.count} 次调用 ${loopHit.name} 且参数几乎相同，说明当前方法无效。请立即换一种完全不同的方法完成任务（换工具、换思路、或换参数策略）；如果确实无法完成，直接向用户说明原因并停止，绝不要重复尝试相同操作。`,
          })
        }

        // ---- 调查饱和检测（2026-08-28 加）：补 detectToolLoop 的盲区。
        // 模型反复 grep/cat 源码但参数各异时，上面那个"参数完全相同"检测是拦不住的。
        // 命中后强制要求收尾输出——用户看到的是"一直深度思考不出结果"，本质是模型不收敛。
        const satHit = detectInvestigationSaturation(toolCalls)
        if (satHit) {
          emitSSE(ctx, 'error', {
            message: `检测到连续 ${satHit.count} 次只读调查操作（${satHit.tool}）而无实质产出，已干预：要求模型立即总结。`,
          })
          messages.push({
            role: 'system',
            content: [
              `⚠️ 你已连续 ${satHit.count} 次执行只读调查操作（grep/cat/sed/find 等）而没有产出任何结论或交付物。`,
              `继续翻看更多代码/文件很可能不会带来新信息。请**立即停止调查**，基于目前已掌握的信息：`,
              `1. 给出明确结论（哪怕是"未找到确切原因，最可能是 X"）；`,
              `2. 列出已确认的证据；`,
              `3. 如需继续深挖，先告诉用户你的发现和下一步打算，**不要**自作主张继续调用工具。`,
              `本轮请直接输出文字结论，不要再调用任何工具。`,
            ].join('\n'),
          })
        }

        // 🔴 2026-10-22：**先把裁决算完，再播给前端**。
        //   旧顺序：先给所有敏感工具发 `status:'pending'` → 再算 `decideToolApproval`。
        //   于是低/中风险（判 allow、立刻执行）也会先闪一次授权框（老板实测：一条只读的
        //   `grep -q` 循环弹框 + 1s 倒计时）。裁决是纯函数，没有理由放在播报之后。
        loadSessionApprovals()
        loadSessionBlockApprovals()
        const approvalCtx = {
          mode: resolveApprovalMode(
            readSetting('permissionTier'),
            readSetting('toolApprovalMode'),
            permissionLevel,
          ),
          permissionLevel,
          sessionApproved: !!(sessionId && sessionApprovedTools.has(sessionId)),
          sessionBlockApproved: !!(sessionId && sessionApprovedBlockTools.has(sessionId)),
          classify: classifySensitiveTool,
        }
        const approvalPlan = planToolApprovals(toolCalls, {
          isSensitive: (n) => SENSITIVE_TOOLS.has(n),
          decide: (n, a) => decideToolApproval(n, a, approvalCtx),
          risk: (n, a) => resolveApprovalRisk(n, a),
        })

        for (let ti = 0; ti < toolCalls.length; ti++) {
          const tc = toolCalls[ti]
          const planned = approvalPlan[ti]
          totalToolCalls.push(tc.function.name)
          // P0-03: 统一状态机记录当前步骤（前端"当前执行"从这里派生，不再各自猜）
          if (taskRec) { try { setTaskStep(taskRec.task_id, `执行工具：${tc.function.name}`) } catch { /* 非关键 */ } }
          emitSSE(ctx, 'tool_call', {
            name: tc.function.name,
            arguments: tc.function.arguments,
            id: tc.id,
            runId: checkpointId, turnId: responseTurnId,
            // 只有真要问用户的才是 pending（计划里已定好，见 tool-approval-plan.ts）
            status: planned.status,
            createTime: Date.now(),  // P0-7：工具真实执行时刻（前端持久化，历史重放订正耗时）
            // 风险等级（2026-10-22）：唯一实现在 services/approval-risk.ts。
            // 只对需要审批的工具算——等级 = 分类器三值（block→高 / ask→中 / allow→低），
            // 前端据此显示标签与一行说明；此前前端按工具名硬编码，`rm -rf /` 会显示"中风险"。
            ...(planned.risk ? { risk: planned.risk } : {}),
          })
        }

        const assistantMsg: any = {
          role: 'assistant',
        }
        if (toolCalls.length > 0) {
          assistantMsg.tool_calls = toolCalls
          // content 在 tool_calls 存在时应省略（不设 null，避免 DeepSeek V4 将其解释为复杂内容类型）
        } else {
          assistantMsg.content = contentBuffer || ''
        }
        if (reasoningBuffer) assistantMsg.reasoning_content = reasoningBuffer
        // ---- 安全闸门(阈值版, 2026-09-04): 带工具无 reason_content 的轮
        // DeepSeek 思考在极端时要求带 tools 历史附 rc 才可传回→连续 400。但 deepseek-v4-flash 带 tools 常本来无 rc 且能正常跑,
        // 故不能遇到一个 0rc 就禁(否则浏览器永远跑不了)。改为: 连续 ≥3 次"带工具仍 0rc"才判定真崩 → 弃坏轮+强制纯文本一轮刹车。
        // ⚠️ 2026-09-20 更正诊断（只改注释、不改行为）: 上面的方向对了但**定位错了**。实测确立的真规则是
        //    —— 只有落在"最后一条 user 之后"尾部的 assistant 缺 rc 才 400；更早的历史回合缺 rc 无害，
        //    带 tool_calls 的更不受影响。真正的元凶是降级/裁剪自己把 rc 删掉（见 sanitizeToolCallSequence
        //    与上方裁剪循环的 2026-09-20 修复）。该闸门已非必需，但它真实生效过，本次不擅自移除以免引入新变量。
        const rcEmpty = toolCalls.length > 0 && !(reasoningBuffer || '').trim()
        if (toolCalls.length > 0) consecEmptyRc = rcEmpty ? consecEmptyRc + 1 : 0
        if (rcEmpty && consecEmptyRc >= 3) {
          console.warn(`[agent.plain] 连续${consecEmptyRc}轮带工具均无 reasoning_content(turn=${turn ?? '?'}, tools=${toolCalls.map((t: any) => t.function?.name).join(',')}) → 本轮不入库,下一轮强制纯文本刹车`)
          messages.push({
            role: 'system',
            content: '检测到你已连续多轮想调用工具却始终没有产生可供提交的思考。请停止工具调用——你现在**直接用文字**说明你在处理什么，若已有信息就直接给出结论；不要再发起浏览器/工具调用。',
          })
          forcePlainOnce = true
          continue
        }
        messages.push(assistantMsg)

        // 敏感工具先确认后执行；停止请求会取消等待，超时仍按原策略处理。
        const sensitiveCalls = toolCalls.filter((tc: any) => SENSITIVE_TOOLS.has(tc.function.name))
        const regularCalls = toolCalls.filter((tc: any) => !SENSITIVE_TOOLS.has(tc.function.name))
        let allowSensitive: ('allow' | 'deny' | 'timeout' | 'cancelled')[] = []
        if (sensitiveCalls.length > 0) {
          // 裁决已在播报前算好（见上方 approvalPlan）—— 这里只按计划执行，**不再重算**，
          // 否则"播报时判 allow、执行时判 confirm"这类漂移会重新出现。
          const planById = new Map(approvalPlan.map((p) => [p.id, p]))
          const fallbackAction = (tc: any) =>
            decideToolApproval(tc.function.name, tc.function?.arguments || '', approvalCtx)
          allowSensitive = await Promise.all(
            sensitiveCalls.map(async (tc: any) => {
              const args = tc.function?.arguments || ''
              const action = planById.get(tc.id)?.action ?? fallbackAction(tc)
              if (action === 'deny') return 'deny' as const
              if (action === 'allow') return 'allow' as const
              // 🔴 不可逆（block / 删除）永不自动放行：即使 toolAutoApproveSeconds > 0 也走满超时。
              //   两级判定取并集：planned.risk 是播报前算好的（可能缺失），分类器是当场真值。
              const irreversible = planById.get(tc.id)?.risk?.level === 'high'
                || classifySensitiveTool(tc.function.name, args) === 'block'
              const verdict = await waitForToolConfirmation(tc.id, CONFIRMATION_TIMEOUT_MS, { irreversible, signal: modelAbort.signal, meta: { sessionId: sessionId || '', toolName: tc.function?.name } })
              // "拦一次后记住"：block 类被用户显式允许 → 本会话记住，后续不再拦（拒绝不记）
              if (verdict === 'allow' && !shouldCancelModel() && sessionId && classifySensitiveTool(tc.function.name, args) === 'block') {
                approveSessionBlockTools(sessionId)
              }
              return verdict
            }),
          )
        }
        for (let i = 0; i < sensitiveCalls.length; i++) {
          if (allowSensitive[i] !== 'allow') {
            const verdict = allowSensitive[i] as 'deny' | 'timeout' | 'cancelled'
            emitSSE(ctx, 'tool_result', {
              name: sensitiveCalls[i].function.name,
              // #13/I11：按真实原因出文案，不再一律"用户拒绝执行此操作"
              content: approvalDenialText(verdict, sensitiveCalls[i].function.name),
              tool_call_id: sensitiveCalls[i].id,
              status: 'denied',
            })
          }
        }
        const executeList = [
          ...regularCalls,
          ...sensitiveCalls.filter((_, i) => allowSensitive[i] === 'allow'),
        ]
        // 会话级工作目录：AI 在用户指定的文件夹里执行文件/命令操作
        // 2026-08-26 修复：工具流式输出限流（防死循环/超大输出刷爆——曾实测单工具 tool_output 6.5 万次=1GB）。
        // 每工具累计超出上限后停止推送该工具的流式块，仅提示一次"已截断"。
        const toolCtx: ToolExecCtx = {
          cwd: sessionWorkspace || undefined,
          permissionLevel,
          shouldStop: () => isStopRequested(runKey) || !!(taskRec && isCancelRequested(taskRec.task_id)),
          // 结构化进度（G5/I13，2026-09-24）：工具上报 {added,deleted,done,count,total,phase} →
          // 前端直接显示数字，**不再解析** "📝 写入 N/M 行" 这类中文文案（那条路改文案即静默失效）
          onProgress: (toolCallId, progress) => {
            emitSSE(ctx, 'tool_progress', { toolCallId, ...progress })
          },
          // 工具流式输出：分片实时推送（前端 ToolCallBlock 边跑边显示）
          onOutput: (toolCallId, chunk) => {
            const LIMIT = 5 * 1024 * 1024
            const cur = toolStreamBytes.get(toolCallId) || 0
            toolStreamBytes.set(toolCallId, cur + Buffer.byteLength(chunk || '', 'utf-8'))
            if (cur >= LIMIT) {
              // 超出上限：仅首次发截断提示，之后静默丢弃该工具剩余流块
              if (cur < LIMIT + 2048) emitSSE(ctx, 'tool_output', { toolCallId, chunk: `\n[已截断] 输出超过 ${(LIMIT/1024/1024)}MB，已停止流式推送（工具仍在执行，结果会按截断后收集）。` })
              return
            }
            emitSSE(ctx, 'tool_output', { toolCallId, chunk })
          },
          sessionId: sessionId || undefined,
          expectedAttachmentVersions,
          goalProposalAvailable,
          // AskQuestion：提问挂起等待答复 + 推送给前端展示（options 归一化防模型传对象数组 → 前端 [object Object]，2026-08-27）
          askQuestion: async (qid, question, options) => {
            emitSSE(ctx, 'question', { id: qid, question, options: normalizeQuestionOptions(options) })
            return waitForQuestion(qid, 600000, modelAbort.signal)
          },
          emitQuestion: (data) => {
            emitSSE(ctx, 'question', { id: data.id, question: data.question, options: normalizeQuestionOptions(data.options) })
          },
          // 实时预览：写入 html/css/js 文件 → 推送右侧边栏渲染（L1/L2 实时渲染 + 配套资源内联）
          onPreview: (path, content) => {
            emitSSE(ctx, 'preview_update', { path, content })
          },
          // 画图：AI 生成 SVG → 推送聊天内实时渲染
          onDiagram: (title, svg) => {
            emitSSE(ctx, 'diagram', { title, svg })
          },
          // 画图流式块：SVG 标签边界切块推送（"先出画板再逐框绘制"，主流实现同款）
          onDiagramChunk: (chunk) => {
            emitSSE(ctx, 'diagram_chunk', { chunk })
          },
          // 生图：AI 生成图片 → 推送对话内渲染 + 右侧预览展示
          onImage: (data, isUrl, title) => {
            emitSSE(ctx, 'image_generated', { data, isUrl, title })
          },
          // 文件变更：写入文件 → 推送变更 tab（改前/改后对比）
          onFileChange: (path, oldContent, newContent, existedBefore) => {
            // P1-05：记入交付页的"改动清单"
            try {
              const pth = String(path || '')
              if (pth) changedFiles.set(pth, { name: pth.split(/[\\/]/).pop() || pth, path: pth })
            } catch { /* 非关键 */ }
            // Snapshot the pair right here: at this point both versions are in hand,
            // and by the time the tool returns the old bytes are already overwritten.
            // Doing it from the tool's return value was not possible — file_write
            // returns a string, so there was nowhere to attach the snapshot.
            try {
              const ckptDir = join(config.workspaceDir, 'data', 'checkpoints')
              // oldContent is what the tool read before writing; passing it explicitly is
              // what keeps the two sides distinct (reading the file here returns the new
              // bytes, since the write has already landed by the time this fires).
              if (typeof existedBefore === 'boolean') {
                const entry = captureSnapshot(
                  ckptDir, checkpointId, String(path || ''), String(newContent ?? ''),
                  existedBefore ? String(oldContent) : null,
                )
                if (entry) appendSnapshotIndex(ckptDir, checkpointId, [entry])
              }
            } catch { /* snapshot bookkeeping must never break the write */ }
            emitSSE(ctx, 'file_changed', { path, oldContent, newContent })
          },
          // shell 命令产生的文件 → 补录产物（持久化 + 实时推送）
          onArtifacts: (files) => {
            for (const f of files) {
              const ext = f.name.includes('.') ? f.name.split('.').pop()?.toLowerCase() : ''
              const mimeMap: Record<string, string> = {
                md: 'text/markdown', txt: 'text/plain', json: 'application/json',
                html: 'text/html', css: 'text/css', js: 'application/javascript',
                ts: 'application/typescript', py: 'text/x-python',
                png: 'image/png', jpg: 'image/jpeg', svg: 'image/svg+xml', csv: 'text/csv',
              }
              const fileInfo = { name: f.name, path: f.path, mime: mimeMap[ext || ''] || 'text/plain', size: f.size || 0 }
              const previous = createdFiles.findIndex(item => item.path === f.path)
              if (previous >= 0) createdFiles[previous] = fileInfo
              else createdFiles.push(fileInfo)
              emitSSE(ctx, 'file_created', { ...fileInfo, action: f.action })
              if (!sessionId) continue
              try {
                const existing = db.prepare('SELECT id FROM artifacts WHERE session_id = ? AND path = ?').get(sessionId, f.path) as any
                if (existing) {
                  db.prepare("UPDATE artifacts SET name = ?, mime = ?, action = ?, size = ?, created_at = datetime('now') WHERE id = ?").run(f.name, fileInfo.mime, f.action, f.size || 0, existing.id)
                } else {
                  db.prepare(
                    `INSERT INTO artifacts (id, session_id, name, path, mime, size, action, created_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))`
                  ).run(randomUUID(), sessionId, f.name, f.path, fileInfo.mime, f.size || 0, f.action)
                }
              } catch {}
            }
          },
        }
        const hasSlowTool = executeList.some((tc: any) => tc.function?.name === 'deep_research' || tc.function?.name === 'browser')
        const toolTimeoutMs = hasSlowTool ? 360000 : 60000
        const toolResults = await waitForToolBatch(executeToolCalls(executeList as any, toolCtx), toolTimeoutMs, () => {
          // A Promise timeout cannot stop its underlying side effects. Wait for
          // real results instead of allowing the next agent turn to overlap them.
          emitSSE(ctx, 'tool_slow', { elapsedMs: toolTimeoutMs })
        })

        // 被拒绝的敏感工具调用也注入结果，让 LLM 感知并自主决策
        if (sensitiveCalls.length > 0) {
          for (let i = 0; i < sensitiveCalls.length; i++) {
              if (allowSensitive[i] !== 'allow') {
                const verdict = allowSensitive[i] as 'deny' | 'timeout' | 'cancelled'
                messages.push({
                  role: 'tool' as const,
                  tool_call_id: sensitiveCalls[i].id,
                  content: `${approvalDenialText(verdict, sensitiveCalls[i].function.name)}请自主判断：
1. 如果任务必须依赖此操作才能完成：向用户说明为什么需要该权限、会做什么，然后停止等待用户授权；
2. 如果存在不需要敏感权限的替代方案：改用非敏感工具完成，不要反复尝试被拒绝的操作；
3. 无论如何不要在未授权时尝试绕过权限限制。`,
                })
              }
          }
        }

        for (const result of toolResults) {
          const tc = toolCalls.find((t: any) => t.id === result.tool_call_id)
          const toolName = tc?.function?.name || 'unknown'
          // file_write currently returns a text error contract; unlike file_read,
          // its output is not arbitrary user file content.
          const failedWrite = toolName === 'file_write' && result.content.startsWith('❌')
          const attachmentDisplay = toolName === 'read_uploaded_text' && !result.skipped && !result.dispatchError ? describeAttachmentRead(result.content, uiLanguage) : undefined
          emitSSE(ctx, 'tool_result', {
            name: toolName,
            content: result.content.slice(0, 500),
            ...(attachmentDisplay ? { displayContent: attachmentDisplay.display, ...(attachmentDisplay.range ? { attachmentRead: attachmentDisplay.range } : {}) } : {}),
            tool_call_id: result.tool_call_id,
            runId: checkpointId, turnId: responseTurnId,
            ...(ctx.state?.goalExecution && toolName === 'file_read' && !result.skipped && !result.dispatchError ? { readbackHash: createHash('sha256').update(result.content, 'utf8').digest('hex') } : {}),
            ...(ctx.state?.goalExecution && ['web_search', 'web_fetch'].includes(toolName) ? { networkEvidence: !result.skipped && !result.dispatchError && isGoalNetworkEvidence(toolName, result.content), networkHash: createHash('sha256').update(result.content, 'utf8').digest('hex') } : {}),
            ...(result.skipped ? { status: 'cancelled' } : (result.dispatchError || failedWrite || attachmentDisplay?.failed) ? { status: 'error' } : {}),
          })
          if (result.duration) {
            emitSSE(ctx, 'tool_duration', { name: toolName, duration: result.duration, tool_call_id: result.tool_call_id })
          }
          // dispatchError is internal metadata, not part of the model tool schema.
          const { dispatchError: _dispatchError, ...modelResult } = result
          messages.push(modelResult)

          // ---- tool_search 激活（G2，2026-10-23 重写）：数据驱动，不再正则解析返回文案 ----
          // 旧实现（2026-09-04）：对 result.content 做「是否命中已加载短语」的 includes 判断，
          // 再用正则抠行首工具名 —— 文案改一个字，按需工具**永久调不到且不报错**。
          // 现在用模型本次调 tool_search 的**实参**重放同一份 BM25 检索（resolveToolSearchHits，
          // 与 tool-search.ts 渲染共用唯一数据源），得到结构化的命中名单，按名激活。
          // 文案从此纯给人看/给模型看，激活与文案不可能再漂移。
          if (toolName === 'tool_search') {
            try {
              const args = JSON.parse(tc?.function?.arguments || '{}') as { query?: string; limit?: number }
              const activated = resolveToolSearchHits(String(args.query || ''), Number(args.limit) || 8)
              for (const nm of activated) {
                if (!nm || !isDeferredTool(nm)) continue
                if (activeToolDefs.some((d) => d.name === nm)) continue
                const def = toolDefinitions.find((t: any) => t.name === nm)
                if (def) { activeToolDefs.push(def as any); console.log(`[agent] tool_search 激活 DEFERRED 工具: ${nm}（下轮起可真实调用）`) }
              }
            } catch { /* 实参解析失败不影响主流程（下一轮 tool_search 可重试） */ }
          }

          // ---- 工具循环防护：签名级追踪 ----
          const toolArgs = tc?.function?.arguments || ''
          const guardResult = guardrail.recordResult(toolName, toolArgs, result.content)
          if (guardResult.decision === 'halt') {
            emitSSE(ctx, 'tool_guardrail', { decision: 'halt', toolName, message: guardResult.message })
            messages.push({ role: 'system', content: guardResult.message! })
            // halt 意味着这个工具完全不能用了，但不终止整个循环，让模型换方法
          } else if (guardResult.decision === 'block') {
            emitSSE(ctx, 'tool_guardrail', { decision: 'block', toolName, message: guardResult.message })
            messages.push({ role: 'system', content: guardResult.message! })
          } else if (guardResult.decision === 'warn') {
            emitSSE(ctx, 'tool_guardrail', { decision: 'warn', toolName, message: guardResult.message })
            messages.push({ role: 'system', content: guardResult.message! })
          }

          // ---- Plan 进度推送（横栏任务胶囊）：进度唯一来源 = 模型 task_update 显式声明 ----
          // 2026-09-26 砍掉旧的 advancePlan 按轮次无条件推进（纯轮次计数与实际零关联，且会叠加/覆盖
          // 模型的 task_update 声明造成"虚进"）。轮末只重发真实快照：模型在轮中 task_update 改表 →
          // 这里把改后的真实状态推给前端。task_update 内部含"无 in_progress 步骤时衔接下一步"的兜底。
          if (sessionId) {
            const snap = getPlanSnapshot(sessionId)
            if (snap) emitSSE(ctx, 'plan_update', snap)
          }
        }
        if (ctx.state?.goalExecution) {
          // The outer goal coordinator verifies IDs against observed events. Give
          // the model the real IDs immediately before its next response; asking
          // it to infer opaque provider-generated IDs from the original prompt is
          // unreliable. A report is still optional and cannot bypass validation.
          const evidenceIds = toolResults.filter(result => !result.dispatchError && !result.skipped)
            .map(result => result.tool_call_id).filter(id => typeof id === 'string' && id.length <= 200).slice(0, 10)
          if (evidenceIds.length) messages.push({ role: 'system', content: `持续目标的本批工具调用 ID：${JSON.stringify(evidenceIds)}。若目标尚未完成、本轮有可核实进展且无需等待用户，在最终回复末尾追加 <goal_report>{"action":"continue","evidence_call_ids":["实际成功工具调用ID"]}</goal_report>，ID 必须从上面的列表选择；若目标已完成、工具失败或需要用户，请不要追加该报告。` })
        }
      } else {
        // ---- 空内容兜底：模型只返回 reasoning 没有实际内容 ----
        if (!contentBuffer || contentBuffer.trim().length === 0) {
          // 纯推理轮（无正文无工具）不是"收尾确认"——可能是模型在思考下一步。
          // 修复：不因 hasProducedContent 直接结束（会误杀未完成任务），允许最多 2 次重试
          if (emptyContentCount >= 2) {
            // 连续多次纯推理 → 用 reasoning 摘要兜底（保证用户至少看到内容）
            let fallbackContent = '抱歉，模型未能生成回复。请重试或换个问法。'
            if (reasoningBuffer && reasoningBuffer.length > 50) {
              // 从 reasoning 中提取可能的有用内容（去掉思考过程的前缀）
              const cleaned = reasoningBuffer
                .replace(/^思考中\.\.\./, '')
                .replace(/^第 \d+\/\d+ 轮思考\.\.\./, '')
                .trim()
              if (cleaned.length > 30) {
                fallbackContent = `*（模型进行了推理但未生成格式化回复，以下是推理摘要）*\n\n${cleaned.slice(0, 800)}${cleaned.length > 800 ? '...' : ''}`
              }
            }
            emitSSE(ctx, 'content', { content: fallbackContent, ...responseIdentity })
            emitSSE(ctx, 'response_item_completed', { ...responseIdentity, disposition: 'reply' })
            finished = true
            break
          }
          emptyContentCount++
          // 推回让模型继续：任务未完成则继续调工具，已完成则输出最终结论
          emitSSE(ctx, 'empty_content_retry', { attempt: emptyContentCount })
          messages.push({
            role: 'system',
            content: '你的上一条回复只有内部推理、没有任何实际输出（没有正文也没有调用工具）。如果任务已经完成，请直接输出最终结论正文；如果任务尚未完成，请继续调用工具完成剩余步骤，不要提前结束。',
          })
          continue  // 重试（最多 2 次）
        }

        // ---- 非空内容：正常收尾 ----
        finished = true
        emitSSE(ctx, 'content', { content: contentBuffer, ...responseIdentity })
        emitSSE(ctx, 'response_item_completed', { ...responseIdentity, disposition: 'reply' })

        const finalMsg: AgentMessage = { role: 'assistant', content: contentBuffer }
        if (reasoningBuffer) finalMsg.reasoning_content = reasoningBuffer
        messages.push(finalMsg)

        await autoExtractMemories(contentBuffer, lastUserContent)
        // Memory sync_turn + Experience Reflection：收拢到后台 worker 串行提取（2026-08-28 改，
        // 原 fire-and-forget 每轮开一个 LLM 提取调用，高频对话会堆积并发 → 单 worker 串行节流）
        pushMemorySync(lastUserContent, contentBuffer)
        const reflectTools = [...totalToolCalls]
        pushReflection({ userContent: lastUserContent, toolCalls: reflectTools, summary: contentBuffer.slice(0, 3000) })
      }

      // 本轮结束：把真实 token 用量发给前端（有 usage 时），cost 按模型单价估算
      if (lastUsage && lastUsage.total_tokens) {
        const roundCost = estimateCost(activeModel, lastUsage)
        totalUsage.prompt += lastUsage.prompt_tokens || 0
        totalUsage.completion += lastUsage.completion_tokens || 0
        totalUsage.total += lastUsage.total_tokens || 0
        totalUsage.cost += roundCost
        emitSSE(ctx, 'usage', {
          promptTokens: lastUsage.prompt_tokens || 0,
          completionTokens: lastUsage.completion_tokens || 0,
          totalTokens: lastUsage.total_tokens || 0,
          cost: roundCost,
          // 逐条消息的模型归属（前端随消息落库）——没有它，用量页只能按 sessions.model
          // 分组，而那个值是建会话时的模型，换过模型就永久错配。
          model: activeModel,
        })
      }

      // ---- P0: 中间检查点 ----
      if (!finished && turn - lastCheckpointTurn >= TURN_CONFIG.CHECKPOINT_INTERVAL) {
        lastCheckpointTurn = turn
        const checkpoint: AgentCheckpoint = {
          id: checkpointId,
          turn,
          messages: [...messages],
          createdFiles: checkpointFiles(),
          totalToolCalls: [...totalToolCalls],
          attachmentVersions: expectedAttachmentVersions,
          timestamp: new Date().toISOString(),
        }
        const ckptPath = await saveCheckpoint(checkpoint)
        emitSSE(ctx, 'checkpoint', {
          turn,
          path: ckptPath,
          files: createdFiles.length,
          toolCalls: totalToolCalls.length,
        })
      }
    } catch (err: any) {
      if (modelAbort.signal.aborted && shouldCancelModel()) {
        emitSSE(ctx, 'error', { message: '已收到停止指令，正在保存进度...', stopped: true })
        interrupted = 'user_stopped'
        finished = true
        break
      }
      const classified = classifyApiError(err)
      console.warn(`[Agent] Error (${classified.reason}): ${safeProviderErrorDetail(classified.message)}`)

      // ---- 上下文溢出：压缩后重试 ----
      if (classified.shouldCompress && compressionAttempts < 3) {
        compressionAttempts++
        emitSSE(ctx, 'compressing', { attempt: compressionAttempts, reason: classified.reason })
        const baseUrl = agentConfig.baseUrl || config.deepseek.baseUrl
        const result = await compressContext(messages, agentConfig.apiKey, baseUrl)
        if (result.compressed) {
          messages = result.messages as AgentMessage[]
          emitSSE(ctx, 'compressed', { savedTokens: result.savedTokens })
          continue  // 压缩后重试
        }
      }

      // ---- 需要 fallback：通知用户但不重试 ----
      if (classified.shouldFallback) {
        // 2026-10-22 修（A1）：错误提示**不再走 content 通道**。
        // 历史实现 `emitSSE('content', {content: humanizeApiError(...), error: true})` 会被前端
        // `ChatView case 'content'` 无条件写进 `msg.content`（它不看 error 标记），
        // 顺序又是 error→content ⇒ 本轮已产出的答案在持久化时被错误文案整体替换。
        // 现改为随 error 事件下发 `hint`，前端只渲染成 stopReason 横幅，正文一个字都不动。
        emitSSE(ctx, 'error', {
          message: `[${classified.reason}] ${safeProviderErrorDetail(classified.message)}`,
          needFallback: true,
          reason: classified.reason,
          hint: humanizeApiError(classified),
        })
        interrupted = classified.reason  // 2026-08-26：费用耗尽/需切换模型 → 中断，保存检查点
        finished = true
        break
      }

      // ---- 可重试：退避后继续 ----
      if (classified.retryable) {
        // 工具/思考消息序列错误：重试前先清洗 messages（修 assistant.tool_calls 无配对 / reasoning 不一致），
        // 否则重试用的还是坏序列，必败 3 次（此前落入 unknown 正是如此）。2026-08-28 系统性根治
        if (classified.reason === 'tool_sequence') {
          // 2026-08-28 二次修复：原实现 `consecutiveApiErrors++; continue` 没做上限判断，
          // 且清洗常常"5→5 条"（序列本身已配对，真因是 reasoning_content 未原样传回之类），
          // 于是每次失败都 continue 重试 → 死循环吃光 maxTurns，用户就看到"20 轮进程已保留"。
          // 现在：①只在真有孤立 tool_calls 时重试 ②最多重试 2 次 ③否则按普通可重试错误走退避/放弃。
          const orphan = hasOrphanToolCalls(messages)
          if (orphan && toolSequenceRetries < 2) {
            toolSequenceRetries++
            const before = messages.length
            messages = sanitizeToolCallSequence(messages)
            emitSSE(ctx, 'error', {
              message: `检测到孤立工具调用（tool_calls 无配对响应），已清洗消息序列（${before}→${messages.length} 条）后重试（第 ${toolSequenceRetries}/2 次）...`,
              retrying: true,
              reason: 'tool_sequence',
            })
            await delayUntilAbort(500, modelAbort.signal)
            continue
          }
          if (!orphan) {
            // 序列本身没问题 → 清洗解决不了，重试无意义，直接把原因讲清楚
            emitSSE(ctx, 'error', {
              message: `模型拒绝了该请求（tool_sequence）。消息序列已自检通过（无孤立 tool_calls），通常是思考内容（reasoning_content）需原样传回所致。`,
              reason: 'tool_sequence',
            })
          }
          // 落到下方统一退避/放弃逻辑，不再无限 continue
        }
        consecutiveApiErrors++
        if (consecutiveApiErrors > 3) {
          // 2026-10-22 修（A1）：同 shouldFallback 分支——提示走 error.hint，不写 content。
          emitSSE(ctx, 'error', {
            message: `连续 ${consecutiveApiErrors} 次失败 (${classified.reason})，停止重试`,
            reason: classified.reason,
            hint: [
              `连续 ${consecutiveApiErrors} 次 API 失败（${classified.reason}）。`,
              '',
              humanizeApiError(classified),
              '',
              '本轮进度已保存，可切换模型或恢复网络后继续。',
            ].join('\n'),
          })
          interrupted = classified.reason  // 2026-08-26：连续 API 失败 → 中断，保存检查点
          finished = true
        } else {
          const backoffMs = jitteredBackoff(consecutiveApiErrors)
          emitSSE(ctx, 'error', {
            message: `${classified.reason} (${consecutiveApiErrors}/3)，${Math.round(backoffMs/1000)}s 后重试...`,
            retrying: true,
            reason: classified.reason,
          })
          await delayUntilAbort(backoffMs, modelAbort.signal)
          continue
        }
      } else {
        // 不可重试的错误
        // 2026-10-22 修（A1）：提示走 error.hint，不再写 content（同前两处）。
        emitSSE(ctx, 'error', {
          message: `[${classified.reason}] ${safeProviderErrorDetail(classified.message)}`,
          reason: classified.reason,
          hint: humanizeApiError(classified),
        })
        interrupted = classified.reason  // 2026-08-26：不可重试错误 → 中断，保存检查点
        finished = true
      }
    } finally {
      clearInterval(modelStopTimer)
    }
  }

  // ---- P0: 超限/中断处理 ----
  // 2026-08-26：中断（API 费用耗尽/连续失败/不可重试）也保存检查点，保证可续跑。
  // 超限（!finished 且未中断）→ 原有 maxTurns 提示；中断（interrupted）→ 提示可切换模型继续。
  if (!finished || interrupted) {
    // 保存检查点（中断/超限/正常收尾前都保留进度）
    const finalCheckpoint: AgentCheckpoint = {
      id: checkpointId,
      turn,
      messages: [...messages],
      createdFiles: checkpointFiles(),
      totalToolCalls: [...totalToolCalls],
      attachmentVersions: expectedAttachmentVersions,
      timestamp: new Date().toISOString(),
    }
    const ckptPath = await saveCheckpoint(finalCheckpoint)

    if (interrupted) {
      // API 中断：发 checkpoint_available 事件，前端据此显示"继续"按钮
      emitSSE(ctx, 'checkpoint_available', {
        turns: turn,
        checkpointId,
        checkpointPath: ckptPath,
        createdFiles: createdFiles.map(f => ({ name: f.name, path: f.path, mime: f.mime })),
        toolCallCount: totalToolCalls.length,
        message: interrupted === 'user_stopped'
          ? `已按你的要求停止，${turn} 轮进度已保存。可随时继续。`
          : interrupted === 'user_paused'
            ? `已暂停，${turn} 轮进度已保存。点"恢复"即可从断点继续（不会重跑已完成的步骤）。`
            : `任务因 ${interrupted || 'API 异常'} 中断，已保存进度。可切换模型后继续（${turn} 轮进程已保留）。`,
      })
    } else {
      // 超限：原有 turn_limit_reached 提示
      emitSSE(ctx, 'turn_limit_reached', {
        turns: turn,
        maxTurns: effectiveMaxTurns,
        checkpointPath: ckptPath,
        checkpointId,
        createdFiles: createdFiles.map(f => ({ name: f.name, path: f.path, mime: f.mime })),
        toolCallCount: totalToolCalls.length,
        message: `已达 ${effectiveMaxTurns} 轮上限。已保存检查点，可在 Settings 调整 maxTurns 后继续。`,
      })
      emitSSE(ctx, 'content', {
        content: `📋 **任务进行到第 ${turn}/${effectiveMaxTurns} 轮，未完成。**

| 信息 | 值 |
|------|-----|
| 检查点 ID | \`${checkpointId}\` |
| 已产生文件 | ${createdFiles.length} 个 |
| 工具调用 | ${totalToolCalls.length} 次 |
| 上次检查点 | 第 ${lastCheckpointTurn} 轮 |

**如何继续？** 在 Settings → Agent 里调大 maxTurns（建议 60+），然后发送 \`继续检查点 ${checkpointId}\` 接着跑。`,
      })
    }
  }

  // ---- P1-05 任务交付页：统一交付叙事（2026-09-17）----
  // 此前只在"产生了文件"时才发交付摘要 → 只改代码/只调研/被中断的任务全都没有交付叙事。
  // 现在凡是有实际动作(tool 调用)或产出的任务都发，并带上状态/结论/改动/统计/下一步。
  {
    const finalStatus = interrupted
      ? mapAgentOutcome(interrupted)
      : (finished ? 'completed' : 'failed')
    const hasWork = totalToolCalls.length > 0 || createdFiles.length > 0 || changedFiles.size > 0
    if (hasWork) {
      const changed = [...changedFiles.values()]
      const bits: string[] = []
      if (createdFiles.length > 0) bits.push(`产出或更新 ${createdFiles.length} 个文件`)
      if (changed.length > 0) bits.push(`改动 ${changed.length} 个文件`)
      bits.push(`${turn} 轮 / ${totalToolCalls.length} 次工具`)
      const summaryLine = finalStatus === 'completed'
        ? `任务完成：${bits.join('，')}`
        : finalStatus === 'cancelled'
          ? `已按你的要求停止：${bits.join('，')}`
          : `任务未完成：${bits.join('，')}`
      const startedAtMs = taskRec ? taskRec.started_at : 0
      emitSSE(ctx, 'delivery_summary', {
        status: finalStatus,
        statusLabel: statusLabel(finalStatus),
        summary: summaryLine,
        artifacts: createdFiles.map(f => ({ name: f.name, path: f.path, mime: f.mime })),
        artifactCount: createdFiles.length,
        changedFiles: changed,
        changedCount: changed.length,
        toolCallCount: totalToolCalls.length,
        turns: turn,
        durationMs: startedAtMs ? Date.now() - startedAtMs : 0,
        promptTokens: totalUsage.prompt,
        completionTokens: totalUsage.completion,
        totalTokens: totalUsage.total,
        cost: totalUsage.cost,
        failureCode: finalStatus === 'failed' ? (interrupted || 'turn_limit') : '',
        checkpointId: finalStatus === 'completed' ? '' : checkpointId,
        canResume: finalStatus !== 'completed',
      })
    }
  }

  // ---- 画图兜底：用户要画图但 AI 没输出 SVG（也没调 draw_diagram）→ 自动补一次 LLM 生成图 ----
  // 注意：必须在 done 之前同步等待，否则 SSE 响应关闭后图推不出去（ctx.res.writable=false）
  if (isDrawingRequest(lastUserContent)) {
    const lastMsg = messages[messages.length - 1]
    const lastContent = typeof lastMsg?.content === 'string' ? lastMsg.content : ''
    const usedDrawTool = totalToolCalls.includes('draw_diagram')
    if (!usedDrawTool && !lastContent.includes('<svg')) {
      try {
        const svg = await generateSvgFor(lastContent, lastUserContent, agentConfig.apiKey, agentConfig.baseUrl || config.deepseek.baseUrl)
        if (svg) {
          console.log(`[DrawFallback] 自动生成 SVG 图 (${svg.length} 字符)`)
          emitSSE(ctx, 'diagram', { title: '', svg })
        }
      } catch { /* 兜底失败不影响主流程 */ }
    }
  }

  // 2026-08-26：任务收尾自动写日志 .md（老板需求）——统一出口，简单/复杂任务都写。
  // 放此统一收尾点（画图兜底后、routine 前），summary 取 messages 最后一条 assistant 内容。
  {
    const lastMsg = messages[messages.length - 1]
    const lastContent = typeof lastMsg?.content === 'string' ? lastMsg.content : ''
    appendTaskLog({
      userContent: lastUserContent,
      summary: lastContent,
      toolCount: totalToolCalls.length,
      turns: turn,
      model: activeModel,
    }).catch((e) => console.log(`[TaskLog] 异常: ${e?.message || e}`))
  }

  // ---- 收尾补存检查点（仅当本轮留下文件快照）----
  // Checkpoints are periodic (every 5 turns) plus on interrupt, so a short task that
  // modified files produced snapshots with no checkpoint to hang them on — the diff
  // and restore endpoints then had nothing to look up. Persist one at the end when
  // there is snapshot state, and only then: a turn that touched no files does not
  // need another row in the timeline.
  if (finished) {
    try {
      const index = readSnapshotIndex(join(config.workspaceDir, 'data', 'checkpoints'), checkpointId)
      if (index.entries.length > 0) {
        const closing: AgentCheckpoint = {
          id: checkpointId,
          turn,
          messages: [...messages],
          createdFiles: checkpointFiles(),
          totalToolCalls: [...totalToolCalls],
          attachmentVersions: expectedAttachmentVersions,
          timestamp: new Date().toISOString(),
        }
        const p = await saveCheckpoint(closing)
        emitSSE(ctx, 'checkpoint', { turn, path: p, files: createdFiles.length, toolCalls: totalToolCalls.length })
      }
    } catch { /* 补存失败不影响主流程 */ }
  }

  // ---- Routine 推荐（"演示一次就学会"）----
  // Whether a task is worth repeating is a judgement about the request, not a count
  // of turns and tools. The old rule (>=3 turns && >=3 tool calls) fired on one-off
  // work as readily as on a weekly chore, so the card appeared after nearly every
  // reply and stopped carrying meaning. The model now decides by calling
  // suggest_routine; this only reads back what it recorded.
  if (finished) {
    try {
      const suggestion = takeRoutineSuggestion(sessionId)
      const uniqueTools = [...new Set(totalToolCalls)].slice(0, 8)
      if (suggestion) {
        emitSSE(ctx, 'routine_suggest', {
          sessionId: sessionId || '',
          title: suggestion.title,
          reason: suggestion.reason,
          toolSummary: uniqueTools,
          toolCount: totalToolCalls.length,
          turnCount: turn,
        })
      }
    } catch { /* 推荐失败不影响主流程 */ }
  }

  // ---- Plan 收尾：任务结束，全部步骤标记完成（横栏胶囊全部划线） ----
  if (sessionId) {
    try {
      const snap = finalizePlan(getDB(), sessionId, finished && !interrupted)
      if (snap) emitSSE(ctx, 'plan_update', snap)
    } catch { /* 收尾失败不影响主流程 */ }
  }

  // ---- 统一任务状态机收尾（P0-03）----
  // 收尾状态从同一处派生，避免"前端显示完成但后端仍在跑"。
  if (taskRec) {
    try {
      setTaskCheckpoint(taskRec.task_id, checkpointId)
      const finalStatus = interrupted
        ? mapAgentOutcome(interrupted)
        : (finished ? 'completed' : 'failed')
      setTaskStatus(taskRec.task_id, finalStatus, {
        step: statusLabel(finalStatus),
        failureCode: finalStatus === 'failed' ? (interrupted || 'turn_limit') : undefined,
        failureMessage: finalStatus === 'failed'
          ? (interrupted ? `任务因 ${interrupted} 中断，进度已保存` : `已达 ${effectiveMaxTurns} 轮上限`)
          : undefined,
        force: true,
      })
      // P2-02 任务级可观测：token / 成本 / 耗时随任务一起落库，供 /api/task-state/stats 聚合
      try {
        recordTaskOutcome(taskRec.task_id, {
          tokens: totalUsage.total,
          costUsd: totalUsage.cost,
          durationMs: Date.now() - taskRec.started_at,
        })
      } catch { /* 非关键 */ }
      emitTaskState()
    } catch { /* 收尾失败不影响主流程 */ }
  }

  emitSSE(ctx, 'done', { turns: turn, maxTurns: effectiveMaxTurns, finished: finished && !interrupted, summary: finished && !interrupted && createdFiles.length > 0 ? `任务完成，共产生 ${createdFiles.length} 个文件` : undefined })

  // ---- Playbook: 复杂任务完成后异步生成执行复盘（不阻塞主流程） ----
  if (turn >= 3 && totalToolCalls.length > 0) {
    const lastMsg = messages[messages.length - 1]
    const lastContent = typeof lastMsg?.content === 'string' ? lastMsg.content : ''
    generatePlaybook({
      userTask: lastUserContent,
      tools: [...totalToolCalls],
      turns: turn,
      files: createdFiles.length,
      lastContent,
      apiKey: agentConfig.apiKey,
      baseUrl: agentConfig.baseUrl || config.deepseek.baseUrl,
      checkpointId,
      roleName: activeRole?.name || '',
    }).catch(() => { /* 复盘生成失败不影响主流程 */ })
  }

  // ---- 技能进化（进化闭环）：复杂任务 → 自动提炼成 SKILL.md；失败+用过技能 → 自动修补 ----
  if (turn >= 3 && totalToolCalls.length > 0) {
    const lastMsg = messages[messages.length - 1]
    const lastContent = typeof lastMsg?.content === 'string' ? lastMsg.content : ''
    const evolveOpts = {
      userTask: lastUserContent,
      tools: [...totalToolCalls],
      turns: turn,
      files: createdFiles.length,
      lastContent,
      apiKey: agentConfig.apiKey,
      baseUrl: agentConfig.baseUrl || config.deepseek.baseUrl,
      workspaceDir: sessionWorkspace || config.workspaceDir,
      roleName: activeRole?.name || '',
    }
    // 闭环 B：自动技能创建（内部有触发门槛：5+ 工具 & 5+ 轮）
    maybeCreateSkill(evolveOpts).catch(() => {})
    // 闭环 C：技能自修补（任务失败且本轮用过技能）
    if (!finished) {
      const usedSkills = (systemPrompt.matchedSkills || []).map((s) => s.name)
      if (usedSkills.length > 0) {
        maybeRepairSkill({ ...evolveOpts, usedSkills, failureReason: `任务未完成（finished=false，${turn} 轮）` }).catch(() => {})
      }
    }
  }

  // ---- 任务结束清理（2026-09-23）：释放本会话的 AI 浏览器实例 + 临时 profile ----
  // 放在任务正常收尾处，覆盖所有 runAgentLoop 入口（聊天/会诊/自动化），
  // 不只在 chat 路由的 finally 里兜（异常路径由 chat.ts 的 finally 兜底，closeKey 幂等）。
  // 仅在确有 sessionId 时清理 —— 会诊成员的哑 ctx 无 sessionId，避免误关 default 桶。
  if (sessionId) {
    try {
      const { closeBrowserForSession } = await import('./ai-browser')
      await closeBrowserForSession(sessionId)
    } catch { /* 清理失败不影响任务结果 */ }
  }
}

/** 画图请求关键词检测 */
const DRAW_REQUEST_RE = /画|图|架构|流程|示意|图表|diagram|chart|architect|flowchart|illustration/i
function isDrawingRequest(text: string): boolean {
  return DRAW_REQUEST_RE.test(text || '')
}

/**
 * 画图兜底：deepseek 等模型可能拒绝主动输出 SVG，任务结束后用一次独立 LLM 调用
 * 把回答内容转成 SVG 图（直接输出 <svg>，不依赖模型自觉）。
 */
async function generateSvgFor(content: string, task: string, apiKey: string, baseUrl: string): Promise<string | null> {
  try {
    const prompt = `用户要求画图，但之前的回答没有包含真正的图。请把回答内容画成一张 SVG 图。

用户需求: ${(task || '').slice(0, 200)}

回答内容: ${(content || '').slice(0, 1200)}

要求：直接输出 SVG 代码（以 <svg 开头，不要文字、不要代码块标记、不要 markdown）。viewBox="0 0 680 420"，用 rect/circle/text/path 等元素，文字必须有 fill 颜色，配色清晰。`
    const text = await chatCompletion({
      baseUrl,
      apiKey,
      model: 'deepseek-v4-flash',
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.4,
      maxTokens: 2000,
    })
    if (!text) return null
    const m = text.match(/<svg[\s\S]*?<\/svg>/)
    if (!m) return null
    // 安全校验：禁 script/事件/外链
    if (/<script|on\w+=|javascript:|href=|<foreignObject/i.test(m[0])) return null
    return m[0]
  } catch {
    return null
  }
}

/**
 * Playbook 复盘生成：用便宜模型把一次任务执行提炼为可复用经验，存入 playbook 表
 */
async function generatePlaybook(opts: {
  userTask: string
  tools: string[]
  turns: number
  files: number
  lastContent: string
  apiKey: string
  baseUrl: string
  checkpointId: string
  roleName?: string
}) {
  const db = getDB()
  const prompt = `你是任务复盘专家。根据以下 Agent 任务执行记录，提炼一条可复用的中文经验（≤120字），并给出任务类型标签。

任务: ${opts.userTask.slice(0, 200)}
执行轮数: ${opts.turns}
工具调用序列: ${opts.tools.join(' → ')}
产出文件: ${opts.files} 个
最终结果: ${opts.lastContent.slice(0, 300)}

严格输出 JSON（不要其他文字）:
{"taskType": "简短任务类型标签，4-8字，如 代码审计/数据分析/网页抓取", "lesson": "关键经验：这次怎么做的、卡在哪里、下次同类任务应该怎么走更快"}`

  try {
    const text = await chatCompletion({
      baseUrl: opts.baseUrl,
      apiKey: opts.apiKey,
      model: 'deepseek-v4-flash',
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.3,
      maxTokens: 300,
    })
    if (!text) return
    let parsed: any = null
    try {
      parsed = JSON.parse(text.replace(/```json|```/g, '').trim())
    } catch {
      const m = text.match(/\{[\s\S]*\}/)
      if (m) { try { parsed = JSON.parse(m[0]) } catch {} }
    }
    if (!parsed || !parsed.lesson) return

    db.prepare(
      `INSERT INTO playbook (id, task_type, lesson, tools_used, turns, tool_calls, session_id, checkpoint_id, role_name, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`
    ).run(
      randomUUID(),
      String(parsed.taskType || '通用任务').slice(0, 30),
      String(parsed.lesson).slice(0, 500),
      JSON.stringify(opts.tools),
      opts.turns,
      opts.tools.length,
      null,
      opts.checkpointId,
      opts.roleName || '',
    )
    console.log(`[Playbook] 已生成经验: [${String(parsed.taskType || '通用任务').slice(0, 20)}] ${String(parsed.lesson).slice(0, 40)}...`)
  } catch { /* ignore */ }
}

/**
 * 自动从对话中提取重要信息并存储为记忆
 */
async function autoExtractMemories(assistantContent: string, userContent: string) {
  const db = getDB()

  // 记忆开关关闭时不提取
  const memoryEnabledRow = db.prepare('SELECT value FROM settings WHERE key = ?').get('memoryEnabled') as any
  if (memoryEnabledRow && memoryEnabledRow.value !== 'true') return

  // 2026-09-18：分类词表收敛到 memory-category.ts。
  // 原先这里写 'fact' —— database.ts 早已把 fact 迁成 knowledge，两个分类名并存，
  // 而 'fact' 不在任何权重表里 → 新抽出来的身份/项目名拿默认权重。
  const memoryPatterns = [
    { pattern: /我叫\s*(\S+)/, key: '用户名称', category: 'user' },
    { pattern: /我是\s*(.+)/, key: '用户身份', category: 'user' },
    { pattern: /用\s*(.+)\s*语言/, key: '偏好语言', category: 'preference' },
    { pattern: /项目[名称是]*\s*[：:]\s*(.+)/, key: '项目名称', category: 'knowledge' },
    { pattern: /喜欢\s*(.+)/, key: '用户偏好', category: 'preference' },
  ]

  const combinedText = userContent + ' ' + assistantContent

  for (const { pattern, key, category } of memoryPatterns) {
    const match = combinedText.match(pattern)
    if (match && match[1]) {
      // 改走统一入口：原先"只在不存在时插入"导致改了名字/语言后记忆永不更新，现在同 key 覆盖。
      upsertMemory(db, { key, content: String(match[1]).trim(), category, importance: 3 })
    }
  }
}
