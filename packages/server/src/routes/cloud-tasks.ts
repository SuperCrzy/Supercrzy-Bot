import Router from 'koa-router'
import type { Context } from 'koa'
import { CloudTaskStore } from '../services/cloud-task-store'

/** The host must verify credentials and resolve only targets owned by that account. */
export function createCloudTasksRouter(deps: {
  store: CloudTaskStore
  authenticate: (ctx: Context) => string | null | Promise<string | null>
  resolveTarget: (accountId: string, targetId: string) => { environmentId: string; ready: boolean } | null | Promise<{ environmentId: string; ready: boolean } | null>
}) {
  const router = new Router({ prefix: '/api/cloud-tasks' })
  const refreshTask = (accountId: string, task: NonNullable<ReturnType<CloudTaskStore['get']>>) => {
    if (task.status !== 'running') return task
    deps.store.interruptExpired(accountId, task.target_id)
    return deps.store.get(accountId, task.task_id) || task
  }
  router.use(async (ctx, next) => {
    ctx.set('Cache-Control', 'no-store')
    const accountId = await deps.authenticate(ctx)
    if (!accountId) { ctx.status = 401; ctx.body = { error: 'not_authenticated' }; return }
    ctx.state.cloudAccountId = accountId
    await next()
  })
  router.post('/', async ctx => {
    const body = ctx.request.body as { taskId?: unknown; targetId?: unknown; prompt?: unknown } | undefined
    if (typeof body?.taskId !== 'string' || !body.taskId.trim() || body.taskId.length > 200 || typeof body.targetId !== 'string' || !body.targetId.trim() || body.targetId.length > 200 || typeof body.prompt !== 'string' || !body.prompt.trim() || body.prompt.length > 32_000) { ctx.status = 400; ctx.body = { error: 'invalid_cloud_task' }; return }
    const accountId = ctx.state.cloudAccountId as string
    // A retry must be able to recover the original receipt even if the target
    // has since gone offline or been removed. Never change its environment.
    const returnPrior = () => {
      const prior = deps.store.get(accountId, body.taskId as string)
      if (!prior) return false
      if (prior.target_id !== body.targetId || prior.prompt !== body.prompt) { ctx.status = 409; ctx.body = { error: 'task_id_conflict' }; return true }
      ctx.status = 200; ctx.body = { task: publicTask(refreshTask(accountId, prior)), duplicate: true }; return true
    }
    if (returnPrior()) return
    const target = await deps.resolveTarget(accountId, body.targetId)
    // Another request may have committed while target resolution awaited.
    if ((!target || !target.ready) && returnPrior()) return
    if (!target) { ctx.status = 404; ctx.body = { error: 'target_not_found' }; return }
    if (!target.ready) { ctx.status = 503; ctx.body = { error: 'target_unavailable' }; return }
    try {
      const { task, duplicate } = deps.store.enqueue({ accountId, taskId: body.taskId, targetId: body.targetId, environmentId: target.environmentId, prompt: body.prompt })
      ctx.status = duplicate ? 200 : 202
      ctx.body = { task: publicTask(duplicate ? refreshTask(accountId, task) : task), duplicate }
    } catch (error) {
      const message = error instanceof Error ? error.message : ''
      if (message !== 'task_id_conflict' && message !== 'invalid_cloud_task') throw error
      ctx.status = message === 'task_id_conflict' ? 409 : 400; ctx.body = { error: message }
    }
  })
  router.get('/', ctx => {
    const raw = ctx.query.before
    if (raw !== undefined && (typeof raw !== 'string' || !/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw)))) { ctx.status = 400; ctx.body = { error: 'invalid_task_cursor' }; return }
    const accountId = ctx.state.cloudAccountId as string
    let rows = deps.store.list(accountId, raw === undefined ? undefined : Number(raw), 51)
    for (const targetId of new Set(rows.filter(row => row.task.status === 'running').map(row => row.task.target_id))) deps.store.interruptExpired(accountId, targetId)
    rows = deps.store.list(accountId, raw === undefined ? undefined : Number(raw), 51)
    const page = rows.slice(0, 50)
    ctx.body = { tasks: page.map(({ task }) => { const { result: _result, ...summary } = publicTask(task); return summary }), nextBefore: rows.length > 50 ? page[page.length - 1].cursor : null }
  })
  router.get('/:taskId', ctx => {
    const accountId = ctx.state.cloudAccountId as string
    const task = deps.store.get(accountId, ctx.params.taskId)
    if (!task) { ctx.status = 404; ctx.body = { error: 'task_not_found' }; return }
    ctx.body = { task: publicTask(refreshTask(accountId, task)) }
  })
  router.get('/:taskId/events', ctx => {
    const accountId = ctx.state.cloudAccountId as string
    const task = deps.store.get(accountId, ctx.params.taskId)
    if (!task) { ctx.status = 404; ctx.body = { error: 'task_not_found' }; return }
    if (task.status === 'running') deps.store.interruptExpired(accountId, task.target_id)
    const after = ctx.query.after === undefined ? 0 : Number(ctx.query.after)
    if (!Number.isSafeInteger(after) || after < 0) { ctx.status = 400; ctx.body = { error: 'invalid_event_cursor' }; return }
    ctx.body = { events: deps.store.events(accountId, ctx.params.taskId, after).map(event => ({ ...event, payload: JSON.parse(event.payload) })) }
  })
  router.post('/:taskId/cancel', ctx => {
    const accountId = ctx.state.cloudAccountId as string
    if (!deps.store.get(accountId, ctx.params.taskId)) { ctx.status = 404; ctx.body = { error: 'task_not_found' }; return }
    const result = deps.store.requestCancel(accountId, ctx.params.taskId)
    ctx.status = result === 'requested' ? 202 : result === 'cancelled' ? 200 : 409
    ctx.body = { result }
  })
  return router
}

function publicTask(task: NonNullable<ReturnType<CloudTaskStore['get']>>) {
  return { id: task.task_id, targetId: task.target_id, environmentId: task.environment_id, status: task.status, cancelRequested: !!task.cancel_requested, result: task.result, createdAt: task.created_at, updatedAt: task.updated_at }
}
