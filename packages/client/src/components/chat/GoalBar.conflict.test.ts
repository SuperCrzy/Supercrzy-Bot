// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { createApp, h, nextTick } from 'vue'
import GoalBar from './GoalBar.vue'
vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string) => key, locale: { value: 'zh' } }) }))
vi.mock('@/stores/account', () => ({ useAccountStore: () => ({ accountId: 'account' }) }))
vi.mock('@/stores/app', () => ({ useAppStore: () => ({ currentModel: 'model' }) }))
afterEach(() => { document.body.innerHTML = ''; vi.unstubAllGlobals() })
it('preserves an edited draft and explains a version conflict', async () => {
  const sent: number[] = []
  const current = { id: 'g', objective: '旧目标', acceptance: '', status: 'paused', version: 1, elapsed_ms: 0, last_result: '' }
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (init?.method === 'POST' && url.endsWith('/edit')) { sent.push(JSON.parse(String(init.body)).version); if (sent.length === 1) { current.version = 2; current.objective = '其他修改'; return Response.json({ error: 'goal_changed_or_running' }, { status: 409 }) } return Response.json({ ok: true }) }
    if (url.endsWith('/pending')) return Response.json({ questions: [], confirmations: [] })
    if (url.endsWith('/runs')) return Response.json({ runs: [] })
    if (url.includes('/events?')) return Response.json({ events: [] })
    return Response.json({ goal: current })
  }))
  const root = document.createElement('div'); document.body.append(root)
  const app = createApp({ render: () => h(GoalBar, { sessionId: 's' }) })
  app.config.globalProperties.$t = (key: string) => key
  app.mount(root)
  try {
    await vi.waitFor(() => expect(root.querySelector('.goal-summary')).toBeTruthy())
    ;(root.querySelector('.goal-summary') as HTMLButtonElement).click()
    await vi.waitFor(() => expect([...root.querySelectorAll('button')].some(b => b.textContent === 'goal.edit')).toBe(true))
    ;[...root.querySelectorAll('button')].find(b => b.textContent === 'goal.edit')!.click()
    await nextTick()
    const input = root.querySelector('#goal-edit-objective') as HTMLTextAreaElement
    input.value = '保留的草稿'; input.dispatchEvent(new Event('input')); await nextTick()
    ;[...root.querySelectorAll('button')].find(b => b.textContent === 'goal.save')!.click()
    await vi.waitFor(() => expect(root.textContent).toContain('goal.editConflict'))
    expect(input.value).toBe('保留的草稿')
    // The automatic two-second refresh must not erase an unresolved action error.
    await new Promise(resolve => setTimeout(resolve, 2200))
    expect(root.textContent).toContain('goal.editConflict')
    expect(input.value).toBe('保留的草稿')
    expect(root.querySelector('.goal-conflict')?.textContent).toContain('其他修改')
    expect([...root.querySelectorAll('button')].find(b => b.textContent === 'goal.save')?.disabled).toBe(true)
    ;[...root.querySelectorAll('button')].find(b => b.textContent === 'goal.keepDraft')!.click()
    await nextTick()
    expect(input.value).toBe('保留的草稿')
    ;[...root.querySelectorAll('button')].find(b => b.textContent === 'goal.save')!.click()
    await vi.waitFor(() => expect(sent).toEqual([1, 2]))
  } finally { app.unmount() }
})
