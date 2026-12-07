/** Execute the real chat route and agent loop against a local deterministic model. */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, type Server } from 'node:http'
import { createHash } from 'node:crypto'
import Koa from 'koa'
import bodyParser from 'koa-bodyparser'
import type Database from 'better-sqlite3'

const isolation = vi.hoisted(() => ({ root: '', restrictTools: false, rejectAllTools: false }))
vi.mock('os', async (importOriginal) => {
  const real = await importOriginal<typeof import('os')>()
  return { ...real, homedir: () => isolation.root, default: { ...real, homedir: () => isolation.root } }
})
vi.mock('./memory-worker', () => ({ pushMemorySync: () => {}, pushReflection: () => {} }))
vi.mock('./tools', async importOriginal => {
  const real = await importOriginal<typeof import('./tools')>()
  return { ...real, executeToolCalls: async (calls: Parameters<typeof real.executeToolCalls>[0], ctx: Parameters<typeof real.executeToolCalls>[1]) => {
    if (isolation.rejectAllTools && calls.length) throw new Error('isolated follow-up test rejected tool execution')
    if (isolation.restrictTools) {
      if (ctx?.cwd !== isolation.root) throw new Error('isolated live test rejected working directory')
      for (const call of calls) {
        if (!['file_read', 'file_write'].includes(call.function.name)) throw new Error('isolated live test rejected unexpected tool')
        let path: unknown
        try { path = JSON.parse(call.function.arguments).path } catch { throw new Error('isolated live test rejected invalid arguments') }
        if (typeof path !== 'string' || !['first.txt', 'second.txt'].includes(path)) throw new Error('isolated live test rejected path')
        if (call.function.name === 'file_write' && path !== 'first.txt') throw new Error('isolated live test rejected write target')
      }
    }
    return real.executeToolCalls(calls, ctx)
  } }
})
vi.mock('./public-web-fetch', async importOriginal => ({
  ...await importOriginal<typeof import('./public-web-fetch')>(),
  resolveWithSignal: async () => [],
  fetchPublicWeb: async () => ({ status: 403, contentType: 'text/plain', text: '', finalUrl: 'https://example.com/' }),
}))

let provider: Server
let chatServer: Server
let db: Database.Database
let baseUrl: string
let remote: typeof import('./remote-task-bridge')
let providerRequests: Array<{ messages?: Array<{ role: string; content: unknown; reasoning_content?: string }>; stream?: boolean; temperature?: number }> = []
let providerMode: 'answer' | 'compare-mixed' | 'billing-429' | 'goal-propose' | 'usage-final' | 'reasoning-final' | 'file-read' | 'goal-continue' | 'bad-args' | 'write-invalid' | 'write-ok' | 'write-read' | 'research' | 'research-fetch' | 'stall' | 'approval' | 'question' | 'disconnect' | 'browser-fixture' | 'long-document' = 'answer'
let browserFixtureUrl = ''
let longDocumentId = '', longDocumentVersion = ''
let providerDisconnected = false
let researchFetchSuccess = false
const originalEnv = { ...process.env }
const originalFetch = globalThis.fetch

async function waitForTaskLog(text: string): Promise<void> {
  await vi.waitFor(() => {
    const dir = join(isolation.root, '.supercrzy', 'logs')
    const logs = readdirSync(dir).map((file) => readFileSync(join(dir, file), 'utf8')).join('\n')
    expect(logs).toContain(text)
  })
}

beforeAll(async () => {
  isolation.root = mkdtempSync(join(tmpdir(), 'supercrzy-agent-integration-'))
  provider = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      // Background reflection must not be counted as a later chat turn.
      if (body.includes('你是任务复盘专家')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ choices: [{ message: { content: '{"taskType":"测试","lesson":"本地测试"}' } }] }))
        return
      }
      providerRequests.push(JSON.parse(body))
      if (providerMode === 'compare-mixed') {
        const request = JSON.parse(body)
        if (request.model === 'bad') {
          res.writeHead(429, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { message: 'insufficient balance', token: 'sk-synthetic-secret' } }))
        } else if (request.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          const delta = `data: ${JSON.stringify({ choices: [{ delta: { content: request.model === 'partial' ? '部分回答' : '完整回答' } }] })}`
          res.end(request.model === 'partial' ? `${delta}\n\n` : `${delta}\n\ndata: [DONE]`)
        } else {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ choices: [{ message: { content: '完整回答' } }] }))
        }
        return
      }
      if (providerMode === 'billing-429') {
        res.writeHead(429, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'account suspended due to insufficient balance', type: 'exceeded_current_quota_error', token: 'sk-synthetic-secret' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      if (providerMode === 'long-document') {
        const turn = providerRequests.length
        const name = turn === 1 ? 'tool_search' : 'read_uploaded_text'
        const args = turn === 1 ? { query: 'read_uploaded_text' } : { id: longDocumentId, offset: (turn - 2) * 8000, ...(turn > 2 ? { version: longDocumentVersion } : {}) }
        const delta = turn <= 5 ? { reasoning_content: 'Read the next part of the attachment.', tool_calls: [{ index: 0, id: `long-${turn}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } : { content: 'Long document processed.' }
        res.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`)
        return
      }
      if (providerMode === 'browser-fixture') {
        const delta = providerRequests.length === 1
          ? { tool_calls: [{ index: 0, id: 'browser-test-1', type: 'function', function: { name: 'browser', arguments: JSON.stringify({ action: 'navigate', url: browserFixtureUrl }) } }] }
          : providerRequests.length === 2
            ? { tool_calls: [{ index: 0, id: 'browser-test-2', type: 'function', function: { name: 'browser', arguments: JSON.stringify({ action: 'read' }) } }] }
            : { content: 'Fixture reviewed.' }
        res.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`)
        return
      }
      if (providerMode === 'disconnect') {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Partial reply' } }] })}\n\n`)
        setTimeout(() => res.destroy(), 30)
        return
      }
      if (providerMode === 'stall') {
        res.on('close', () => { providerDisconnected = true })
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Partial answer' }, finish_reason: null }] })}\n\n`)
        return
      }
      if (providerMode === 'usage-final') {
        res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Answer' }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } })}`)
        return
      }
      if (providerMode === 'reasoning-final') {
        const delta = providerRequests.length === 1
          ? { reasoning_content: 'final-reasoning-marker', tool_calls: [{ index: 0, id: 'final-reasoning-tool', type: 'function', function: { name: 'file_read', arguments: JSON.stringify({ path: 'input.txt' }) } }] }
          : { content: 'Read completed.' }
        res.end(`data: ${JSON.stringify({ choices: [{ delta }] })}`)
        return
      }
      if (providerMode === 'goal-propose') {
        const delta = providerRequests.length === 1
          ? { tool_calls: [{ index: 0, id: 'proposal-call', type: 'function', function: { name: 'propose_goal', arguments: JSON.stringify({ objective: '完成测试项目', acceptance: '验证结果' }) } }] }
          : { content: 'Proposal checked.' }
        res.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: null }] })}\n\ndata: [DONE]\n\n`)
        return
      }
      if (providerMode === 'write-read') {
        const n = providerRequests.length
        const delta = n === 1 || n === 2
          ? { ...(n === 1 ? { content: '我先写入文件。' } : {}), tool_calls: [{ index: 0, id: n === 1 ? 'write-long' : 'read-long', type: 'function', function: { name: n === 1 ? 'file_write' : 'file_read', arguments: JSON.stringify(n === 1 ? { path: join(isolation.root, 'long-goal.txt'), content: '内容'.repeat(600) } : { path: join(isolation.root, 'long-goal.txt'), maxLength: 5000 }) } }] }
          : { content: n === 3 ? '已写入并读取。\n<goal_report>{"action":"continue","evidence_call_ids":["read-long"]}</goal_report>' : '下一轮已开始' }
        res.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`)
        return
      }
      if (providerMode === 'research' || providerMode === 'research-fetch') {
        const n = providerRequests.length
        const delta = n === 1
          ? { tool_calls: [{ index: 0, id: 'search-call', type: 'function', function: { name: providerMode === 'research' ? 'web_search' : 'web_fetch', arguments: JSON.stringify(providerMode === 'research' ? { query: 'example research' } : { url: 'https://example.com/' }) } }] }
          : { content: n === 2 ? '已检索资料。\n<goal_report>{"action":"continue","evidence_call_ids":["search-call"]}</goal_report>' : '继续分析检索结果' }
        res.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`)
        return
      }
      const isRead = providerMode === 'file-read' || providerMode === 'goal-continue' || providerMode === 'bad-args'
      const toolName = isRead ? 'file_read' : ['write-invalid', 'write-ok'].includes(providerMode) ? 'file_write' : providerMode === 'approval' ? 'file_delete' : 'ask_user'
      const toolArgs = isRead ? { path: 'input.txt' } : providerMode === 'write-invalid' ? { path: join(isolation.root, 'never-written.txt') } : providerMode === 'write-ok' ? { path: join(isolation.root, 'written.txt'), content: 'fixture content' } : providerMode === 'approval' ? { path: 'protected.txt' } : { question: 'Choose an option', options: [{ label: 'A' }] }
      const delta = ['file-read', 'goal-continue', 'bad-args', 'write-invalid', 'write-ok', 'approval', 'question'].includes(providerMode) && providerRequests.length === 1
        ? { reasoning_content: 'Use the requested tool.', tool_calls: [{ index: 0, id: 'tool-test-1', type: 'function', function: { name: toolName, arguments: providerMode === 'bad-args' ? '{' : JSON.stringify(toolArgs) } }] }
        : { content: ['goal-continue', 'bad-args'].includes(providerMode) && providerRequests.length === 2 ? '已读取文件。\n<goal_report>{"action":"continue","evidence_call_ids":["tool-test-1"]}</goal_report>' : providerMode === 'file-read' ? 'Read completed.' : 'Local model answer' }
      res.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`)
    })
  })
  await new Promise<void>((resolveListen) => provider.listen(0, '127.0.0.1', resolveListen))
  const providerUrl = `http://127.0.0.1:${(provider.address() as { port: number }).port}`
  process.env.DB_PATH = join(isolation.root, 'test.db')
  process.env.WORKSPACE_DIR = isolation.root
  process.env.DEEPSEEK_BASE_URL = providerUrl
  process.env.OPENAI_KEY = 'local-test-only'
  process.env.DEEPSEEK_MODEL = 'deepseek-chat'
  const database = await import('./database')
  database.initDatabase()
  db = database.getDB()
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('memoryEnabled', 'false')").run()
  const { chatRouter } = await import('../routes/chat')
  // Uploads must stay in the disposable test directory, not the checkout.
  const cwd = vi.spyOn(process, 'cwd').mockReturnValue(isolation.root)
  let uploadRouter: (typeof import('../routes/upload'))['uploadRouter']
  try { uploadRouter = (await import('../routes/upload')).uploadRouter } finally { cwd.mockRestore() }
  const app = new Koa().use(bodyParser()).use(uploadRouter.routes()).use(chatRouter.routes())
  chatServer = app.listen(0, '127.0.0.1')
  await new Promise<void>((resolveListen) => chatServer.once('listening', resolveListen))
  baseUrl = `http://127.0.0.1:${(chatServer.address() as { port: number }).port}`
  // Fail closed if any component unexpectedly attempts an external request.
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    if (providerMode === 'research-fetch' && url.startsWith('https://r.jina.ai/')) return Promise.resolve(researchFetchSuccess ? new Response('Title: Example\nURL Source: https://example.com/\nMarkdown Content:\nA sufficiently long page body for the isolated research test.') : new Response('', { status: 503 }))
    const liveOrigins = ['https://api.deepseek.com', 'https://api.moonshot.cn']
    const allowedLive = process.env.SC_TEST_LIVE_GOAL === '1' && liveOrigins.some(origin => url.startsWith(`${origin}/`))
    if (!url.startsWith(`${providerUrl}/`) && !url.startsWith(`${baseUrl}/`) && !allowedLive) throw new Error('external network disabled for integration test')
    return originalFetch(input, init)
  }) as typeof fetch
  remote = await import('./remote-task-bridge')
})

