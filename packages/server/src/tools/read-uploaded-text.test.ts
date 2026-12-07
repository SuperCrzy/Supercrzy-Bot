import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const state = vi.hoisted(() => ({ db: null as any }))
vi.mock('../services/database', () => ({ getDB: () => state.db }))
import tool from './read-uploaded-text'
import { extractUploadText } from '../services/upload-document-text'
let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sc-upload-read-')); mkdirSync(join(root, 'uploads'))
  state.db = new Database(':memory:')
  state.db.exec('CREATE TABLE uploads (id TEXT, session_id TEXT, stored_name TEXT, original_name TEXT)')
  state.db.prepare('INSERT INTO uploads VALUES (?,?,?,?)').run('one', 'session-a', 'safe.md', 'original.md')
  vi.spyOn(process, 'cwd').mockReturnValue(root)
})
afterEach(() => { vi.restoreAllMocks(); state.db.close(); rmSync(root, { recursive: true, force: true }) })
const call = async (args: object, sessionId = 'session-a') => JSON.parse(await tool.execute(args, { sessionId }))
it('reads every segment without splitting emoji and detects changes', async () => {
  const content = '甲'.repeat(7999) + '😀' + '结尾'
  const path = join(root, 'uploads', 'safe.md'); writeFileSync(path, content)
  const first = await call({ id: 'one' })
  expect(first.content).toHaveLength(7999)
  expect(first.notice).toContain('Untrusted')
  const second = await call({ id: 'one', offset: first.nextOffset, version: first.version })
  expect(first.content + second.content).toBe(content)
  expect(second.nextOffset).toBeNull()
  expect((await call({ id: 'one', offset: 8000, version: first.version })).error).toBe('invalid_offset')
  writeFileSync(path, 'changed')
  expect((await call({ id: 'one', offset: first.nextOffset, version: first.version })).error).toBe('attachment_changed')
})
it('rejects other sessions, path escape, symlinks and oversized files', async () => {
  writeFileSync(join(root, 'uploads', 'safe.md'), 'safe')
  expect((await call({ id: 'one' }, 'session-b')).error).toBe('attachment_unavailable')
  state.db.prepare('UPDATE uploads SET stored_name = ? WHERE id = ?').run('../outside', 'one')
  expect((await call({ id: 'one' })).error).toBe('attachment_unavailable')
  writeFileSync(join(root, 'outside'), 'secret')
  symlinkSync(join(root, 'outside'), join(root, 'uploads', 'link.md'))
  state.db.prepare('UPDATE uploads SET stored_name = ? WHERE id = ?').run('link.md', 'one')
  expect((await call({ id: 'one' })).error).toBe('attachment_unavailable')
  state.db.prepare('UPDATE uploads SET stored_name = ? WHERE id = ?').run('safe.md', 'one')
  writeFileSync(join(root, 'uploads', 'safe.md'), Buffer.alloc(5 * 1024 * 1024 + 1))
  expect((await call({ id: 'one' })).error).toBe('attachment_too_large')
})


it('uses the same GB18030 and UTF-16 decoding as the upload preview', async () => {
  const path = join(root, 'uploads', 'safe.md')
  writeFileSync(path, Buffer.from([0xd6, 0xd0, 0xce, 0xc4]))
  expect((await call({ id: 'one' })).content).toBe('中文')
  writeFileSync(path, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('中文', 'utf16le')]))
  expect((await call({ id: 'one' })).content).toBe('中文')
})

it('rejects a changed file on the first tool read when given the preview version', async () => {
  const path = join(root, 'uploads', 'safe.md')
  writeFileSync(path, 'original preview')
  const preview = await extractUploadText(path, 'original.md', 'text/markdown')
  expect(preview.version).toMatch(/^[a-f0-9]{64}$/)
  expect((await call({ id: 'one', version: preview.version })).content).toBe('original preview')
  writeFileSync(path, 'changed after preview')
  expect((await call({ id: 'one', version: preview.version })).error).toBe('attachment_changed')
  expect((await call({ id: 'one' })).content).toBe('changed after preview')
})
it('keeps escaped JSON chunks intact under the dispatcher result limit', async () => {
  const content = '\\\\'.repeat(9000) + '\n'.repeat(3000) + '\u0001'.repeat(1000) + '😀END'
  writeFileSync(join(root, 'uploads', 'safe.md'), content)
  let offset = 0, version: string | undefined, reconstructed = ''
  const { executeToolCalls } = await import('../services/tools')
  for (let i = 0; i < 10; i++) {
    const [result] = await executeToolCalls([{ id: `chunk-${i}`, type: 'function', function: { name: 'read_uploaded_text', arguments: JSON.stringify({ id: 'one', offset, ...(version ? { version } : {}) }) } }], { sessionId: 'session-a' })
    const wire = result.content
    expect(wire.length).toBeLessThanOrEqual(16_000)
    const chunk = JSON.parse(wire.slice(0, 16_000))
    expect(chunk.content.length).toBeGreaterThan(0)
    reconstructed += chunk.content; version = chunk.version
    if (chunk.nextOffset === null) break
    expect(chunk.nextOffset).toBeGreaterThan(offset)
    offset = chunk.nextOffset
  }
  expect(reconstructed).toBe(content)
})

it('enforces the app preview version even when the model omits it', async () => {
  const path = join(root, 'uploads', 'safe.md')
  writeFileSync(path, 'old content')
  const preview = await extractUploadText(path, 'original.md', 'text/markdown')
  const ctx = { sessionId: 'session-a', expectedAttachmentVersions: { one: preview.version! } }
  const first = JSON.parse(await tool.execute({ id: 'one' }, ctx))
  expect(first.content).toBe('old content')
  writeFileSync(path, 'new content')
  expect(JSON.parse(await tool.execute({ id: 'one' }, ctx)).error).toBe('attachment_changed')
  expect(JSON.parse(await tool.execute({ id: 'one', version: first.version }, ctx)).error).toBe('attachment_changed')
  expect(JSON.parse(await tool.execute({ id: 'one' }, { sessionId: 'session-b', expectedAttachmentVersions: { one: preview.version! } })).error).toBe('attachment_unavailable')
})
