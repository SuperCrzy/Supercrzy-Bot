/**
 * Local-only, disposable proof of the cloud task protocol. This is not a cloud
 * service or a general browser agent. It accepts only a loopback test website.
 *
 * Usage: tsx scripts/cloud-browser-poc.ts enqueue <fresh-temp-dir> <loopback-url>
 *        tsx scripts/cloud-browser-poc.ts worker  <same-temp-dir>
 *        tsx scripts/cloud-browser-poc.ts status  <same-temp-dir>
 */
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, sep } from 'node:path'
import Database from 'better-sqlite3'
import { chromium } from 'playwright-core'
import { detectBrowserPath } from '../src/services/ai-browser'
import { CloudTaskStore } from '../src/services/cloud-task-store'
import { runNextCloudTask } from '../src/services/cloud-task-runner'

const [mode, requestedRoot, inputUrl] = process.argv.slice(2)
if (!['enqueue', 'worker', 'status'].includes(mode) || !requestedRoot || !isAbsolute(requestedRoot)) throw new Error('Expected mode and an absolute temporary directory')
const root = realpathSync(requestedRoot), temp = realpathSync(tmpdir()), relativeRoot = relative(temp, root)
if (!relativeRoot || relativeRoot === '..' || relativeRoot.startsWith(`..${sep}`) || isAbsolute(relativeRoot)) throw new Error('PoC database must be in a dedicated temporary directory')

function testUrl(raw: string): URL {
  const url = new URL(raw)
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || !url.port || url.username || url.password) throw new Error('PoC only permits an explicit loopback HTTP test URL')
  return url
}

const db = new Database(join(root, 'cloud-browser-poc.sqlite'))
db.pragma('journal_mode = WAL')
db.pragma('foreign_keys = ON')
const store = new CloudTaskStore(db)
try {
  if (mode === 'enqueue') {
    const url = testUrl(inputUrl || '')
    const result = store.enqueue({ accountId: 'poc-account', taskId: 'poc-task', targetId: 'poc-browser', environmentId: 'poc-environment', prompt: JSON.stringify({ url: url.href }) })
    console.log(JSON.stringify({ taskId: result.task.task_id, status: result.task.status, duplicate: result.duplicate }))
  } else if (mode === 'status') {
    const task = store.get('poc-account', 'poc-task')
    console.log(JSON.stringify(task ? { status: task.status, result: task.result, events: store.events('poc-account', 'poc-task').map(event => event.kind) } : null))
  } else {
    const result = await runNextCloudTask({ store, accountId: 'poc-account', targetId: 'poc-browser', execute: async ({ task, signal, report }) => {
      const url = testUrl(JSON.parse(task.prompt).url)
      // Playwright defaults chromiumSandbox to false. Require it explicitly;
      // failure to launch must not silently fall back to an unsandboxed browser.
      // This browser sandbox is not a tenant or network isolation boundary.
      const browser = await chromium.launch({ executablePath: detectBrowserPath() || undefined, headless: true, chromiumSandbox: true })
      const abort = () => { void browser.close().catch(() => {}) }
      signal.addEventListener('abort', abort, { once: true })
      try {
        if (signal.aborted) return { outcome: 'cancelled', result: '' }
        const context = await browser.newContext({ serviceWorkers: 'block' })
        await context.route('**/*', route => {
          try { return new URL(route.request().url()).origin === url.origin ? route.continue() : route.abort() }
          catch { return route.abort() }
        })
        const page = await context.newPage()
        report('正在打开测试页面')
        await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 15_000 })
        report('正在读取页面内容')
        const text = (await page.locator('body').innerText({ timeout: 5_000 })).slice(0, 5_000)
        return { outcome: 'completed', result: JSON.stringify({ url: page.url(), title: await page.title(), text }) }
      } catch (error) {
        if (signal.aborted) return { outcome: 'cancelled', result: '' }
        throw error
      } finally { signal.removeEventListener('abort', abort); await browser.close().catch(() => {}) }
    } })
    console.log(JSON.stringify(result))
  }
} finally { db.close() }
