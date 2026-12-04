// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref, type Ref } from 'vue'
import GoalBar from './GoalBar.vue'

vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string) => key, locale: { value: 'zh' } }) }))
vi.mock('@/stores/account', () => ({ useAccountStore: () => ({ accountId: 'account' }) }))
vi.mock('@/stores/app', () => ({ useAppStore: () => ({ currentModel: 'selected-model' }) }))

const goal = (id: string) => ({ id, objective: id, acceptance: '', status: 'active', version: 1, elapsed_ms: 0, running_since: null, last_result: '' })
let unmount: (() => void) | undefined
afterEach(() => { unmount?.(); unmount = undefined; document.body.innerHTML = ''; sessionStorage.clear(); vi.unstubAllGlobals() })

function mount(session: Ref<string>) {
  const root = document.createElement('div'); document.body.append(root)
  const app = createApp({ render: () => h(GoalBar, { sessionId: session.value }) })
  app.config.globalProperties.$t = (key: string) => key
  app.mount(root)
  unmount = () => app.unmount()
  return root
}

describe('goal removal', () => {
  function stubGoalFetch(posted: string[]) {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (init?.method === 'POST') { posted.push(url); return Response.json({ ok: true }) }
      if (url.endsWith('/pending')) return Response.json({ questions: [], confirmations: [] })
      if (url.endsWith('/runs')) return Response.json({ runs: [] })
      if (url.includes('/events?')) return Response.json({ events: [] })
      return Response.json({ goal: goal('a') })
    }))
  }

  it('sends nothing when the user declines the delete confirmation', async () => {
    const posted: string[] = []
    stubGoalFetch(posted)
    const confirm = vi.fn(() => false)
    vi.stubGlobal('confirm', confirm)
    const root = mount(ref('a'))
    await vi.waitFor(() => expect(root.querySelector('.goal-summary')).toBeTruthy())
    ;(root.querySelector('.goal-summary') as HTMLButtonElement).click()
    await vi.waitFor(() => expect(root.querySelector('.goal-danger')).toBeTruthy())
    ;(root.querySelector('.goal-danger') as HTMLButtonElement).click()
    await nextTick()
    expect(confirm).toHaveBeenCalled()
    expect(posted).toEqual([])
  })

  it('deletes the goal through its own endpoint once confirmed', async () => {
    const posted: string[] = []
    stubGoalFetch(posted)
    vi.stubGlobal('confirm', vi.fn(() => true))
    const root = mount(ref('a'))
    await vi.waitFor(() => expect(root.querySelector('.goal-summary')).toBeTruthy())
    ;(root.querySelector('.goal-summary') as HTMLButtonElement).click()
    await vi.waitFor(() => expect(root.querySelector('.goal-danger')).toBeTruthy())
    ;(root.querySelector('.goal-danger') as HTMLButtonElement).click()
    await vi.waitFor(() => expect(posted.some(url => url.endsWith('/delete'))).toBe(true))
    // A delete must not go through cancel: that keeps the record in history.
    expect(posted.some(url => url.endsWith('/cancel'))).toBe(false)
  })
})

