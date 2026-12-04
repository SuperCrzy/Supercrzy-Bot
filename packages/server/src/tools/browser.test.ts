import { beforeEach, expect, it, vi } from 'vitest'

const mock = vi.hoisted(() => ({ navigate: vi.fn(), read: vi.fn(), screenshot: vi.fn(), typeText: vi.fn(), interactive: vi.fn(), clickAt: vi.fn(), clickText: vi.fn() }))
vi.mock('../services/ai-browser', () => ({ browserKey: (key: string) => key, browserSession: () => mock }))
import browser from './browser'

beforeEach(() => { vi.resetAllMocks(); mock.read.mockResolvedValue({ text: '' }); mock.screenshot.mockResolvedValue({}) })
it('reports a failed navigation without presenting the old page as a successful result', async () => {
  mock.navigate.mockResolvedValue({ url: 'https://old.example/', title: 'Old', error: 'connection refused' })
  const result = await browser.execute({ action: 'navigate', url: 'https://new.example/' }, { sessionId: 'test' })
  expect(result).toContain('导航失败')
  expect(result).toContain('connection refused')
  expect(result).not.toContain('已打开')
  expect(mock.read).not.toHaveBeenCalled()
})
it('reports a successful navigation normally', async () => {
  mock.navigate.mockResolvedValue({ url: 'https://new.example/', title: 'New' })
  const result = await browser.execute({ action: 'navigate', url: 'https://new.example/' }, { sessionId: 'test' })
  expect(result).toContain('已打开 https://new.example/')
})
it('explains why typing failed', async () => {
  mock.typeText.mockResolvedValue({ ok: false, error: '未找到输入框: "搜索"' })
  const result = await browser.execute({ action: 'type', text: '测试', into: '搜索' }, { sessionId: 'test' })
  expect(result).toContain('未找到输入框')
  expect(result).not.toContain('已输入')
})
it('reports page inspection errors instead of claiming the page is empty', async () => {
  mock.interactive.mockRejectedValue(new Error('browser disconnected'))
  const result = await browser.execute({ action: 'look' }, { sessionId: 'test' })
  expect(result).toContain('browser disconnected')
  expect(result).not.toContain('无可点击简单页')
})
it('rejects incomplete click coordinates and reports click failures clearly', async () => {
  expect(await browser.execute({ action: 'click', x: 10 }, { sessionId: 'test' })).toContain('有效的 x/y')
  expect(mock.clickAt).not.toHaveBeenCalled()
  mock.clickText.mockResolvedValue({ ok: false, error: '未找到' })
  const result = await browser.execute({ action: 'click', text: '提交' }, { sessionId: 'test' })
  expect(result).toContain('点击失败')
  expect(result).not.toContain('已点击')
})
it('reads bounded page content and makes possible truncation visible', async () => {
  mock.read.mockResolvedValue({ url: 'https://example.test/', title: 'Title', text: '正文内容' })
  const result = await browser.execute({ action: 'read', maxChars: 4 }, { sessionId: 'test' })
  expect(result).toContain('正文内容')
  expect(result).toContain('可能已截断')
  expect(mock.read).toHaveBeenCalledWith(4)
  expect(await browser.execute({ action: 'read', maxChars: 20001 }, { sessionId: 'test' })).toContain('1–20000')
})
it('requires a page version before reading subsequent segments', async () => {
  expect(await browser.execute({ action: 'read', offset: 100 }, { sessionId: 'test' })).toContain('pageVersion')
  expect(mock.read).not.toHaveBeenCalled()
})