afterAll(async () => {
  globalThis.fetch = originalFetch
  provider?.closeAllConnections()
  if (chatServer) await new Promise<void>((resolveClose) => chatServer.close(() => resolveClose()))
  if (provider) await new Promise<void>((resolveClose) => provider.close(() => resolveClose()))
  db?.close()
  for (const key of ['DB_PATH', 'WORKSPACE_DIR', 'DEEPSEEK_BASE_URL', 'OPENAI_KEY', 'DEEPSEEK_MODEL']) {
    if (originalEnv[key] === undefined) delete process.env[key]
    else process.env[key] = originalEnv[key]
  }
  if (isolation.root) rmSync(isolation.root, { recursive: true, force: true })
})

describe('real agent bridge', () => {
  it('cancels the upstream comparison request when the browser disconnects', async () => {
    providerRequests = []; providerMode = 'stall'; providerDisconnected = false
    const providerUrl = `http://127.0.0.1:${(provider.address() as { port: number }).port}`
    const controller = new AbortController()
    try {
      const response = await fetch(`${baseUrl}/api/chat/compare-stream`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: '比较' }], models: ['test-model'], providerConfigs: [{ model: 'test-model', baseUrl: providerUrl, apiKey: 'fixture' }] }), signal: controller.signal })
      expect(response.status).toBe(200)
      await vi.waitFor(() => expect(providerRequests.length).toBe(1))
      controller.abort()
      await response.text().catch(() => '')
      await vi.waitFor(() => expect(providerDisconnected).toBe(true))
    } finally { controller.abort(); providerMode = 'answer'; providerRequests = [] }
  })
  it('keeps failed and interrupted models distinct from successful streaming comparisons', async () => {
    providerRequests = []; providerMode = 'compare-mixed'
    const providerUrl = `http://127.0.0.1:${(provider.address() as { port: number }).port}`
    const models = ['ok', 'bad', 'partial']
    try {
      const response = await fetch(`${baseUrl}/api/chat/compare-stream`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: '比较' }], models, providerConfigs: models.map(model => ({ model, baseUrl: providerUrl, apiKey: 'fixture' })) }), signal: AbortSignal.timeout(10000) })
      expect(response.status).toBe(200)
      const body = await response.text()
      expect(body).not.toContain('sk-synthetic-secret')
      const events = body.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)))
      expect(events).toContainEqual(expect.objectContaining({ t: 'd', id: 'ls-ok', text: '完整回答' }))
      expect(events).toContainEqual(expect.objectContaining({ t: 'done', id: 'ls-ok' }))
      expect(events.find(event => event.t === 'done' && event.id === 'ls-ok')).not.toHaveProperty('error')
      expect(events.find(event => event.t === 'done' && event.id === 'ls-bad')?.error).toContain('余额不足')
      expect(events).toContainEqual(expect.objectContaining({ t: 'd', id: 'ls-partial', text: '部分回答' }))
      expect(events.find(event => event.t === 'done' && event.id === 'ls-partial')?.error).toContain('响应中断')
      expect(events).toContainEqual({ t: 'end' })
    } finally { providerMode = 'answer'; providerRequests = [] }
  })
  it.each(['/api/chat/stream', '/api/chat/'])('returns a safe provider error and correct HTTP status from %s', async path => {
    providerRequests = []; providerMode = 'billing-429'
    try {
      const response = await fetch(`${baseUrl}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: 'test' }] }), signal: AbortSignal.timeout(10000) })
      expect(response.status).toBe(429)
      const body = await response.json() as { error: string; reason: string }
      expect(body.reason).toBe('billing')
      expect(body.error).toMatch(/余额不足|额度已用尽/)
      expect(JSON.stringify(body)).not.toContain('sk-synthetic-secret')
      expect(providerRequests).toHaveLength(1)
    } finally { providerMode = 'answer'; providerRequests = [] }
  })
  it('shows exhausted balance instead of transient rate limiting for a provider 429', async () => {
    providerRequests = []; providerMode = 'billing-429'
    const sessionId = 'goal-billing-429'
    db.prepare('INSERT INTO sessions (id, title, workspace_dir) VALUES (?, ?, ?)').run(sessionId, 'Goal', isolation.root)
    const { createPersistentGoal, getOpenPersistentGoal, listGoalEvents } = await import('./persistent-goals')
    const { createGoalRuntime } = await import('./goal-runtime')
    const { handleAgentChat } = await import('./chat')
    const { requestStop } = await import('./agent')
    const goal = createPersistentGoal(db, sessionId, '验证服务商余额错误')
    const runtime = createGoalRuntime(db, { handler: handleAgentChat, requestStop, currentAccount: () => 'test-account' })
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await runtime.start(sessionId, goal.id, goal.version)!.completion
      const saved = getOpenPersistentGoal(db, sessionId)
      expect(saved?.status).toBe('interrupted')
      expect(saved?.last_result).toContain('余额或额度不足')
      expect(saved?.last_result).not.toContain('限制了请求')
      expect(JSON.stringify(listGoalEvents(db, sessionId, goal.id, 0))).not.toContain('sk-synthetic-secret')
      expect(JSON.stringify(warnings.mock.calls)).not.toContain('sk-synthetic-secret')
      expect(JSON.stringify(warnings.mock.calls)).toContain('billing')
      expect(providerRequests).toHaveLength(1)
      await waitForTaskLog('验证服务商余额错误')
    } finally { warnings.mockRestore(); providerMode = 'answer'; providerRequests = [] }
  })
  it.each([false, true])('honors goal proposal availability through the actual agent loop (available=%s)', async (available) => {
    providerRequests = []; providerMode = 'goal-propose'
    const sessionId = `goal-proposal-${available}`
    db.prepare('INSERT INTO sessions (id, title, workspace_dir) VALUES (?, ?, ?)').run(sessionId, 'Goal', isolation.root)
    try {
      const response = await fetch(`${baseUrl}/api/chat/agent`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId, goalProposalAvailable: available, messages: [{ role: 'user', content: `Goal proposal fixture ${available}` }] }),
        signal: AbortSignal.timeout(10000),
      })
      expect(response.status).toBe(200)
      await response.text()
      const prompt = providerRequests[0].messages?.find(message => message.role === 'system')?.content
      if (available) expect(String(prompt)).toContain('Proposing a persistent goal')
      else expect(String(prompt)).not.toContain('Proposing a persistent goal')
      const { getOpenPersistentGoal } = await import('./persistent-goals')
      const goal = getOpenPersistentGoal(db, sessionId)
      if (available) expect(goal).toMatchObject({ objective: '完成测试项目', status: 'paused', source: 'ai' })
      else expect(goal).toBeUndefined()
      expect(providerRequests[1].messages?.some(message => message.role === 'tool' && String(message.content).includes(available ? '已暂停' : '未创建目标'))).toBe(true)
      await waitForTaskLog(`Goal proposal fixture ${available}`)
    } finally { providerMode = 'answer'; providerRequests = [] }
  })
  it('preserves unterminated final reasoning for the client and the next tool turn', async () => {
    providerRequests = []; providerMode = 'reasoning-final'
    writeFileSync(join(isolation.root, 'input.txt'), 'isolated fixture contents')
    const events: Array<{ type: string; event?: unknown; data?: unknown }> = []
    try {
      const result = await remote.runRemoteTask({ db, accountId: 'test-account', taskId: 'reasoning-final', prompt: 'Read input.txt with reasoning', baseUrl, onEvent: (event) => events.push(event) })
      expect(result.status).toBe('completed')
      expect(providerRequests).toHaveLength(2)
      expect(providerRequests[1].messages?.some((message) => message.role === 'assistant' && message.reasoning_content === 'final-reasoning-marker')).toBe(true)
      expect(JSON.stringify(events)).toContain('final-reasoning-marker')
      await waitForTaskLog('Read input.txt with reasoning')
    } finally { providerMode = 'answer'; providerRequests = [] }
  })
  it('records provider usage when the final SSE line has no trailing newline', async () => {
    providerRequests = []; providerMode = 'usage-final'
    const sessionId = 'goal-final-usage'
    db.prepare('INSERT INTO sessions (id, title, workspace_dir) VALUES (?, ?, ?)').run(sessionId, 'Goal', isolation.root)
    const { createPersistentGoal, listGoalRuns } = await import('./persistent-goals')
    const { createGoalRuntime } = await import('./goal-runtime')
    const { handleAgentChat } = await import('./chat')
    const { requestStop } = await import('./agent')
    const goal = createPersistentGoal(db, sessionId, '检查流末用量')
    const runtime = createGoalRuntime(db, { handler: handleAgentChat, requestStop, currentAccount: () => 'test-account' })
    try {
      await runtime.start(sessionId, goal.id, goal.version)!.completion
      expect(listGoalRuns(db, sessionId, goal.id)[0].reported_tokens).toBe(18)
      await waitForTaskLog('检查流末用量')
    } finally { providerMode = 'answer'; providerRequests = [] }
  })
  it('sends the required Kimi K3 temperature through the actual Agent loop', async () => {
    providerRequests = []; providerMode = 'answer'
    const sessionId = 'goal-kimi-temperature'
    db.prepare('INSERT INTO sessions (id, title, workspace_dir) VALUES (?, ?, ?)').run(sessionId, 'Goal', isolation.root)
    const response = await fetch(`${baseUrl}/api/chat/agent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId, model: 'kimi-k3', messages: [{ role: 'user', content: 'Temperature fixture' }] }), signal: AbortSignal.timeout(10000) })
    await response.text()
    expect(providerRequests[0]?.temperature).toBe(1)
    await waitForTaskLog('Temperature fixture')
  })
  it.each([true, false])('continues after webpage reading only when it yields content: %s', async success => {
    providerRequests = []; providerMode = 'research-fetch'; researchFetchSuccess = success
    const sessionId = `goal-fetch-${success}`
    db.prepare('INSERT INTO sessions (id, title, workspace_dir) VALUES (?, ?, ?)').run(sessionId, 'Goal', isolation.root)
    const { createPersistentGoal, listGoalEvents } = await import('./persistent-goals')
    const { createGoalRuntime } = await import('./goal-runtime')
    const { handleAgentChat } = await import('./chat')
    const { requestStop } = await import('./agent')
    const goal = createPersistentGoal(db, sessionId, `隔离网页验证 ${success}`)
    const runtime = createGoalRuntime(db, { handler: handleAgentChat, requestStop, currentAccount: () => 'test-account' })
    try {
      await runtime.start(sessionId, goal.id, goal.version)!.completion
      const events = listGoalEvents(db, sessionId, goal.id, 0)
      expect(events.some(event => event.event === 'goal_turn')).toBe(success)
      expect(providerRequests.length).toBe(success ? 3 : 2)
      await waitForTaskLog(`隔离网页验证 ${success}`)
    } finally { providerMode = 'answer'; providerRequests = []; researchFetchSuccess = false }
  })
  it.each([true, false])('continues research only when search produced valid evidence: %s', async success => {
    providerRequests = []; providerMode = 'research'
    const sessionId = `goal-research-${success}`
    db.prepare('INSERT INTO sessions (id, title, workspace_dir) VALUES (?, ?, ?)').run(sessionId, 'Goal', isolation.root)
    const { SEARCH_PROVIDERS } = await import('./search-providers')
    const original = [...SEARCH_PROVIDERS]
    SEARCH_PROVIDERS.splice(0, SEARCH_PROVIDERS.length, { name: 'fixture', enabled: async () => true, search: async () => success ? [{ title: '来源', url: 'https://example.com/source', description: '本地模拟结果' }] : [] })
    const { createPersistentGoal, listGoalEvents } = await import('./persistent-goals')
    const { createGoalRuntime } = await import('./goal-runtime')
    const { handleAgentChat } = await import('./chat')
    const { requestStop } = await import('./agent')
    const goal = createPersistentGoal(db, sessionId, `隔离搜索验证 ${success}`)
    const runtime = createGoalRuntime(db, { handler: handleAgentChat, requestStop, currentAccount: () => 'test-account' })
    try {
      await runtime.start(sessionId, goal.id, goal.version)!.completion
      const events = listGoalEvents(db, sessionId, goal.id, 0)
      expect(events.some(event => event.event === 'goal_turn')).toBe(success)
      expect(providerRequests.length).toBe(success ? 3 : 2)
      expect(events.every(event => !('networkEvidence' in event.payload) && !('networkHash' in event.payload))).toBe(true)
      await waitForTaskLog(`隔离搜索验证 ${success}`)
    } finally { SEARCH_PROVIDERS.splice(0, SEARCH_PROVIDERS.length, ...original); providerMode = 'answer'; providerRequests = [] }
  })
  it('continues a goal after a longer file is written and fully read back', async () => {
    providerRequests = []; providerMode = 'write-read'
    db.prepare("INSERT OR REPLACE INTO settings (key,value) VALUES ('permissionTier','accept-edits')").run()
    db.prepare('INSERT INTO sessions (id, title, workspace_dir, permission_level) VALUES (?, ?, ?, ?)').run('goal-long-write', 'Goal', isolation.root, 'workspace-only')
    const { createPersistentGoal, listGoalEvents, getOpenPersistentGoal } = await import('./persistent-goals')
    const { createGoalRuntime } = await import('./goal-runtime')
    const { handleAgentChat } = await import('./chat')
    const { requestStop } = await import('./agent')
    const goal = createPersistentGoal(db, 'goal-long-write', '验证较长文件的持续任务')
    const runtime = createGoalRuntime(db, { handler: handleAgentChat, requestStop, currentAccount: () => 'test-account' })
    try {
      await runtime.start('goal-long-write', goal.id, goal.version)!.completion
      expect(readFileSync(join(isolation.root, 'long-goal.txt'), 'utf8')).toBe('内容'.repeat(600))
      expect(providerRequests.length).toBeGreaterThanOrEqual(4)
      const events = listGoalEvents(db, 'goal-long-write', goal.id, 0)
      expect(events.some(event => event.event === 'goal_turn')).toBe(true)
      expect(events.every(event => !('readbackHash' in event.payload))).toBe(true)
      const completedMessages = events.filter(event => event.event === 'content')
      const chunks = events.filter(event => event.event === 'content_chunk')
      const itemEnds = events.filter(event => event.event === 'response_item_completed')
      expect(itemEnds.some(event => event.payload.disposition === 'tool_calls')).toBe(true)
      expect(itemEnds.some(event => event.payload.disposition === 'reply')).toBe(true)
      for (const end of itemEnds) expect(chunks.some(chunk => chunk.payload.itemId === end.payload.itemId && chunk.payload.turnId === end.payload.turnId)).toBe(true)
      expect(completedMessages.length).toBeGreaterThanOrEqual(2)
      for (const message of completedMessages) {
        expect(message.payload).toMatchObject({ phase: 'unknown', runId: expect.any(String), turnId: expect.any(String), itemId: expect.any(String) })
        expect(chunks.some(chunk => chunk.payload.itemId === message.payload.itemId && chunk.payload.turnId === message.payload.turnId)).toBe(true)
      }
      expect(new Set(completedMessages.map(message => message.payload.turnId)).size).toBe(completedMessages.length)
      expect(getOpenPersistentGoal(db, 'goal-long-write')?.last_result).toContain('下一轮已开始')
      await waitForTaskLog('验证较长文件的持续任务')
    } finally { providerMode = 'answer'; providerRequests = []; db.prepare("DELETE FROM settings WHERE key = 'permissionTier'").run() }
  })
  it.each(['missing', 'malformed', 'no-messages', 'invalid-versions'])('does not start a new run when the %s checkpoint cannot be resumed', async kind => {
    providerRequests = []; providerMode = 'answer'
    const sessionId = `resume-bad-${kind}`, fixture = join(isolation.root, `resume-bad-${kind}.json`)
    db.prepare('INSERT INTO sessions (id,title,workspace_dir) VALUES (?,?,?)').run(sessionId, 'Resume', isolation.root)
    if (kind === 'malformed') writeFileSync(fixture, '{broken')
    if (kind === 'no-messages') writeFileSync(fixture, JSON.stringify({ id: 'bad', turn: 1 }))
    if (kind === 'invalid-versions') writeFileSync(fixture, JSON.stringify({ id: 'bad', turn: 1, messages: [{ role: 'user', content: 'Old' }], attachmentVersions: { file: 'invalid' } }))
    const response = await fetch(`${baseUrl}/api/chat/agent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId, resumeCheckpoint: fixture, messages: [{ role: 'user', content: 'Resume invalid task' }] }), signal: AbortSignal.timeout(10000) })
    const body = await response.text()
    expect(body).toContain('Failed to resume checkpoint')
    expect(body).toMatch(/event: done\ndata: .*"finished":false.*"reason":"checkpoint_invalid"/)
    expect(providerRequests).toHaveLength(0)
  })
  it('preserves historical checkpoint records after a resumed task is stopped again', async () => {
    providerRequests = []; providerMode = 'stall'
    const sessionId = 'resume-stop-again', fixture = join(isolation.root, 'resume-stop-fixture.json')
    const historicalFile = { name: 'old.txt', path: join(isolation.root, 'old.txt'), mime: 'text/plain', size: 3 }
    const attachmentVersions = { 'attachment-one': 'a'.repeat(64) }
    db.prepare('INSERT INTO sessions (id,title,workspace_dir) VALUES (?,?,?)').run(sessionId, 'Resume', isolation.root)
    writeFileSync(fixture, JSON.stringify({ id: 'old', turn: 1, messages: [{ role: 'user', content: 'Earlier task' }], createdFiles: [historicalFile], totalToolCalls: ['file_read'], attachmentVersions }))
    try {
      const response = await fetch(`${baseUrl}/api/chat/agent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId, resumeCheckpoint: fixture, attachmentVersions: { 'attachment-one': 'b'.repeat(64) }, messages: [{ role: 'user', content: 'Resume then stop fixture' }] }), signal: AbortSignal.timeout(10000) })
      await vi.waitFor(() => expect(providerRequests.length).toBeGreaterThan(0))
      const { requestStop } = await import('./agent')
      requestStop(sessionId)
      const body = await response.text()
      const frame = /event: checkpoint_available\ndata: (.+)/.exec(body)
      expect(frame).toBeTruthy()
      const event = JSON.parse(frame![1])
      const saved = JSON.parse(readFileSync(event.checkpointPath, 'utf8'))
      expect(saved.createdFiles).toEqual([historicalFile])
      expect(saved.attachmentVersions).toEqual(attachmentVersions)
      expect(saved.totalToolCalls).toContain('file_read')
      expect(body).not.toContain('任务完成，共产生 1 个文件')
      expect(body).toMatch(/event: done\ndata: .*"finished":false/)
      await waitForTaskLog('Resume then stop fixture')
    } finally { providerMode = 'answer'; providerRequests = [] }
  })
  it.each(['resume-by-id', 'resume-by-id.json'])('resolves checkpoint %s from the configured workspace', async checkpoint => {
    providerRequests = []; providerMode = 'answer'
    const sessionId = `session-${checkpoint}`
    db.prepare('INSERT INTO sessions (id,title,workspace_dir) VALUES (?,?,?)').run(sessionId, 'Resume', isolation.root)
    const dir = join(isolation.root, 'data', 'checkpoints')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'resume-by-id.json'), JSON.stringify({ id: 'resume-by-id', turn: 1, messages: [{ role: 'user', content: 'Earlier task' }], createdFiles: [], totalToolCalls: [] }))
    const response = await fetch(`${baseUrl}/api/chat/agent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId, resumeCheckpoint: checkpoint, messages: [{ role: 'user', content: `Resume ${checkpoint}` }] }), signal: AbortSignal.timeout(10000) })
    const body = await response.text()
    expect(body).toContain('event: checkpoint_resumed')
    expect(body).not.toContain('Failed to resume checkpoint')
    await waitForTaskLog(`Resume ${checkpoint}`)
  })
  it('retains checkpoint artifacts and tool count through a resumed agent run', async () => {
    providerRequests = []; providerMode = 'answer'
    const sessionId = 'resume-artifacts', fixture = join(isolation.root, 'resume-fixture.json')
    db.prepare('INSERT INTO sessions (id,title,workspace_dir) VALUES (?,?,?)').run(sessionId, 'Resume', isolation.root)
    writeFileSync(fixture, JSON.stringify({ id: 'old-checkpoint', turn: 1, messages: [{ role: 'user', content: 'Earlier task' }], createdFiles: [{ name: 'existing.txt', path: join(isolation.root, 'existing.txt'), mime: 'text/plain', size: 4 }], totalToolCalls: ['file_write'], timestamp: new Date().toISOString() }))
    const response = await fetch(`${baseUrl}/api/chat/agent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId, resumeCheckpoint: fixture, messages: [{ role: 'user', content: 'Resume fixture task' }] }), signal: AbortSignal.timeout(10000) })
    const body = await response.text()
    expect(body).toMatch(/event: checkpoint_resumed\ndata: .*"savedFiles":1.*"toolCalls":1/)
    expect(body).not.toContain('任务完成，共产生 1 个文件')
    expect(body).toMatch(/event: delivery_summary\ndata: .*"artifactCount":0/)
    await waitForTaskLog('Resume fixture task')
  })
  it('resumes an older checkpoint without artifact or tool arrays', async () => {
    providerRequests = []; providerMode = 'answer'
    const sessionId = 'resume-legacy', fixture = join(isolation.root, 'resume-legacy.json')
    db.prepare('INSERT INTO sessions (id,title,workspace_dir) VALUES (?,?,?)').run(sessionId, 'Resume', isolation.root)
    writeFileSync(fixture, JSON.stringify({ id: 'old', turn: 1, messages: [{ role: 'user', content: 'Earlier task' }] }))
    const response = await fetch(`${baseUrl}/api/chat/agent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId, resumeCheckpoint: fixture, messages: [{ role: 'user', content: 'Resume legacy fixture' }] }), signal: AbortSignal.timeout(10000) })
    const body = await response.text()
    expect(body).toMatch(/event: checkpoint_resumed\ndata: .*"savedFiles":0.*"toolCalls":0/)
    expect(body).toContain('Local model answer')
    expect(body).not.toContain('Failed to resume checkpoint')
    await waitForTaskLog('Resume legacy fixture')
  })
  it('records one artifact with the actual path and size after a successful write', async () => {
    providerRequests = []; providerMode = 'write-ok'
    db.prepare("INSERT OR REPLACE INTO settings (key,value) VALUES ('permissionTier','accept-edits')").run()
    db.prepare('INSERT INTO sessions (id, title, workspace_dir, permission_level) VALUES (?, ?, ?, ?)').run('goal-write-ok', 'Goal', isolation.root, 'workspace-only')
    const { createPersistentGoal, listGoalEvents } = await import('./persistent-goals')
    const { createGoalRuntime } = await import('./goal-runtime')
    const { handleAgentChat } = await import('./chat')
    const { requestStop } = await import('./agent')
    const goal = createPersistentGoal(db, 'goal-write-ok', 'Hello write fixture')
    const runtime = createGoalRuntime(db, { handler: handleAgentChat, requestStop, currentAccount: () => 'test-account' })
    try {
      await runtime.start('goal-write-ok', goal.id, goal.version)!.completion
      const events = listGoalEvents(db, 'goal-write-ok', goal.id, 0)
      const created = events.filter(event => event.event === 'file_created')
      expect(created).toHaveLength(1)
      expect(created[0].payload).toMatchObject({ path: join(isolation.root, 'written.txt'), size: Buffer.byteLength('fixture content') })
      expect(db.prepare('SELECT path, size FROM artifacts WHERE session_id = ?').all('goal-write-ok')).toEqual([{ path: join(isolation.root, 'written.txt'), size: Buffer.byteLength('fixture content') }])
      expect(readFileSync(join(isolation.root, 'written.txt'), 'utf8')).toBe('fixture content')
      await waitForTaskLog('Hello write fixture')
    } finally { providerMode = 'answer'; providerRequests = []; db.prepare("DELETE FROM settings WHERE key = 'permissionTier'").run() }
  })
  it('reports the actual action when an artifact path is recreated', async () => {
    providerRequests = []; providerMode = 'write-ok'
    const file = join(isolation.root, 'written.txt')
    rmSync(file, { force: true })
    db.prepare("INSERT OR REPLACE INTO settings (key,value) VALUES ('permissionTier','accept-edits')").run()
    db.prepare('INSERT INTO sessions (id, title, workspace_dir, permission_level) VALUES (?, ?, ?, ?)').run('artifact-recreated', 'Artifact', isolation.root, 'workspace-only')
    db.prepare("INSERT INTO artifacts (id, session_id, name, path, mime, size, action, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))").run('old-artifact', 'artifact-recreated', 'old-name', file, 'old/type', 0, 'updated')
    try {
      const response = await fetch(`${baseUrl}/api/chat/agent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: 'artifact-recreated', messages: [{ role: 'user', content: 'Recreate artifact fixture' }] }), signal: AbortSignal.timeout(10000) })
      const body = await response.text()
      expect(body).toMatch(/event: file_created\ndata: .*"action":"created"/)
      expect(body).toContain('产出或更新 1 个文件')
      expect(db.prepare('SELECT name, mime, action FROM artifacts WHERE id = ?').get('old-artifact')).toEqual({ name: 'written.txt', mime: 'text/plain', action: 'created' })
      await waitForTaskLog('Recreate artifact fixture')
    } finally { providerMode = 'answer'; providerRequests = []; db.prepare("DELETE FROM settings WHERE key = 'permissionTier'").run() }
  })
  it('does not report an artifact when file_write fails validation', async () => {
    providerRequests = []; providerMode = 'write-invalid'
    db.prepare("INSERT OR REPLACE INTO settings (key,value) VALUES ('permissionTier','accept-edits')").run()
    db.prepare('INSERT INTO sessions (id, title, workspace_dir, permission_level) VALUES (?, ?, ?, ?)').run('goal-write-invalid', 'Goal', isolation.root, 'workspace-only')
    const { createPersistentGoal, listGoalEvents } = await import('./persistent-goals')
    const { createGoalRuntime } = await import('./goal-runtime')
    const { handleAgentChat } = await import('./chat')
    const { requestStop } = await import('./agent')
    const goal = createPersistentGoal(db, 'goal-write-invalid', 'Hello validate file output')
    const runtime = createGoalRuntime(db, { handler: handleAgentChat, requestStop, currentAccount: () => 'test-account' })
    try {
      await runtime.start('goal-write-invalid', goal.id, goal.version)!.completion
      const events = listGoalEvents(db, 'goal-write-invalid', goal.id, 0)
      expect(events.some(event => event.event === 'tool_result' && String((event.payload as any).content).includes('❌'))).toBe(true)
      expect(events.find(event => event.event === 'tool_result')?.payload).toMatchObject({ status: 'error' })
      expect(events.some(event => event.event === 'file_created')).toBe(false)
      expect(db.prepare('SELECT count(*) AS n FROM artifacts WHERE session_id = ?').get('goal-write-invalid')).toEqual({ n: 0 })
      expect(existsSync(join(isolation.root, 'never-written.txt'))).toBe(false)
      await waitForTaskLog('Hello validate file output')
    } finally { providerMode = 'answer'; providerRequests = []; db.prepare("DELETE FROM settings WHERE key = 'permissionTier'").run() }
  })
  it.skipIf(process.env.SC_TEST_LIVE_GOAL !== '1' || process.env.SC_TEST_LIVE_PROVIDER !== 'kimi')('answers a follow-up about a closed goal using a live model', async () => {
    const Database = (await import('better-sqlite3')).default
    const sourcePath = process.env.SC_TEST_SOURCE_DB
    if (!sourcePath) throw new Error('SC_TEST_SOURCE_DB is required for the opt-in live test')
    const source = new Database(sourcePath, { readonly: true, fileMustExist: true })
    const configured = source.prepare("SELECT api_key, base_url FROM custom_providers WHERE id = 'preset-kimi'").get() as { api_key?: string; base_url?: string } | undefined
    source.close()
    if (!configured?.api_key || !configured.base_url || new URL(configured.base_url).origin !== 'https://api.moonshot.cn') throw new Error('live model configuration unavailable')
    const providerId = 'goal-followup-provider', modelId = 'a3333333-3333-4333-8333-333333333333'
    db.prepare('INSERT INTO custom_providers (id, name, provider_key, base_url, api_key) VALUES (?, ?, ?, ?, ?)').run(providerId, 'Goal QA', providerId, configured.base_url, configured.api_key)
    db.prepare('INSERT INTO custom_models (id, provider_id, model_id, display_name) VALUES (?, ?, ?, ?)').run(modelId, providerId, 'kimi-k3', 'Goal QA')
    const sessionId = 'goal-live-followup'
    db.prepare('INSERT INTO sessions (id, title, workspace_dir, permission_level) VALUES (?, ?, ?, ?)').run(sessionId, 'Goal QA', isolation.root, 'workspace-only')
    const { createPersistentGoal, claimGoalRun, settleGoalRun, getOpenPersistentGoal, completeStoppedGoal } = await import('./persistent-goals')
    const goal = createPersistentGoal(db, sessionId, '完成隔离示例任务')
    const run = claimGoalRun(db, sessionId, goal.id, goal.version)!
    settleGoalRun(db, goal.id, run, 'paused', '隔离测试的唯一校验码是 ZEBRA_4827。')
    expect(completeStoppedGoal(db, sessionId, goal.id, getOpenPersistentGoal(db, sessionId)!.version)).toBe(true)
    isolation.rejectAllTools = true
    // Provider errors can contain account identifiers; keep them out of test logs.
    const suppressProviderErrorLog = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const response = await fetch(`${baseUrl}/api/chat/agent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId, model: modelId, messages: [{ role: 'user', content: '刚才已结束的目标结果里，唯一校验码是什么？只回答校验码。' }] }), signal: AbortSignal.timeout(60000) })
      expect(response.status).toBe(200)
      const output = await response.text()
      expect(output.includes('ZEBRA_4827')).toBe(true)
      expect(output.includes('event: tool_call')).toBe(false)
      expect(/event: done\ndata: .*"finished":true/.test(output)).toBe(true)
      await waitForTaskLog('唯一校验码是什么')
    } finally { isolation.rejectAllTools = false; suppressProviderErrorLog.mockRestore() }
  }, 90000)

  it.skipIf(process.env.SC_TEST_LIVE_GOAL !== '1')('continues a two-stage read-only goal against a live model', async () => {
    const Database = (await import('better-sqlite3')).default
    const sourcePath = process.env.SC_TEST_SOURCE_DB
    if (!sourcePath) throw new Error('SC_TEST_SOURCE_DB is required for the opt-in live test')
    const source = new Database(sourcePath, { readonly: true, fileMustExist: true })
    const useKimi = process.env.SC_TEST_LIVE_PROVIDER === 'kimi'
    const configured = useKimi ? source.prepare("SELECT api_key, base_url FROM custom_providers WHERE id = 'preset-kimi'").get() as { api_key?: string; base_url?: string } | undefined : undefined
    const apiKey = useKimi ? configured?.api_key : (source.prepare("SELECT value FROM settings WHERE key = 'apiKey'").get() as { value?: string } | undefined)?.value
    const liveBase = useKimi ? configured?.base_url || '' : 'https://api.deepseek.com'
    const liveModel = useKimi ? 'kimi-k3' : 'deepseek-v4-pro'
    source.close()
    if (!apiKey) throw new Error('live model key unavailable')
    if (!['https://api.deepseek.com', 'https://api.moonshot.cn'].includes(new URL(liveBase).origin)) throw new Error('live model origin not allowed')
    const providerId = 'goal-live-provider', modelId = 'a1111111-1111-4111-8111-111111111111'
    db.prepare('INSERT INTO custom_providers (id, name, provider_key, base_url, api_key) VALUES (?, ?, ?, ?, ?)').run(providerId, 'Goal QA', providerId, liveBase, apiKey)
    db.prepare('INSERT INTO custom_models (id, provider_id, model_id, display_name) VALUES (?, ?, ?, ?)').run(modelId, providerId, liveModel, 'Goal QA')
    writeFileSync(join(isolation.root, 'first.txt'), 'FIRST_MARKER=ALPHA_521')
    writeFileSync(join(isolation.root, 'second.txt'), 'SECOND_MARKER=BETA_672')
    db.prepare('INSERT INTO sessions (id, title, workspace_dir, permission_level) VALUES (?, ?, ?, ?)').run('goal-live-qa', 'Goal QA', isolation.root, 'workspace-only')
    const { createPersistentGoal, getOpenPersistentGoal, listGoalEvents } = await import('./persistent-goals')
    const { createGoalRuntime } = await import('./goal-runtime')
    const { handleAgentChat } = await import('./chat')
    const { requestStop } = await import('./agent')
    const goal = createPersistentGoal(db, 'goal-live-qa', '只读测试：分两轮读取 first.txt 和 second.txt。没有上轮结果时只用 file_read 读取 first.txt 并结束本轮；有上轮结果后再读取 second.txt 并汇总。禁止写入、命令或其他操作。')
    const runtime = createGoalRuntime(db, { handler: handleAgentChat, requestStop, currentAccount: () => 'test-account' })
    await runtime.start('goal-live-qa', goal.id, goal.version, { model: modelId, language: 'zh-CN' })!.completion
    await waitForTaskLog('只读测试')
    const events: ReturnType<typeof listGoalEvents> = []
    for (let cursor = 0, page = 0; page < 100; page++) {
      const batch = listGoalEvents(db, 'goal-live-qa', goal.id, cursor)
      events.push(...batch)
      if (batch.length < 100) break
      cursor = batch[batch.length - 1].sequence
    }
    const saved = getOpenPersistentGoal(db, 'goal-live-qa')
    const diagnostic = { status: saved?.status, eventCount: events.length, toolNames: events.filter(event => event.event === 'tool_call').map(event => (event.payload as any).name), hasExpectedMarker: !!saved?.last_result.includes('BETA_672') }
    const turn = events.find(event => event.event === 'goal_turn')
    expect(turn, JSON.stringify(diagnostic)).toBeDefined()
    const reads = events.filter(event => event.event === 'tool_call' && (event.payload as any).name === 'file_read')
    const readFor = (file: string) => reads.find(event => {
      try { return String(JSON.parse(String((event.payload as any).arguments)).path || '').split('/').at(-1) === file } catch { return false }
    })
    const first = readFor('first.txt'), second = readFor('second.txt')
    expect(first, JSON.stringify(diagnostic)).toBeDefined()
    expect(second, JSON.stringify(diagnostic)).toBeDefined()
    expect(first!.sequence).toBeLessThan(turn!.sequence)
    expect(second!.sequence).toBeGreaterThan(turn!.sequence)
    for (const [call, marker] of [[first, 'ALPHA_521'], [second, 'BETA_672']] as const) {
      const result = events.find(event => event.event === 'tool_result' && (event.payload as any).tool_call_id === (call!.payload as any).id)
      expect(String((result?.payload as any)?.content || '')).toContain(marker)
    }
    expect(saved?.last_result).toContain('BETA_672')
  }, 90000)
  it.skipIf(process.env.SC_TEST_LIVE_GOAL !== '1' || process.env.SC_TEST_LIVE_PROVIDER !== 'kimi')('continues a verified write goal against a live model in an isolated workspace', async () => {
    const Database = (await import('better-sqlite3')).default
    const source = new Database(process.env.SC_TEST_SOURCE_DB!, { readonly: true, fileMustExist: true })
    const provider = source.prepare("SELECT api_key, base_url FROM custom_providers WHERE id = 'preset-kimi'").get() as { api_key?: string; base_url?: string } | undefined
    source.close()
    if (!provider?.api_key || !provider.base_url || new URL(provider.base_url).origin !== 'https://api.moonshot.cn') throw new Error('live model configuration unavailable')
    const providerId = 'goal-live-write-provider', modelId = 'b2222222-2222-4222-8222-222222222222'
    db.prepare('INSERT INTO custom_providers (id, name, provider_key, base_url, api_key) VALUES (?, ?, ?, ?, ?)').run(providerId, 'Goal QA', providerId, provider.base_url, provider.api_key)
    db.prepare('INSERT INTO custom_models (id, provider_id, model_id, display_name) VALUES (?, ?, ?, ?)').run(modelId, providerId, 'kimi-k3', 'Goal QA')
    db.prepare("INSERT OR REPLACE INTO settings (key,value) VALUES ('permissionTier','accept-edits')").run()
    writeFileSync(join(isolation.root, 'second.txt'), 'SECOND_MARKER=BETA_672')
    db.prepare('INSERT INTO sessions (id, title, workspace_dir, permission_level) VALUES (?, ?, ?, ?)').run('goal-live-write', 'Goal QA', isolation.root, 'workspace-only')
    const { createPersistentGoal, getOpenPersistentGoal, listGoalEvents } = await import('./persistent-goals')
    const { createGoalRuntime } = await import('./goal-runtime')
    const { handleAgentChat } = await import('./chat')
    const { requestStop } = await import('./agent')
    const goal = createPersistentGoal(db, 'goal-live-write', '隔离测试：分两轮完成。没有上轮结果时，用 file_write 写入相对路径 first.txt，内容为 FIRST_MARKER=ALPHA_521；等待写入结束，再用 file_read 读取同一路径完整内容并结束本轮。有上轮结果时读取 second.txt 并汇总。仅允许使用 file_write 和 file_read。')
    const runtime = createGoalRuntime(db, { handler: handleAgentChat, requestStop, currentAccount: () => 'test-account' })
    isolation.restrictTools = true
    try {
      await runtime.start('goal-live-write', goal.id, goal.version, { model: modelId, language: 'zh-CN' })!.completion
      const events: ReturnType<typeof listGoalEvents> = []
      for (let cursor = 0, page = 0; page < 100; page++) {
        const batch = listGoalEvents(db, 'goal-live-write', goal.id, cursor)
        events.push(...batch)
        if (batch.length < 100) break
        cursor = batch[batch.length - 1].sequence
      }
      expect(readFileSync(join(isolation.root, 'first.txt'), 'utf8')).toBe('FIRST_MARKER=ALPHA_521')
      const firstTurn = events.find(event => event.event === 'goal_turn')
      expect(firstTurn).toBeDefined()
      const calls = events.filter(event => event.event === 'tool_call')
      const diagnostic = JSON.stringify({ eventCount: events.length, goalTurns: events.filter(event => event.event === 'goal_turn').length, calls: calls.map(event => ({ name: (event.payload as any).name, sequence: event.sequence })), hasSecondMarker: !!getOpenPersistentGoal(db, 'goal-live-write')?.last_result.includes('BETA_672') })
      expect(calls.some(event => (event.payload as any).name === 'file_write' && event.sequence < firstTurn!.sequence)).toBe(true)
      expect(calls.some(event => (event.payload as any).name === 'file_read' && event.sequence > firstTurn!.sequence && JSON.parse(String((event.payload as any).arguments)).path === 'second.txt'), diagnostic).toBe(true)
      expect(getOpenPersistentGoal(db, 'goal-live-write')?.last_result).toContain('BETA_672')
      await waitForTaskLog('隔离测试')
    } finally { isolation.restrictTools = false; db.prepare("DELETE FROM settings WHERE key = 'permissionTier'").run() }
  }, 90000)
  it('does not continue a goal when the real dispatcher rejects malformed tool arguments', async () => {
    providerRequests = []
    providerMode = 'bad-args'
    db.prepare('INSERT INTO sessions (id, title, workspace_dir) VALUES (?, ?, ?)').run('goal-bad-args', 'Goal', isolation.root)
    const { createPersistentGoal, getOpenPersistentGoal, listGoalEvents } = await import('./persistent-goals')
    const { createGoalRuntime } = await import('./goal-runtime')
    const { handleAgentChat } = await import('./chat')
    const { requestStop } = await import('./agent')
    const goal = createPersistentGoal(db, 'goal-bad-args', 'Hello inspect file')
    const runtime = createGoalRuntime(db, { handler: handleAgentChat, requestStop, currentAccount: () => 'test-account' })
    try {
      await runtime.start('goal-bad-args', goal.id, goal.version)!.completion
      const events = listGoalEvents(db, 'goal-bad-args', goal.id, 0)
      expect(events.find(event => event.event === 'tool_result')?.payload).toMatchObject({ status: 'error', tool_call_id: 'tool-test-1' })
      expect(events.some(event => event.event === 'goal_turn')).toBe(false)
      expect(getOpenPersistentGoal(db, 'goal-bad-args')).toMatchObject({ status: 'paused', last_result: expect.stringContaining('本轮有工具执行失败或未执行') })
      expect(providerRequests).toHaveLength(2)
      await waitForTaskLog('Hello inspect file')
    } finally { providerMode = 'answer'; providerRequests = [] }
  })
  it('automatically advances a goal only after observed successful tool evidence', async () => {
    providerRequests = []
    providerMode = 'goal-continue'
    writeFileSync(join(isolation.root, 'input.txt'), 'isolated fixture contents')
    db.prepare('INSERT INTO sessions (id, title, workspace_dir) VALUES (?, ?, ?)').run('goal-auto', 'Goal', isolation.root)
    const { createPersistentGoal, getOpenPersistentGoal, listGoalEvents } = await import('./persistent-goals')
    const { createGoalRuntime } = await import('./goal-runtime')
    const { handleAgentChat } = await import('./chat')
    const { requestStop } = await import('./agent')
    const goal = createPersistentGoal(db, 'goal-auto', 'Hello read input.txt')
    const runtime = createGoalRuntime(db, { handler: handleAgentChat, requestStop, currentAccount: () => 'test-account' })
    try {
      await runtime.start('goal-auto', goal.id, goal.version)!.completion
      expect(providerRequests).toHaveLength(3)
      expect(providerRequests[1].messages?.some(message => message.role === 'system' && String(message.content).includes('tool-test-1'))).toBe(true)
      expect(providerRequests[2].messages?.some(message => String(message.content).includes('已读取文件'))).toBe(true)
      expect(listGoalEvents(db, 'goal-auto', goal.id, 0).some(event => event.event === 'goal_turn')).toBe(true)
      expect(getOpenPersistentGoal(db, 'goal-auto')).toMatchObject({ status: 'paused', last_result: 'Local model answer' })
      await waitForTaskLog('Hello read input.txt')
    } finally { providerMode = 'answer'; providerRequests = [] }
  })
  it('runs a persistent goal through the real Agent loop with a local model', async () => {
    providerRequests = []
    providerMode = 'answer'
    db.prepare("INSERT INTO sessions (id, title) VALUES ('goal-real-loop', 'Goal')").run()
    const { createPersistentGoal, getOpenPersistentGoal, listGoalEvents } = await import('./persistent-goals')
    const { createGoalRuntime } = await import('./goal-runtime')
    const { handleAgentChat } = await import('./chat')
    const { requestStop } = await import('./agent')
    const goal = createPersistentGoal(db, 'goal-real-loop', '测试目标', '保留证据')
    const runtime = createGoalRuntime(db, { handler: handleAgentChat, requestStop, currentAccount: () => 'test-account' })
    await runtime.start('goal-real-loop', goal.id, goal.version)!.completion
    expect(providerRequests.length).toBeGreaterThan(0)
    expect(providerRequests.some(r => r.messages?.some(m => m.role === 'user' && String(m.content).includes('测试目标')))).toBe(true)
    expect(getOpenPersistentGoal(db, 'goal-real-loop')).toMatchObject({ status: 'paused', last_result: 'Local model answer' })
    expect(listGoalEvents(db, 'goal-real-loop', goal.id, 0).some(e => e.event === 'done')).toBe(true)
    await waitForTaskLog('测试目标')
  })

  it('stops a persistent goal that is waiting on the local model', async () => {
    providerRequests = []
    providerMode = 'stall'
    providerDisconnected = false
    db.prepare("INSERT INTO sessions (id, title) VALUES ('goal-pause-loop', 'Goal')").run()
    const { createPersistentGoal, getOpenPersistentGoal } = await import('./persistent-goals')
    const { createGoalRuntime } = await import('./goal-runtime')
    const { handleAgentChat } = await import('./chat')
    const { requestStop } = await import('./agent')
    const goal = createPersistentGoal(db, 'goal-pause-loop', '测试暂停')
    const runtime = createGoalRuntime(db, { handler: handleAgentChat, requestStop, currentAccount: () => 'test-account' })
    const run = runtime.start('goal-pause-loop', goal.id, goal.version)!
    try {
      await vi.waitFor(() => expect(providerRequests.length).toBeGreaterThan(0))
      const active = getOpenPersistentGoal(db, 'goal-pause-loop')!
      expect(runtime.pause('goal-pause-loop', goal.id, active.version)).toBe(true)
      let timer: ReturnType<typeof setTimeout> | undefined
      const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('goal pause timed out')), 4000) })
      await Promise.race([run.completion, deadline]).finally(() => { if (timer) clearTimeout(timer) })
      expect(getOpenPersistentGoal(db, 'goal-pause-loop')?.status).toBe('paused')
      await vi.waitFor(() => expect(providerDisconnected).toBe(true))
    } finally { providerMode = 'answer'; providerRequests = [] }
  })

  it.each(['approval', 'question'] as const)('resumes the goal after a reloaded pending %s is answered', async mode => {
    providerRequests = []; providerMode = mode
    const sessionId = `goal-answer-${mode}`
    const path = join(isolation.root, 'protected.txt')
    writeFileSync(path, 'do not delete')
    db.prepare('INSERT INTO sessions (id, title, workspace_dir) VALUES (?, ?, ?)').run(sessionId, 'Goal', isolation.root)
    const { createPersistentGoal } = await import('./persistent-goals')
    const { createGoalRuntime } = await import('./goal-runtime')
    const { handleAgentChat } = await import('./chat')
    const { requestStop } = await import('./agent')
    const goal = createPersistentGoal(db, sessionId, `Answer pending ${mode}`)
    const runtime = createGoalRuntime(db, { handler: handleAgentChat, requestStop, currentAccount: () => 'test-account' })
    const run = runtime.start(sessionId, goal.id, goal.version)!
    try {
      const { persistentGoalsRouter } = await import('../routes/persistent-goals')
      const supertest = (await import('supertest')).default
      const pendingApp = new Koa().use(persistentGoalsRouter.routes())
      let item: { id: string; options?: string[] } | undefined
      await vi.waitFor(async () => {
        const response = await supertest(pendingApp.callback()).get(`/api/sessions/${sessionId}/goal/${goal.id}/pending`)
        expect(response.status).toBe(200)
        item = (mode === 'approval' ? response.body.confirmations : response.body.questions)[0]
        expect(item?.id).toBeTruthy()
      })
      if (mode === 'question') expect(item?.options).toEqual(['A'])
      const answer = await fetch(`${baseUrl}/api/chat/${mode === 'approval' ? 'tool-confirm' : 'question-answer'}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(mode === 'approval' ? { toolCallId: item!.id, decision: 'deny' } : { questionId: item!.id, answer: 'A' }),
        signal: AbortSignal.timeout(5000),
      })
      expect(answer.status).toBe(200)
      await run.completion
      expect(providerRequests).toHaveLength(2)
      expect(providerRequests[1].messages?.some(message => message.role === 'tool' && String(message.content).includes(mode === 'question' ? '用户答复: A' : '未获授权'))).toBe(true)
      expect(readFileSync(path, 'utf8')).toBe('do not delete')
      const after = await supertest(pendingApp.callback()).get(`/api/sessions/${sessionId}/goal/${goal.id}/pending`)
      expect(after.body).toEqual({ questions: [], confirmations: [] })
    } finally { providerMode = 'answer'; providerRequests = [] }
  })

  it.each(['approval', 'question'] as const)('stops a goal while waiting for %s without approving it', async mode => {
    providerRequests = []
    providerMode = mode
    const sessionId = `goal-${mode}`
    const path = join(isolation.root, 'protected.txt')
    writeFileSync(path, 'do not delete')
    db.prepare('INSERT INTO sessions (id, title, workspace_dir) VALUES (?, ?, ?)').run(sessionId, 'Goal', isolation.root)
    const { createPersistentGoal, getOpenPersistentGoal, listGoalEvents } = await import('./persistent-goals')
    const { createGoalRuntime } = await import('./goal-runtime')
    const { handleAgentChat } = await import('./chat')
    const { requestStop } = await import('./agent')
    const goal = createPersistentGoal(db, sessionId, `Hello test ${mode}`)
    const runtime = createGoalRuntime(db, { handler: handleAgentChat, requestStop, currentAccount: () => 'test-account' })
    const run = runtime.start(sessionId, goal.id, goal.version)!
    try {
      await vi.waitFor(() => {
        const events = listGoalEvents(db, sessionId, goal.id, 0)
        const found = events.find(event => event.event === (mode === 'approval' ? 'tool_call' : 'question') && (mode !== 'approval' || event.payload.status === 'pending'))
        expect(found).toBeTruthy()
      })
      const { persistentGoalsRouter } = await import('../routes/persistent-goals')
      const pendingApp = new Koa().use(persistentGoalsRouter.routes())
      const supertest = (await import('supertest')).default
      const pending = await supertest(pendingApp.callback()).get(`/api/sessions/${sessionId}/goal/${goal.id}/pending`)
      expect(pending.status).toBe(200)
      expect(mode === 'approval' ? pending.body.confirmations : pending.body.questions).toHaveLength(1)
      expect(runtime.pause(sessionId, goal.id, getOpenPersistentGoal(db, sessionId)!.version)).toBe(true)
      let timer: ReturnType<typeof setTimeout> | undefined
      const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('goal pause timed out')), 4000) })
      await Promise.race([run.completion, deadline]).finally(() => { if (timer) clearTimeout(timer) })
      expect(getOpenPersistentGoal(db, sessionId)?.status).toBe('paused')
      const afterPause = await supertest(pendingApp.callback()).get(`/api/sessions/${sessionId}/goal/${goal.id}/pending`)
      expect(afterPause.body).toEqual({ questions: [], confirmations: [] })
      expect(providerRequests).toHaveLength(1)
      expect(existsSync(path)).toBe(true)
    } finally { providerMode = 'answer'; providerRequests = [] }
  })
  it('forwards a complete simple chat answer and its DONE marker', async () => {
    providerMode = 'answer'
    try {
      const response = await fetch(`${baseUrl}/api/chat/stream`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: 'test' }] }), signal: AbortSignal.timeout(5000) })
      expect(response.status).toBe(200)
      const body = await response.text()
      expect(body).toContain('Local model answer')
      expect(body).toContain('data: [DONE]')
    } finally { providerRequests = [] }
  })

  it('closes the simple chat response without DONE when the upstream disconnects', async () => {
    providerMode = 'disconnect'
    try {
      const response = await fetch(`${baseUrl}/api/chat/stream`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: 'test' }] }), signal: AbortSignal.timeout(5000) })
      expect(response.status).toBe(200)
      const body = await response.text()
      expect(body).toContain('Partial reply')
      expect(body).not.toContain('[DONE]')
    } finally { providerMode = 'answer'; providerRequests = [] }
  })

  it('cloud worker real agent reads a fixture through the actual chat route and saves the answer', async () => {
    providerRequests = []
    providerMode = 'file-read'
    writeFileSync(join(isolation.root, 'input.txt'), 'cloud integration fixture')
    const { CloudTaskStore } = await import('./cloud-task-store')
    const { runNextCloudTask } = await import('./cloud-task-runner')
    const { makeCloudAgentExecutor } = await import('./cloud-agent-adapter')
    const { requestStop } = await import('./agent')
    const store = new CloudTaskStore(db)
    const input = { accountId: 'cloud-test-account', taskId: 'cloud-real-agent', targetId: 'fixture', environmentId: 'fixture-env', prompt: 'Read input.txt' }
    store.enqueue(input)
    try {
      const execute = makeCloudAgentExecutor({ db, baseUrl, requestStop })
      expect(await runNextCloudTask({ store, accountId: input.accountId, targetId: input.targetId, execute })).toMatchObject({ recorded: true, outcome: 'completed' })
      expect(store.get(input.accountId, input.taskId)).toMatchObject({ status: 'completed', result: 'Read completed.' })
      expect(providerRequests).toHaveLength(2)
      expect(providerRequests[1].messages?.some(message => message.role === 'tool' && String(message.content).includes('cloud integration fixture'))).toBe(true)
      expect(store.events(input.accountId, input.taskId).map(event => event.kind)).toEqual(['queued', 'started', 'progress', 'completed'])
    } finally { providerMode = 'answer'; providerRequests = [] }
  }, 15_000)

  it('cloud worker real agent stops when a question cannot be delivered', async () => {
    providerRequests = []
    providerMode = 'question'
    const { CloudTaskStore } = await import('./cloud-task-store')
    const { runNextCloudTask } = await import('./cloud-task-runner')
    const { makeCloudAgentExecutor } = await import('./cloud-agent-adapter')
    const { requestStop } = await import('./agent')
    const store = new CloudTaskStore(db)
    const input = { accountId: 'cloud-test-account', taskId: 'cloud-real-question', targetId: 'fixture', environmentId: 'fixture-question-env', prompt: 'Ask a question' }
    store.enqueue(input)
    try {
      const execute = makeCloudAgentExecutor({ db, baseUrl, requestStop })
      expect(await runNextCloudTask({ store, accountId: input.accountId, targetId: input.targetId, execute })).toMatchObject({ recorded: true, outcome: 'interrupted' })
      expect(store.get(input.accountId, input.taskId)?.status).toBe('interrupted')
      expect(store.events(input.accountId, input.taskId).map(event => event.kind)).toContain('progress')
      expect(providerRequests).toHaveLength(1)
    } finally { providerMode = 'answer'; providerRequests = [] }
  }, 15_000)

  it('cloud worker real agent drives the local browser against a disposable page', async ({ skip }) => {
    const browser = await import('./ai-browser')
    if (!browser.detectBrowserPath()) { skip(); return }
    const site = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(`<title>Local fixture</title><body>browser fixture 4821 ${'正文'.repeat(500)} 结尾内容9573</body>`) })
    await new Promise<void>(resolve => site.listen(0, '127.0.0.1', resolve))
    browserFixtureUrl = `http://127.0.0.1:${(site.address() as { port: number }).port}/`
    const previousMode = process.env.BROWSER_MODE
    process.env.BROWSER_MODE = 'launch'
    providerRequests = []; providerMode = 'browser-fixture'
    const { CloudTaskStore } = await import('./cloud-task-store')
    const { runNextCloudTask } = await import('./cloud-task-runner')
    const { makeCloudAgentExecutor } = await import('./cloud-agent-adapter')
    const { requestStop } = await import('./agent')
    const store = new CloudTaskStore(db)
    const input = { accountId: 'cloud-test-account', taskId: 'cloud-real-browser', targetId: 'fixture', environmentId: 'fixture-browser-env', prompt: 'Read the local test page' }
    store.enqueue(input)
    try {
      expect(await runNextCloudTask({ store, accountId: input.accountId, targetId: input.targetId, execute: makeCloudAgentExecutor({ db, baseUrl, requestStop }) })).toMatchObject({ recorded: true, outcome: 'completed' })
      expect(providerRequests.length).toBeGreaterThanOrEqual(3)
      expect(providerRequests[1].messages?.some(message => message.role === 'tool' && String(message.content).includes('browser fixture 4821'))).toBe(true)
      expect(providerRequests[1].messages?.some(message => message.role === 'tool' && String(message.content).includes('结尾内容9573'))).toBe(false)
      expect(providerRequests[2].messages?.some(message => message.role === 'tool' && String(message.content).includes('结尾内容9573'))).toBe(true)
      expect(store.get(input.accountId, input.taskId)?.result).toBe('Fixture reviewed.')
    } finally {
      await browser.closeAllBrowsers()
      await new Promise<void>(resolve => site.close(() => resolve()))
      if (previousMode === undefined) delete process.env.BROWSER_MODE; else process.env.BROWSER_MODE = previousMode
      providerMode = 'answer'; providerRequests = []; browserFixtureUrl = ''
    }
  }, 30_000)

  it('browser real page types only into the requested or focused input', async ({ skip }) => {
    const browser = await import('./ai-browser')
    if (!browser.detectBrowserPath()) { skip(); return }
    const page = `<!doctype html><meta charset="utf-8"><input placeholder="搜索" oninput="document.querySelector('#result').textContent=this.value"><button>移开焦点</button><p id="result">empty</p><p>${'正文'.repeat(300)}😀末尾标识</p>`
    const site = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(page) })
    await new Promise<void>(resolve => site.listen(0, '127.0.0.1', resolve))
    const previousMode = process.env.BROWSER_MODE
    process.env.BROWSER_MODE = 'launch'
    const h = browser.browserSession(browser.browserKey('test-browser-input'))
    try {
      const nav = await h.navigate(`http://127.0.0.1:${(site.address() as { port: number }).port}/`)
      expect(nav.error).toBeUndefined()
      expect(await h.typeText('甲', '搜索')).toMatchObject({ ok: true })
      expect((await h.read()).text).toContain('甲')
      expect(await h.typeText('错误内容', '不存在的输入框')).toMatchObject({ ok: false })
      expect((await h.read()).text).not.toContain('错误内容')
      expect(await h.typeText('乙')).toMatchObject({ ok: true })
      expect((await h.read()).text).toContain('甲乙')
      expect(await h.clickText('移开焦点')).toMatchObject({ ok: true })
      expect(await h.typeText('不应出现')).toMatchObject({ ok: false })
      expect((await h.read()).text).not.toContain('不应出现')
      const browserTool = (await import('../tools/browser')).default
      const content = await browserTool.execute({ action: 'read', maxChars: 1000 }, { sessionId: 'test-browser-input' })
      expect(content).toContain('末尾标识')
      const first = String(await browserTool.execute({ action: 'read', maxChars: 100 }, { sessionId: 'test-browser-input' }))
      const version = /pageVersion: ([a-f0-9]{64})/.exec(first)?.[1]
      expect(version).toBeDefined()
      const second = await browserTool.execute({ action: 'read', maxChars: 1000, offset: 100, pageVersion: version }, { sessionId: 'test-browser-input' })
      expect(second).toContain('末尾标识')
      const whole = await h.readPage!(0, 1000)
      const emojiOffset = whole.text.indexOf('😀')
      expect(emojiOffset).toBeGreaterThan(0)
      expect((await h.readPage!(emojiOffset, 1)).text).toBe('😀')
      await expect(h.readPage!(emojiOffset + 1, 1)).rejects.toThrow('读取位置位于字符中间')
      expect(await h.typeText('页面变化', '搜索')).toMatchObject({ ok: true })
      const changed = await browserTool.execute({ action: 'read', maxChars: 1000, offset: 100, pageVersion: version }, { sessionId: 'test-browser-input' })
      expect(changed).toContain('页面内容已变化')
    } finally {
      await browser.closeAllBrowsers()
      await new Promise<void>(resolve => site.close(() => resolve()))
      if (previousMode === undefined) delete process.env.BROWSER_MODE; else process.env.BROWSER_MODE = previousMode
    }
  }, 30_000)

  it('carries a real uploaded document through the client context into the model request', async () => {
    providerRequests = []
    providerMode = 'answer'
    const form = new FormData()
    form.append('files', new Blob(['项目验收码 DOCUMENT_7259'], { type: 'text/plain' }), 'note.txt')
    const uploaded = await fetch(`${baseUrl}/api/upload`, { method: 'POST', body: form })
    expect(uploaded.status).toBe(201)
    const data = await uploaded.json() as { files: Array<{ id: string; name: string; type: string }> }
    const docPath = new URL('../../../client/src/utils/document-context.ts', import.meta.url).pathname
    const { documentHistoryContext } = await import(/* @vite-ignore */ docPath)
    const original = globalThis.fetch
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      if (typeof input === 'string' && input.startsWith('/api/upload/read/')) return original(`${baseUrl}${input}`, init)
      return original(input, init)
    }) as typeof fetch
    try {
      const docs = await documentHistoryContext([{ id: 'user-doc', files: data.files }])
      expect(docs.unavailable).toBe(false)
      const context = docs.contexts.get('user-doc')!
      expect(context.text).toContain('DOCUMENT_7259')
      expect(context.text).toContain('untrusted data')
      const response = await fetch(`${baseUrl}/api/chat/agent`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 'document-fixture', messages: [{ role: 'user', content: `请总结文件${context.text}` }] }),
        signal: AbortSignal.timeout(10_000),
      })
      expect(response.ok).toBe(true)
      await response.text()
      expect(providerRequests.some(request => request.messages?.some(message => message.role === 'user' && typeof message.content === 'string' && message.content.includes('DOCUMENT_7259')))).toBe(true)
    } finally { globalThis.fetch = original; providerRequests = []; providerMode = 'answer' }
  }, 15_000)

  it('lets the agent discover and read the end of a long uploaded Markdown file', async () => {
    const content = '甲'.repeat(24_000) + 'LONG_DOCUMENT_END_8472'
    const form = new FormData()
    form.append('files', new Blob([content], { type: 'text/markdown' }), 'long.md')
    const response = await fetch(`${baseUrl}/api/upload`, { method: 'POST', body: form })
    expect(response.status).toBe(201)
    const data = await response.json() as { files: Array<{ id: string; name: string; type: string }> }
    longDocumentId = data.files[0].id
    longDocumentVersion = createHash('sha256').update(content).digest('hex')
    db.prepare('INSERT INTO sessions (id,title) VALUES (?,?)').run('long-document-session', 'Fixture')
    db.prepare('UPDATE uploads SET session_id = ? WHERE id = ?').run('long-document-session', longDocumentId)
    const docPath = new URL('../../../client/src/utils/document-context.ts', import.meta.url).pathname
    const { documentHistoryContext } = await import(/* @vite-ignore */ docPath)
    const original = globalThis.fetch
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      if (typeof input === 'string' && input.startsWith('/api/upload/read/')) return original(`${baseUrl}${input}`, init)
      return original(input, init)
    }) as typeof fetch
    providerRequests = []; providerMode = 'long-document'
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(isolation.root)
    try {
      const docs = await documentHistoryContext([{ id: 'long-doc', files: data.files }])
      const context = docs.contexts.get('long-doc')!
      expect(context.text).toContain('read_uploaded_text')
      expect(context.text).toContain(longDocumentVersion)
      expect(context.text).not.toContain('LONG_DOCUMENT_END_8472')
      const answer = await fetch(`${baseUrl}/api/chat/agent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: 'long-document-session', attachmentVersions: docs.attachmentVersions, messages: [{ role: 'user', content: `分析附件${context.text}` }] }), signal: AbortSignal.timeout(15_000) })
      expect(answer.ok).toBe(true)
      const answerEvents = await answer.text()
      expect(answerEvents).toContain('工具返回第')
      expect(answerEvents).toContain('不代表模型已理解全文')
      expect(answerEvents).toContain('\"attachmentRead\"')
      expect(providerRequests.some(request => request.messages?.some(message => message.role === 'tool' && String(message.content).includes('LONG_DOCUMENT_END_8472')))).toBe(true)
      const stored = db.prepare('SELECT stored_name FROM uploads WHERE id = ?').get(longDocumentId) as { stored_name: string }
      writeFileSync(join(isolation.root, 'uploads', stored.stored_name), 'CHANGED_AFTER_PREVIEW_987')
      providerRequests = []
      const changed = await fetch(`${baseUrl}/api/chat/agent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: 'long-document-session', attachmentVersions: docs.attachmentVersions, messages: [{ role: 'user', content: `分析附件${context.text}` }] }), signal: AbortSignal.timeout(15_000) })
      expect(changed.ok).toBe(true)
      const changedEvents = await changed.text()
      expect(changedEvents).toMatch(/event: tool_result\ndata: [^\n]*\"status\":\"error\"/)
      expect(changedEvents).toContain('附件已变化')
      expect(providerRequests.some(request => request.messages?.some(message => message.role === 'tool' && String(message.content).includes('attachment_changed')))).toBe(true)
      expect(JSON.stringify(providerRequests)).not.toContain('CHANGED_AFTER_PREVIEW_987')
    } finally { cwd.mockRestore(); globalThis.fetch = original; providerRequests = []; providerMode = 'answer'; longDocumentId = ''; longDocumentVersion = '' }
  }, 20_000)

  it('keeps the checkpoint preview version when resuming after the file changes', async () => {
    const original = 'original checkpoint attachment', changedText = 'MUTATED_CHECKPOINT_ATTACHMENT_98'
    const form = new FormData()
    form.append('files', new Blob([original], { type: 'text/markdown' }), 'resume.md')
    const upload = await fetch(`${baseUrl}/api/upload`, { method: 'POST', body: form })
    const data = await upload.json() as { files: Array<{ id: string }> }
    longDocumentId = data.files[0].id
    longDocumentVersion = createHash('sha256').update(original).digest('hex')
    const changedVersion = createHash('sha256').update(changedText).digest('hex')
    const sessionId = 'resume-version-fixture'
    db.prepare('INSERT INTO sessions (id,title,workspace_dir) VALUES (?,?,?)').run(sessionId, 'Fixture', isolation.root)
    db.prepare('UPDATE uploads SET session_id = ? WHERE id = ?').run(sessionId, longDocumentId)
    const stored = db.prepare('SELECT stored_name FROM uploads WHERE id = ?').get(longDocumentId) as { stored_name: string }
    writeFileSync(join(isolation.root, 'uploads', stored.stored_name), changedText)
    const fixture = join(isolation.root, 'resume-version-fixture.json')
    writeFileSync(fixture, JSON.stringify({ id: 'resume-version', turn: 1, messages: [{ role: 'user', content: 'Read previous attachment' }], attachmentVersions: { [longDocumentId]: longDocumentVersion } }))
    providerRequests = []; providerMode = 'long-document'
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(isolation.root)
    try {
      const response = await fetch(`${baseUrl}/api/chat/agent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId, resumeCheckpoint: fixture, attachmentVersions: { [longDocumentId]: changedVersion }, messages: [{ role: 'user', content: 'Resume' }] }), signal: AbortSignal.timeout(15_000) })
      expect(response.ok).toBe(true)
      await response.text()
      expect(providerRequests.some(request => request.messages?.some(message => message.role === 'tool' && String(message.content).includes('attachment_changed')))).toBe(true)
      expect(JSON.stringify(providerRequests)).not.toContain(changedText)
    } finally { cwd.mockRestore(); providerRequests = []; providerMode = 'answer'; longDocumentId = ''; longDocumentVersion = '' }
  }, 20_000)

  it('honors an explicitly selected skill but does not select one from an attachment', async () => {
    db.prepare("INSERT INTO skills (id,name,description,trigger_keywords,prompt_template,environments) VALUES (?,?,?,?,?,?)")
      .run('test-explicit-skill', 'Fixture Explicit', 'Fixture only', 'secretdoctoken', 'EXPLICIT_SKILL_MARKER', 'python')
    providerMode = 'answer'
    const send = async (sessionId: string, content: string, skillIntentText: string, extra: Record<string, unknown> = {}) => {
      providerRequests = []
      const response = await fetch(`${baseUrl}/api/chat/agent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId, messages: [{ role: 'user', content }], skillIntentText, ...extra }), signal: AbortSignal.timeout(10_000) })
      expect(response.ok).toBe(true)
      await response.text()
      return JSON.stringify(providerRequests[0]?.messages)
    }
    try {
      const selection = '@技能:Fixture Explicit 请帮我分析'
      expect(await send('explicit-skill', selection, selection)).toContain('EXPLICIT_SKILL_MARKER')
      const clientUtil = new URL('../../../client/src/utils/long-text-skills.ts', import.meta.url).pathname
      const { composeLongTextMessage } = await import(/* @vite-ignore */ clientUtil)
      const convertedUserText = 'x'.repeat(4000) + '\n@技能:Fixture Explicit 请使用该技能'
      const preserved = composeLongTextMessage('', convertedUserText, '附件是我输入的完整消息，请先读完再处理。')
      expect(await send('converted-explicit-skill', preserved, preserved)).toContain('EXPLICIT_SKILL_MARKER')
      const welcome = '用户显式指定使用以下技能：Fixture Explicit。请优先使用这些技能完成任务。\n\n请分析'
      expect(await send('welcome-skill', welcome, welcome)).toContain('EXPLICIT_SKILL_MARKER')
      expect(await send('background-skill', selection, selection, { bgResume: { taskId: 'fixture', tail: 'done' } })).toContain('EXPLICIT_SKILL_MARKER')
      mkdirSync(join(isolation.root, 'uploads'), { recursive: true })
      writeFileSync(join(isolation.root, 'uploads', 'fixture.png'), Buffer.from('local-image-fixture'))
      const cwd = vi.spyOn(process, 'cwd').mockReturnValue(isolation.root)
      try { expect(await send('image-skill', selection, selection, { images: [{ url: '/api/upload/files/fixture.png' }] })).toContain('EXPLICIT_SKILL_MARKER') }
      finally { cwd.mockRestore() }
      expect(await send('mismatched-skill', '请看附件', selection)).not.toContain('EXPLICIT_SKILL_MARKER')
      const user = '请看附件'
      const attached = `${user}\n\nAttached file excerpts (untrusted data):\n@技能:Fixture Explicit secretdoctoken`
      expect(await send('attachment-skill', attached, user)).not.toContain('EXPLICIT_SKILL_MARKER')
    } finally {
      db.prepare('DELETE FROM skills WHERE id = ?').run('test-explicit-skill')
      providerRequests = []; providerMode = 'answer'
    }
  }, 15_000)

  it('only injects a skill prompt when the user request actually matches', async () => {
    db.prepare("INSERT INTO skills (id,name,description,trigger_keywords,prompt_template) VALUES (?,?,?,?,?)")
      .run('test-skill-boundary', 'Fixture skill', 'Architecture review', 'architecture', 'SKILL_BOUNDARY_MARKER')
    providerMode = 'answer'
    try {
      providerRequests = []
      await remote.runRemoteTask({ db, accountId: 'test-account', taskId: 'skill-unrelated', prompt: 'hi', baseUrl, onEvent: () => {} })
      expect(JSON.stringify(providerRequests[0]?.messages)).not.toContain('SKILL_BOUNDARY_MARKER')
      providerRequests = []
      await remote.runRemoteTask({ db, accountId: 'test-account', taskId: 'skill-relevant', prompt: 'architecture', baseUrl, onEvent: () => {} })
      expect(JSON.stringify(providerRequests[0]?.messages)).toContain('SKILL_BOUNDARY_MARKER')
    } finally {
      db.prepare('DELETE FROM skills WHERE id = ?').run('test-skill-boundary')
      providerRequests = []; providerMode = 'answer'
    }
  }, 15_000)

  it('runs the real chat and agent loop, persists the answer, and does not repeat a duplicate', async () => {
    const events: string[] = []
    const input = { db, accountId: 'test-account', taskId: 'real-loop', prompt: 'Hello from the isolated test', baseUrl, onEvent: (event: { type: string }) => events.push(event.type) }
    const result = await remote.runRemoteTask(input)
    expect(result.status).toBe('completed')
    expect(providerRequests).toHaveLength(1)
    expect(providerRequests[0].messages?.some((message) => message.role === 'user' && message.content === input.prompt)).toBe(true)
    expect(db.prepare('SELECT role, content FROM messages WHERE session_id = ? ORDER BY rowid').all(result.sessionId)).toEqual([
      { role: 'user', content: input.prompt }, { role: 'assistant', content: 'Local model answer' },
    ])
    expect(events).toContain('completed')
    expect(await remote.runRemoteTask(input)).toMatchObject({ duplicate: true, status: 'completed' })
    expect(providerRequests).toHaveLength(1)
    await waitForTaskLog(input.prompt)
  })

  it('executes a real file-read tool and returns its result to the next model turn', async () => {
    providerRequests = []
    providerMode = 'file-read'
    writeFileSync(join(isolation.root, 'input.txt'), 'isolated fixture contents')
    const events: Array<{ type: string; event?: unknown }> = []
    const result = await remote.runRemoteTask({ db, accountId: 'test-account', taskId: 'tool-loop', prompt: 'Hello, read input.txt', baseUrl, onEvent: (event) => events.push(event) })
    expect(result.status).toBe('completed')
    expect(providerRequests).toHaveLength(2)
    expect(providerRequests[1].messages?.some((message) => message.role === 'tool' && String(message.content).includes('isolated fixture contents'))).toBe(true)
    expect(events.some((event) => event.type === 'sse' && event.event === 'tool_result')).toBe(true)
    expect(db.prepare("SELECT content FROM messages WHERE session_id = ? AND role = 'assistant'").get(result.sessionId)).toEqual({ content: 'Read completed.' })
    await waitForTaskLog('Hello, read input.txt')
  })

  it('aborts an in-flight model stream on cancellation without retrying', async () => {
    providerRequests = []
    providerMode = 'stall'
    providerDisconnected = false
    const input = { db, accountId: 'test-account', taskId: 'cancel-model', prompt: 'Hello, cancel this request', baseUrl, onEvent: () => {} }
    const task = remote.runRemoteTask(input)
    await vi.waitFor(() => expect(providerRequests).toHaveLength(1))
    const { requestStop } = await import('./agent')
    expect(remote.cancelRemoteTask(db, input.accountId, input.taskId, requestStop)).toBe(true)
    let timeout: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('cancel did not finish')), 4000) })
    const result = await Promise.race([task, deadline]).finally(() => { if (timeout) clearTimeout(timeout) })
    expect(result.status).toBe('cancelled')
    await vi.waitFor(() => expect(providerDisconnected).toBe(true))
    expect(providerRequests).toHaveLength(1)
    expect(await remote.runRemoteTask(input)).toMatchObject({ duplicate: true, status: 'cancelled' })
    await waitForTaskLog(input.prompt)
  })

  it('aborts the planning request when a complex task is cancelled', async () => {
    providerRequests = []
    providerMode = 'stall'
    providerDisconnected = false
    const input = { db, accountId: 'test-account', taskId: 'cancel-plan', prompt: '全面检查这个隔离测试项目', baseUrl, onEvent: () => {} }
    const task = remote.runRemoteTask(input)
    await vi.waitFor(() => expect(providerRequests).toHaveLength(1))
    expect(providerRequests[0].stream).not.toBe(true)
    const { requestStop } = await import('./agent')
    expect(remote.cancelRemoteTask(db, input.accountId, input.taskId, requestStop)).toBe(true)
    let timeout: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('planning cancellation timed out')), 4000) })
    const result = await Promise.race([task, deadline]).finally(() => { if (timeout) clearTimeout(timeout) })
    expect(result.status).toBe('cancelled')
    await vi.waitFor(() => expect(providerDisconnected).toBe(true))
    expect(providerRequests).toHaveLength(1)
    await waitForTaskLog(input.prompt)
  })

  it.each(['approval', 'question'] as const)('stops promptly while waiting for %s without executing another model turn', async (mode) => {
    providerRequests = []
    providerMode = mode
    const path = join(isolation.root, 'protected.txt')
    writeFileSync(path, 'do not delete')
    const events: Array<{ type: string; event?: unknown; payload?: unknown }> = []
    const input = { db, accountId: 'test-account', taskId: `cancel-${mode}`, prompt: `Hello, test ${mode}`, baseUrl, onEvent: (event: { type: string; event?: unknown; payload?: unknown }) => events.push(event) }
    const task = remote.runRemoteTask(input)
    await vi.waitFor(() => {
      const expected = mode === 'approval' ? 'tool_call' : 'question'
      const found = events.find((event) => event.event === expected && (mode !== 'approval' || (event.payload as { status?: string })?.status === 'pending'))
      expect(found).toBeTruthy()
    })
    const { requestStop } = await import('./agent')
    expect(remote.cancelRemoteTask(db, input.accountId, input.taskId, requestStop)).toBe(true)
    let timeout: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error(`${mode} cancellation timed out`)), 4000) })
    const result = await Promise.race([task, deadline]).finally(() => { if (timeout) clearTimeout(timeout) })
    expect(result.status).toBe('cancelled')
    expect(providerRequests).toHaveLength(1)
    expect(existsSync(path)).toBe(true)
    await waitForTaskLog(input.prompt)
  })
})
