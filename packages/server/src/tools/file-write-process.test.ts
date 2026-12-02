import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'file-write-kill-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

describe('file_write process interruption', () => {
  it.skipIf(process.platform === 'win32')('keeps the old file when killed after a partial staged write', async () => {
    const target = join(dir, 'important.txt')
    writeFileSync(target, 'original data')
    const moduleUrl = pathToFileURL(resolve('src/tools/file-write.ts')).href
    // Wrap only the child process's staging handle. The actual implementation
    // opens and writes the temp file; the wrapper pauses after partial bytes so
    // the parent can kill the process at a deterministic point.
    const childSource = `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const originalOpen = fs.promises.open;
      fs.promises.open = async (...args) => {
        const handle = await originalOpen(...args);
        const write = handle.writeFile.bind(handle);
        handle.writeFile = async () => {
          await write('partial new data');
          process.stdout.write('STAGED\\n');
          setInterval(() => {}, 1000);
          await new Promise(() => {});
        };
        return handle;
      };
      syncBuiltinESMExports();
      const { writeFileAtomic } = await import(${JSON.stringify(moduleUrl)});
      await writeFileAtomic(process.env.GOAL_TEST_TARGET, 'complete replacement');
    `
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', childSource], {
      cwd: process.cwd(), env: { ...process.env, GOAL_TEST_TARGET: target }, stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = '', stderr = ''
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    try {
      await viWaitForStaging()
      child.kill('SIGKILL')
      const outcome = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit, reject) => {
        child.once('error', reject)
        child.once('exit', (code, signal) => resolveExit({ code, signal }))
      })
      expect(outcome.signal).toBe('SIGKILL')
      expect(readFileSync(target, 'utf8')).toBe('original data')
      const staged = readdirSync(dir).filter(name => name.endsWith('.tmp'))
      expect(staged).toHaveLength(1)
      expect(readFileSync(join(dir, staged[0]), 'utf8')).toBe('partial new data')
    } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') }

    async function viWaitForStaging() {
      const deadline = Date.now() + 5000
      while (!stdout.includes('STAGED\n')) {
        if (child.exitCode !== null || child.signalCode !== null) throw new Error(`child exited before staging: ${stderr}`)
        if (Date.now() > deadline) throw new Error(`staging timeout: ${stderr}`)
        await new Promise(resolveWait => setTimeout(resolveWait, 20))
      }
    }
  }, 10000)
})