describe('goal progress display', () => {
  it('shows live output without expanding and never presents the previous run as current progress', async () => {
    let run = 'r1'
    let events = [{ sequence: 1, run_id: 'r1', event: 'content_chunk', payload: { text: '第一轮进展<goal_rep' } }]
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/pending')) return Response.json({ questions: [], confirmations: [] })
      if (url.endsWith('/runs')) return Response.json({ runs: [] })
      if (url.includes('/events?')) {
        const after = Number(new URL(url, 'http://localhost').searchParams.get('after'))
        return Response.json({ events: events.filter(event => event.sequence > after) })
      }
      return Response.json({ goal: { ...goal('a'), current_run_id: run } })
    }))
    const root = mount(ref('a'))
    await vi.waitFor(() => expect(root.querySelector('.goal-live')?.textContent).toContain('第一轮进展'))
    expect(root.textContent).not.toContain('<goal_rep')
    run = 'r2'
    ;(root.querySelector('.goal-summary') as HTMLButtonElement).click()
    await vi.waitFor(() => expect(root.textContent).not.toContain('第一轮进展'))
    events = [...events, { sequence: 2, run_id: 'r2', event: 'content_chunk', payload: { text: '第二轮进展' } }]
    await vi.waitFor(() => expect(root.querySelector('.goal-output')?.textContent).toContain('第二轮进展'), { timeout: 3000 })
    ;(root.querySelector('.goal-summary') as HTMLButtonElement).click(); await nextTick()
    expect(root.querySelector('.goal-live')?.textContent).toContain('第二轮进展')
  })
  it('shows unfinished tool activity for the active run and clears it after results', async () => {
    let events = [
      { sequence: 1, run_id: 'run', event: 'tool_call', payload: { id: 'one', name: 'file_read' } },
      { sequence: 2, run_id: 'run', event: 'tool_call', payload: { id: 'two', name: 'web_search' } },
      { sequence: 3, run_id: 'run', event: 'tool_result', payload: { tool_call_id: 'one' } },
    ]
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/pending')) return Response.json({ questions: [], confirmations: [] })
      if (url.includes('/events?')) {
        const after = Number(new URL(url, 'http://localhost').searchParams.get('after'))
        return Response.json({ events: events.filter(event => event.sequence > after) })
      }
      if (url.endsWith('/runs')) return Response.json({ runs: [] })
      return Response.json({ goal: { ...goal('a'), current_run_id: 'run' } })
    }))
    const root = mount(ref('a'))
    await vi.waitFor(() => expect(root.querySelector('.goal-activity')?.textContent).toBe('goal.activityPending'))
    events = [...events, { sequence: 4, run_id: 'run', event: 'tool_result', payload: { tool_call_id: 'two' } }]
    ;(root.querySelector('.goal-summary') as HTMLButtonElement).click()
    await vi.waitFor(() => expect(root.querySelector('.goal-activity')).toBeNull())
  })
  it('shows the interruption reason without requiring the user to expand the goal', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/pending')) return Response.json({ questions: [], confirmations: [] })
      if (url.includes('/events?')) return Response.json({ events: [] })
      if (url.endsWith('/runs')) return Response.json({ runs: [] })
      return Response.json({ goal: { ...goal('a'), status: 'interrupted', last_result: '模型额度不足，请检查余额。' } })
    }))
    const root = mount(ref('a'))
    await vi.waitFor(() => expect(root.querySelector('.goal-interrupted')?.textContent).toContain('模型额度不足'))
    expect(root.querySelector('.goal-summary')?.getAttribute('aria-expanded')).toBe('false')
    ;(root.querySelector('.goal-summary') as HTMLButtonElement).click()
    await nextTick()
    expect(root.textContent?.match(/模型额度不足/g)).toHaveLength(1)
  })
  it.each([
    [[{ id: 'q', question: 'Question' }], [], 'goal.status_needsAnswer'],
    [[], [{ id: 'c', name: 'file_write' }], 'goal.status_needsApproval'],
    [[{ id: 'q', question: 'Question' }], [{ id: 'c', name: 'file_write' }], 'goal.status_needsAttention'],
    [[], [], 'goal.status_active'],
  ])('shows the actionable status for pending interactions', async (questions, confirmations, expected) => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/pending')) return Response.json({ questions, confirmations })
      if (url.includes('/events?')) return Response.json({ events: [] })
      return Response.json({ goal: goal('a') })
    }))
    const root = mount(ref('a'))
    await vi.waitFor(() => expect(root.querySelector('.goal-summary')?.textContent).toContain(expected))
    expect(root.textContent).toContain('goal.pause')
  })
  it('opens the execution history of a completed goal', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/history')) return Response.json({ goals: [{ id: 'old', objective: '已完成的项目', status: 'completed', last_result: '已交付' }] })
      if (url.endsWith('/old/runs')) return Response.json({ runs: [{ id: 'r', status: 'finished', started_at: 1700000000000, ended_at: 1700000001000, result: '历史执行结果', turns: [{ turn: 1, summary: '历史阶段进度' }] }] })
      return Response.json({ goal: null })
    }))
    const root = mount(ref('a'))
    const button = [...root.querySelectorAll('button')].find(item => item.textContent?.includes('goal.history'))!
    button.click()
    await vi.waitFor(() => expect(root.textContent).toContain('已完成的项目'))
    ;([...root.querySelectorAll('button')].find(item => item.textContent?.includes('goal.viewRuns')) as HTMLButtonElement).click()
    await vi.waitFor(() => expect(root.textContent).toContain('历史执行结果'))
    expect(root.textContent).toContain('历史阶段进度')
  })
  it('shows recent run outcomes and their expandable summaries', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/runs')) return Response.json({ runs: [{ id: 'r1', status: 'finished', started_at: 1700000000000, ended_at: 1700000001000, result: '已完成资料检查', reported_tokens: 200, turns: [{ turn: 1, summary: '检索了项目文档', created_at: 1700000000100 }] }, { id: 'r2', status: 'interrupted', started_at: 1700000002000, ended_at: 1700000003000, result: '等待重试', reported_tokens: null, turns: [] }] })
      if (url.endsWith('/pending')) return Response.json({ questions: [], confirmations: [] })
      if (url.includes('/events?')) return Response.json({ events: [] })
      return Response.json({ goal: { ...goal('a'), status: 'paused' } })
    }))
    const root = mount(ref('a'))
    await vi.waitFor(() => expect(root.querySelector('.goal-summary')).not.toBeNull())
    ;(root.querySelector('.goal-summary') as HTMLButtonElement).click()
    await vi.waitFor(() => expect(root.querySelectorAll('.goal-run')).toHaveLength(2))
    expect(root.textContent).toContain('goal.run_finished')
    expect(root.textContent).toContain('goal.run_interrupted')
    expect(root.textContent).toContain('已完成资料检查')
    expect(root.textContent).toContain('检索了项目文档')
    expect(root.textContent).toContain('goal.reportedTokens')
    expect(root.textContent).toContain('goal.tokensUnknown')
    expect(root.querySelector('details')?.open).toBe(false)
  })
  it('does not display the same settled answer twice', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/pending')) return Response.json({ questions: [], confirmations: [] })
      if (url.includes('/events?')) return Response.json({ events: [{ sequence: 1, run_id: 'r', event: 'content', payload: { content: 'result text' } }] })
      return Response.json({ goal: { ...goal('a'), status: 'paused', last_result: 'result text' } })
    }))
    const root = mount(ref('a'))
    await vi.waitFor(() => expect(root.querySelector('.goal-summary')).not.toBeNull())
    ;(root.querySelector('.goal-summary') as HTMLButtonElement).click()
    await vi.waitFor(() => expect(root.textContent).toContain('result text'))
    expect(root.textContent?.match(/result text/g)).toHaveLength(1)
    expect(root.querySelector('.goal-output')).toBeNull()
  })
  it('preserves a question reply when the answer request fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/question-answer')) return new Response('', { status: 500 })
      if (url.endsWith('/pending')) return Response.json({ questions: [{ id: 'q', question: 'Question' }], confirmations: [] })
      if (url.includes('/events?')) return Response.json({ events: [] })
      return Response.json({ goal: goal('a') })
    }))
    const root = mount(ref('a'))
    await vi.waitFor(() => expect(root.querySelector('.goal-pending input')).not.toBeNull())
    const input = root.querySelector('.goal-pending input') as HTMLInputElement
    input.value = 'keep my answer'; input.dispatchEvent(new Event('input')); await nextTick()
    root.querySelector('.goal-pending form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await vi.waitFor(() => expect(root.textContent).toContain('goal.actionError'))
    expect(input.value).toBe('keep my answer')
  })
  it('restores an unsent draft after remount only while its question is still pending', async () => {
    let questions = [{ id: 'q', question: 'Question' }]
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/pending')) return Response.json({ questions, confirmations: [] })
      if (url.includes('/events?')) return Response.json({ events: [] })
      return Response.json({ goal: goal('a') })
    }))
    let root = mount(ref('a'))
    await vi.waitFor(() => expect(root.querySelector('.goal-pending input')).not.toBeNull())
    const input = root.querySelector('.goal-pending input') as HTMLInputElement
    input.value = 'draft before refresh'; input.dispatchEvent(new Event('input')); await nextTick()
    unmount?.(); document.body.innerHTML = ''
    root = mount(ref('a'))
    await vi.waitFor(() => expect((root.querySelector('.goal-pending input') as HTMLInputElement | null)?.value).toBe('draft before refresh'))
    unmount?.(); document.body.innerHTML = ''
    questions = [{ id: 'new-q', question: 'New question' }]
    root = mount(ref('a'))
    await vi.waitFor(() => expect(root.textContent).toContain('New question'))
    expect((root.querySelector('.goal-pending input') as HTMLInputElement).value).toBe('')
    expect(sessionStorage.length).toBe(0)
  })
  it('does not carry an unsent question reply into another session', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/pending')) return Response.json({ questions: [{ id: url.includes('/a/') ? 'qa' : 'qb', question: 'Question' }], confirmations: [] })
      if (url.includes('/events?')) return Response.json({ events: [] })
      return Response.json({ goal: goal(url.includes('/a/') ? 'a' : 'b') })
    }))
    const session = ref('a'), root = mount(session)
    await vi.waitFor(() => expect(root.querySelector('.goal-pending input')).not.toBeNull())
    const input = root.querySelector('.goal-pending input') as HTMLInputElement
    input.value = 'private draft'; input.dispatchEvent(new Event('input')); await nextTick()
    session.value = 'b'
    await vi.waitFor(() => expect(root.querySelector('.goal-text')?.textContent).toBe('b'))
    await vi.waitFor(() => expect(root.querySelector('.goal-pending input')).not.toBeNull())
    expect((root.querySelector('.goal-pending input') as HTMLInputElement).value).toBe('')
  })
  it('keeps drafts separate for each pending question and discards expired drafts', async () => {
    let questions = [{ id: 'q1', question: 'First question' }, { id: 'q2', question: 'Second question' }]
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/pending')) return Response.json({ questions, confirmations: [] })
      if (url.includes('/events?')) return Response.json({ events: [] })
      if (url.endsWith('/runs')) return Response.json({ runs: [] })
      return Response.json({ goal: goal('a') })
    }))
    const root = mount(ref('a'))
    await vi.waitFor(() => expect(root.querySelectorAll('.goal-pending input')).toHaveLength(2))
    const inputs = root.querySelectorAll<HTMLInputElement>('.goal-pending input')
    inputs[0].value = 'first draft'; inputs[0].dispatchEvent(new Event('input')); await nextTick()
    expect(inputs[1].value).toBe('')
    inputs[1].value = 'second draft'; inputs[1].dispatchEvent(new Event('input')); await nextTick()
    expect(inputs[0].value).toBe('first draft')
    questions = [{ id: 'q2', question: 'Second question' }, { id: 'q3', question: 'Third question' }]
    ;(root.querySelector('.goal-summary') as HTMLButtonElement).click()
    await vi.waitFor(() => expect(root.textContent).toContain('Third question'))
    const nextInputs = root.querySelectorAll<HTMLInputElement>('.goal-pending input')
    expect(nextInputs[0].value).toBe('second draft')
    expect(nextInputs[1].value).toBe('')
  })
  it('does not save an old draft into a replacement goal', async () => {
    let current = { ...goal('a'), status: 'paused' }
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/pending')) return Response.json({ questions: [], confirmations: [] })
      if (url.includes('/events?')) return Response.json({ events: [] })
      return Response.json({ goal: current })
    })
    vi.stubGlobal('fetch', fetchMock)
    const root = mount(ref('session'))
    await vi.waitFor(() => expect(root.querySelector('.goal-summary')).not.toBeNull())
    ;(root.querySelector('.goal-summary') as HTMLButtonElement).click(); await nextTick()
    ;([...root.querySelectorAll('button')].find(item => item.textContent?.includes('goal.edit')) as HTMLButtonElement).click(); await nextTick()
    const input = root.querySelector('#goal-edit-objective') as HTMLTextAreaElement
    input.value = 'unsaved draft'; input.dispatchEvent(new Event('input'))
    current = { ...goal('replacement'), status: 'paused' }
    await vi.waitFor(() => expect(root.querySelector('.goal-text')?.textContent).toBe('replacement'), { timeout: 3000 })
    expect(input.value).toBe('unsaved draft')
    expect(root.textContent).toContain('goal.editChanged')
    expect(([...root.querySelectorAll('button')].find(item => item.textContent?.includes('goal.save')) as HTMLButtonElement).disabled).toBe(true)
  })
  it('edits a stopped goal using the version displayed when editing began', async () => {
    let current = { ...goal('a'), status: 'paused', acceptance: 'old' }
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/edit')) { const data = JSON.parse(String(init?.body)); current = { ...current, objective: data.objective, acceptance: data.acceptance, version: 2 }; return Response.json({ ok: true }) }
      if (url.endsWith('/pending')) return Response.json({ questions: [], confirmations: [] })
      if (url.includes('/events?')) return Response.json({ events: [] })
      return Response.json({ goal: current })
    })
    vi.stubGlobal('fetch', fetchMock)
    const root = mount(ref('a'))
    await vi.waitFor(() => expect(root.querySelector('.goal-summary')).not.toBeNull())
    ;(root.querySelector('.goal-summary') as HTMLButtonElement).click(); await nextTick()
    ;([...root.querySelectorAll('button')].find(item => item.textContent?.includes('goal.edit')) as HTMLButtonElement).click(); await nextTick()
    const input = root.querySelector('#goal-edit-objective') as HTMLTextAreaElement
    input.value = 'new goal'; input.dispatchEvent(new Event('input')); await nextTick()
    ;([...root.querySelectorAll('button')].find(item => item.textContent?.includes('goal.save')) as HTMLButtonElement).click()
    await vi.waitFor(() => expect(root.querySelector('.goal-text')?.textContent).toBe('new goal'))
    const post = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/edit'))!
    expect(JSON.parse(String(post[1]?.body))).toMatchObject({ version: 1, objective: 'new goal', acceptance: 'old' })
  })
  it('starts with the currently selected model and interface language', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (init?.method === 'POST') return Response.json({ ok: true })
      if (url.endsWith('/pending')) return Response.json({ questions: [], confirmations: [] })
      if (url.includes('/events?')) return Response.json({ events: [] })
      return Response.json({ goal: { ...goal('a'), status: 'paused' } })
    })
    vi.stubGlobal('fetch', fetchMock)
    const root = mount(ref('a'))
    await vi.waitFor(() => expect(root.textContent).toContain('goal.start'))
    ;(root.querySelector('.goal-summary') as HTMLButtonElement).click(); await nextTick()
    const select = root.querySelector('.goal-turn-limit select') as HTMLSelectElement
    select.value = '5'; select.dispatchEvent(new Event('change')); await nextTick()
    expect(root.textContent).toContain('goal.turnCost')
    const button = [...root.querySelectorAll('button')].find(item => item.textContent?.includes('goal.start'))!
    button.click()
    await vi.waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true))
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')!
    expect(JSON.parse(String(post[1]?.body))).toMatchObject({ model: 'selected-model', language: 'zh', maxGoalTurns: 5 })
  })
  it('catches up with more than five pages without waiting for the polling interval', async () => {
    const cursors: number[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/pending')) return Response.json({ questions: [], confirmations: [] })
      if (url.includes('/events?')) {
        const after = Number(new URL(url, 'http://local').searchParams.get('after')); cursors.push(after)
        return Response.json({ events: Array.from({ length: Math.min(100, 605 - after) }, (_, i) => ({ sequence: after + i + 1, run_id: 'run', event: 'content_chunk', payload: { text: after + i === 604 ? 'LATEST' : '.' } })) })
      }
      return Response.json({ goal: goal('a') })
    }))
    const root = mount(ref('a'))
    await vi.waitFor(() => expect(root.querySelector('.goal-summary')).not.toBeNull())
    ;(root.querySelector('.goal-summary') as HTMLButtonElement).click()
    await vi.waitFor(() => expect(root.querySelector('.goal-output')?.textContent).toContain('LATEST'))
    expect(cursors.slice(0, 7)).toEqual([0, 100, 200, 300, 400, 500, 600])
    expect(cursors.slice(7).every(cursor => cursor === 605)).toBe(true)
  })

  it('ignores a late response after switching sessions', async () => {
    let finishOld!: (response: Response) => void
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url === '/api/sessions/a/goal') return new Promise<Response>(resolve => { finishOld = resolve })
      if (url.endsWith('/pending')) return Promise.resolve(Response.json({ questions: [], confirmations: [] }))
      if (url.includes('/events?')) return Promise.resolve(Response.json({ events: [] }))
      return Promise.resolve(Response.json({ goal: goal('b') }))
    }))
    const session = ref('a'), root = mount(session)
    await vi.waitFor(() => expect(finishOld).toBeTypeOf('function'))
    session.value = 'b'; await nextTick()
    await vi.waitFor(() => expect(root.querySelector('.goal-text')?.textContent).toBe('b'))
    finishOld(Response.json({ goal: goal('a') }))
    await nextTick(); await nextTick()
    expect(root.querySelector('.goal-text')?.textContent).toBe('b')
  })
})
