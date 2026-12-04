import { afterAll, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ExcelJS from 'exceljs'
import { extractUploadText } from './upload-document-text'

const dir = mkdtempSync(join(tmpdir(), 'document-extract-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
it('extracts text with a truncation flag', async () => {
  const path = join(dir, 'test.txt')
  writeFileSync(path, 'a'.repeat(50_001))
  const result = await extractUploadText(path, 'test.txt', 'text/plain')
  expect(result).toMatchObject({ readable: true, truncated: true })
  expect(result.content).toHaveLength(50_000)
})
it('decodes Chinese GBK and UTF-16 text without corrupting the content', async () => {
  const gbk = join(dir, 'gbk.csv'), utf16 = join(dir, 'utf16.txt')
  writeFileSync(gbk, Buffer.from([0xd6, 0xd0, 0xb9, 0xfa]))
  writeFileSync(utf16, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('中文', 'utf16le')]))
  expect((await extractUploadText(gbk, 'gbk.csv', 'text/csv')).content).toBe('中国')
  expect((await extractUploadText(utf16, 'utf16.txt', 'text/plain')).content).toBe('中文')
})
it('does not claim binary content mislabeled as text is readable', async () => {
  const path = join(dir, 'binary.txt')
  writeFileSync(path, Buffer.from([0, 1, 2, 3]))
  expect(await extractUploadText(path, 'binary.txt', 'text/plain')).toEqual({ readable: false })
})
it('reads known text extensions when an uploader reports a generic MIME type', async () => {
  const path = join(dir, 'generic')
  writeFileSync(path, 'name,amount\nAlice,42')
  expect(await extractUploadText(path, 'data.csv', 'application/octet-stream')).toMatchObject({ readable: true, content: 'name,amount\nAlice,42' })
  expect(await extractUploadText(path, 'data.unknown', 'application/octet-stream')).toEqual({ readable: false })
  writeFileSync(path, Buffer.from([0, 1, 2, 3]))
  expect(await extractUploadText(path, 'data.csv', 'application/octet-stream')).toEqual({ readable: false })
})
it('extracts sheet names and cell values from an actual workbook', async () => {
  const path = join(dir, 'test.xlsx'), workbook = new ExcelJS.Workbook()
  workbook.addWorksheet('Sales').addRow(['Month', 42])
  await workbook.xlsx.writeFile(path)
  const result = await extractUploadText(path, 'test.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  expect(result).toMatchObject({ readable: true, truncated: false })
  expect(result.content).toContain('Sheet: Sales\nMonth\t42')
})
it('does not claim unsupported or oversized uploads are readable', async () => {
  const path = join(dir, 'test.bin')
  writeFileSync(path, Buffer.alloc(5 * 1024 * 1024 + 1))
  expect(await extractUploadText(path, 'test.pdf', 'application/pdf')).toEqual({ readable: false })
  expect(await extractUploadText(path, 'test.bin', 'application/octet-stream')).toEqual({ readable: false })
})
