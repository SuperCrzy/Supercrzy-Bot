import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ run: vi.fn() }))
vi.mock('../config', () => ({ config: { db: { path: ':memory:' }, deepseek: { apiKey: '', baseUrl: 'https://example.invalid', defaultModel: 'deepseek-chat' }, workspaceDir: '' } }))
vi.mock('./agent', () => ({ runAgentLoop: state.run }))
vi.mock('./ai-browser', () => ({ closeBrowserForSession: vi.fn() }))
import { initDatabase, getDB } from './database'
import { handleAgentChat } from './chat'
import { createGoalRuntime } from './goal-runtime'
import { createPersistentGoal, getOpenPersistentGoal, listGoalEvents } from './persistent-goals'
import { acquireAgentSession } from './agent-session-lock'
import { EventEmitter } from 'node:events'

beforeEach(() => {
  process.env.DB_PATH = ':memory:'
  initDatabase()
  getDB().prepare("INSERT INTO sessions (id, title) VALUES ('session', 'test')").run()
})
afterEach(() => { getDB().close(); delete process.env.DB_PATH; vi.resetAllMocks() })

describe('goal runtime through chat handler', () => {
  it('does not continue under a different account between automatic turns', async () => {
    const db = getDB(), goal = createPersistentGoal(db, 'session', '完成项目')
    const currentAccount = () => (db.prepare("SELECT count(*) AS n FROM persistent_goal_events WHERE event = 'goal_turn'").get() as { n: number }).n ? 'other-account' : 'owner'
    state.run.mockImplementation(async (ctx: any) => {
      ctx.res.write('event: config\ndata: {}\n\n')
      ctx.res.write('event: tool_call\ndata: {"id":"call-1","name":"file_read","arguments":"{\\"path\\":\\"a\\"}"}\n\n')
      ctx.res.write('event: tool_result\ndata: {"tool_call_id":"call-1","content":"data"}\n\n')
      ctx.res.write('event: content\ndata: {"content":"已检查。\\n<goal_report>{\\"action\\":\\"continue\\",\\"evidence_call_ids\\":[\\"call-1\\"]}</goal_report>"}\n\n')
      ctx.res.write('event: done\ndata: {"finished":true}\n\n')
    })
    const runtime = createGoalRuntime(db, { handler: handleAgentChat, requestStop: vi.fn(), currentAccount })
    await runtime.start('session', goal.id, goal.version)!.completion
    expect(state.run).toHaveBeenCalledOnce()
    expect(getOpenPersistentGoal(db, 'session')?.status).toBe('interrupted')
    expect(listGoalEvents(db, 'session', goal.id, 0).some(event => event.event === 'goal_turn')).toBe(true)
  })
  it('includes only the current session goal in ordinary agent follow-ups', async () => {
    const db = getDB(), goal = createPersistentGoal(db, 'session', '修复桌面体验', '测试通过')
    const { claimGoalRun, settleGoalRun } = await import('./persistent-goals')
    const run = claimGoalRun(db, 'session', goal.id, goal.version)!
    settleGoalRun(db, goal.id, run, 'paused', '已修复按钮')
    const res = Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn(), writableEnded: false })
    state.run.mockImplementation(async () => {})
    const ctx: any = { state: {}, request: { body: { sessionId: 'session', messages: [{ role: 'user', content: '进展如何？' }] } }, req: new EventEmitter(), res, set: vi.fn() }
    await handleAgentChat(ctx)
    const messages = state.run.mock.calls[0][1]
    expect(messages.at(-1).content).toBe('进展如何？')
    expect(messages[0].content).toContain('修复桌面体验')
    expect(messages[0].content).toContain('已修复按钮')
    expect(ctx.request.body.messages).toHaveLength(2)
  })
  it('retains the latest closed goal as history and prioritizes a new active goal', async () => {
    const db = getDB(), previous = createPersistentGoal(db, 'session', '之前的桌面目标', '验证通过')
    const { claimGoalRun, settleGoalRun, completeStoppedGoal } = await import('./persistent-goals')
    const run = claimGoalRun(db, 'session', previous.id, previous.version)!
    settleGoalRun(db, previous.id, run, 'paused', '之前的检查结果')
    expect(completeStoppedGoal(db, 'session', previous.id, getOpenPersistentGoal(db, 'session')!.version)).toBe(true)
    db.prepare("INSERT INTO sessions (id, title) VALUES ('other', 'other')").run()
    createPersistentGoal(db, 'other', '其他会话的目标')
    state.run.mockImplementation(async () => {})
    const send = async () => {
      const res = Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn(), writableEnded: false })
      const ctx: any = { state: {}, request: { body: { sessionId: 'session', messages: [{ role: 'user', content: '刚才的结果呢？' }] } }, req: new EventEmitter(), res, set: vi.fn() }
      await handleAgentChat(ctx)
      return state.run.mock.calls.at(-1)![1] as Array<{ content: string }>
    }
    const history = await send()
    expect(history[0].content).toContain('最近结束的历史目标')
    expect(history[0].content).toContain('不要自行恢复')
    expect(history[0].content).toContain('之前的检查结果')
    expect(history[0].content).not.toContain('其他会话的目标')
    expect(history.at(-1)?.content).toBe('刚才的结果呢？')
    createPersistentGoal(db, 'session', '新的目标')
    const current = await send()
    expect(current[0].content).toContain('新的目标')
    expect(current[0].content).not.toContain('之前的桌面目标')
  })
  it('passes through the regular handler, records events, and releases the session lock', async () => {
    const db = getDB(), goal = createPersistentGoal(db, 'session', '完成项目')
    state.run.mockImplementation(async (ctx: any) => {
      ctx.res.write('event: config\ndata: {}\n\n')
      ctx.res.write('event: content\ndata: {"content":"进度"}\n\n')
      ctx.res.write('event: task_state\ndata: {"status":"completed"}\n\n')
      ctx.res.write('event: done\ndata: {"finished":true}\n\n')
    })
    const runtime = createGoalRuntime(db, { handler: handleAgentChat, requestStop: vi.fn(), currentAccount: () => 'owner' })
    await runtime.start('session', goal.id, goal.version)!.completion
    expect(state.run).toHaveBeenCalledOnce()
    expect(getOpenPersistentGoal(db, 'session')).toMatchObject({ status: 'paused', last_result: '进度' })
    expect(listGoalEvents(db, 'session', goal.id, 0).map(event => event.event)).toContain('content')
    const release = acquireAgentSession(db, 'session')
    expect(release).toBeTypeOf('function')
    release!()
  })

  it('does not invoke the model when the session is already busy', async () => {
    const db = getDB(), goal = createPersistentGoal(db, 'session', '完成项目')
    const release = acquireAgentSession(db, 'session')!
    const runtime = createGoalRuntime(db, { handler: handleAgentChat, requestStop: vi.fn(), currentAccount: () => 'owner' })
    await runtime.start('session', goal.id, goal.version)!.completion
    expect(state.run).not.toHaveBeenCalled()
    expect(getOpenPersistentGoal(db, 'session')?.status).toBe('interrupted')
    release()
  })
})
