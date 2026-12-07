import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { extname } from 'node:path'

const MAX_INPUT_BYTES = 5 * 1024 * 1024
const MAX_TEXT_LENGTH = 50_000
const TEXT_EXTENSIONS = new Set(['.txt', '.md', '.csv', '.tsv', '.json', '.jsonl', '.yaml', '.yml', '.xml', '.toml', '.ini', '.log', '.py', '.js', '.ts', '.tsx', '.jsx', '.html', '.css', '.sql', '.sh'])

export function decodeUploadText(buffer: Buffer): string | undefined {
  const bom = buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe ? 'utf-16le'
    : buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff ? 'utf-16be' : undefined
  for (const encoding of bom ? [bom] : ['utf-8', 'gb18030']) {
    try {
      const text = new TextDecoder(encoding, { fatal: true }).decode(buffer)
      if (!text.includes('\0')) return text
    } catch { /* Try the next supported encoding. */ }
  }
  return undefined
}

/** Refuse oversized ZIP containers before DOCX/XLSX parsers decompress their entries. */
function boundedOfficeArchive(buffer: Buffer): boolean {
  let end = -1
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65_557); i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50 && i + 22 + buffer.readUInt16LE(i + 20) === buffer.length) { end = i; break }
  }
  if (end < 0 || buffer.readUInt16LE(end + 4) !== 0 || buffer.readUInt16LE(end + 6) !== 0) return false
  const count = buffer.readUInt16LE(end + 10), size = buffer.readUInt32LE(end + 12), offset = buffer.readUInt32LE(end + 16)
  if (count > 1_000 || count === 0xffff || size === 0xffffffff || offset === 0xffffffff || offset + size > end) return false
  let pos = offset, total = 0
  for (let i = 0; i < count; i++) {
    if (pos + 46 > end || buffer.readUInt32LE(pos) !== 0x02014b50 || (buffer.readUInt16LE(pos + 8) & 1)) return false
    const uncompressed = buffer.readUInt32LE(pos + 24)
    if (uncompressed === 0xffffffff || (total += uncompressed) > 30 * 1024 * 1024) return false
    pos += 46 + buffer.readUInt16LE(pos + 28) + buffer.readUInt16LE(pos + 30) + buffer.readUInt16LE(pos + 32)
    if (pos > end) return false
  }
  return pos === offset + size
}

/** Extract a bounded preview. An empty or unsupported document is not reported as read. */
export async function extractUploadText(path: string, name: string, mime: string): Promise<{ readable: boolean; content?: string; truncated?: boolean; version?: string }> {
  const ext = extname(name).toLowerCase()
  const kind = ext === '.pdf' ? 'pdf' : ext === '.docx' ? 'docx' : ext === '.xlsx' ? 'xlsx'
    : mime.startsWith('text/') || ['application/json', 'application/xml', 'application/yaml', 'application/javascript'].includes(mime) || ((!mime || mime === 'application/octet-stream') && TEXT_EXTENSIONS.has(ext)) ? 'text' : undefined
  if (!kind) return { readable: false }
  const { stat } = await import('node:fs/promises')
  if ((await stat(path)).size > MAX_INPUT_BYTES) return { readable: false }
  const buffer = await readFile(path)
  if ((kind === 'docx' || kind === 'xlsx') && !boundedOfficeArchive(buffer)) return { readable: false }
  let content = '', truncated = false
  if (kind === 'text') {
    const decoded = decodeUploadText(buffer)
    if (decoded === undefined) return { readable: false }
    content = decoded
  }
  if (kind === 'pdf') {
    const { PDFParse } = await import('pdf-parse')
    const parser = new PDFParse({ data: buffer })
    try { content = (await parser.getText()).text || '' }
    finally { await (parser as unknown as { destroy?: () => Promise<void> }).destroy?.() }
  }
  if (kind === 'docx') {
    const { default: mammoth } = await import('mammoth')
    content = (await mammoth.extractRawText({ buffer })).value
  }
  if (kind === 'xlsx') {
    const ExcelJS = await import('exceljs')
    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.load(buffer as any)
    const parts: string[] = []
    let length = 0
    const add = (line: string) => { if (length >= MAX_TEXT_LENGTH) { truncated = true; return }; parts.push(line); length += line.length + 1 }
    for (const sheet of workbook.worksheets) {
      add(`Sheet: ${sheet.name}`)
      sheet.eachRow(row => {
        if (length >= MAX_TEXT_LENGTH) { truncated = true; return }
        add((row.values as unknown[]).slice(1).map(value => value == null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value)).join('\t'))
      })
    }
    content = parts.join('\n')
  }
  if (!content.trim()) return { readable: false }
  return { readable: true, content: content.slice(0, MAX_TEXT_LENGTH), truncated: truncated || content.length > MAX_TEXT_LENGTH, ...(kind === 'text' ? { version: createHash('sha256').update(buffer).digest('hex') } : {}) }
}
