/**
 * The student writing page at phone width, in real Chrome with the real
 * Tailwind build. Before: a fixed 256px document list (open by default) and a
 * 320px assistant panel sat beside the editor, leaving ~119px to write in at
 * 375px. All HTTP data below is synthetic.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { build } from 'esbuild'
import { readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import postcss from 'postcss'
import tailwind from 'tailwindcss'
import { chromium, type Browser, type Page } from 'playwright-core'
import { NOTICE_VERSION } from '../src/lib/dataNotice'

describe.skipIf(process.env.DRAFTTRACE_BROWSER_TESTS !== '1')('student writing page on a phone', { timeout: 90_000 }, () => {
  let server: Server, browser: Browser, base: string
  const errors: string[] = []
  const doc = { type: 'doc', content: [{ type: 'paragraph' }] }
  // Whether the signed-in identity has already acknowledged the student data
  // notice on the server. The layout tests are a returning student; one test
  // is a first-time visitor who must see the notice first.
  let noticeAcked = true

  beforeAll(async () => {
    const bundle = await build({
      stdin: {
        contents: `
          import React from 'react'; import {createRoot} from 'react-dom/client';
          import {BrowserRouter,Routes,Route} from 'react-router-dom';
          import Student from './src/pages/Student';
          createRoot(document.getElementById('root')).render(<BrowserRouter><Routes><Route path="/write" element={<Student/>}/></Routes></BrowserRouter>);
        `,
        resolveDir: process.cwd(), loader: 'tsx',
      },
      bundle: true, write: false, format: 'iife', platform: 'browser', outfile: 'app.js',
      loader: { '.css': 'empty' },
      define: { 'process.env.NODE_ENV': '"production"' },
    })
    const css = (await postcss([tailwind({ config: './tailwind.config.js' })]).process(
      readFileSync('src/index.css', 'utf8') + readFileSync('src/editor/styles.css', 'utf8'),
      { from: 'src/index.css' },
    )).css
    const assignmentSession = { id: 'sess-a1', userId: 'stu-1', assignmentId: 'a1', title: 'Reflection essay on the first unit readings', startedAt: '2026-01-01T00:00:00Z', lastSeenAt: '2026-01-01T00:00:00Z', submittedAt: null, deadlineAt: null }
    const assignment = { id: 'a1', title: assignmentSession.title, instructions: '', dueAt: '2026-12-01T00:00:00Z', unlockAt: null, lockAt: null, state: 'open', aiEnabled: true, mode: null, attempts: [{ sessionId: 'sess-a1', attempt: 2, startedAt: '2026-01-01T00:00:00Z', submittedAt: null }] }
    const session = { id: 'sess-1', userId: 'guest-1', assignmentId: null, title: 'Untitled document', startedAt: '2026-01-01T00:00:00Z', lastSeenAt: '2026-01-01T00:00:00Z', submittedAt: null, deadlineAt: null }
    server = createServer((req, res) => {
      const path = req.url?.split('?')[0] ?? '/'
      const json = (value: unknown, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)) }
      if (path === '/app.js') { res.setHeader('Content-Type', 'application/javascript'); res.end(bundle.outputFiles[0].text); return }
      if (path === '/app.css') { res.setHeader('Content-Type', 'text/css'); res.end(css); return }
      const student = (req.headers.referer ?? '').includes('assignment=')
      if (path === '/api/auth/me') {
        json({ user: student ? { id: 'stu-1', name: 'Student', handle: 'canvas-stu-1', role: 'student' } : { id: 'guest-1', name: 'Guest', handle: 'guest-abc', role: 'student' } })
        return
      }
      if (path === '/api/notice') { json({ version: NOTICE_VERSION, acknowledgedVersion: noticeAcked ? NOTICE_VERSION : null, acknowledgedAt: noticeAcked ? '2026-01-01T00:00:00Z' : null }); return }
      if (path === '/api/notice/ack' && req.method === 'POST') { noticeAcked = true; json({ ok: true, version: NOTICE_VERSION }); return }
      if (path === '/api/assignments/mine') { json({ assignments: student ? [assignment] : [] }); return }
      if (path === '/api/sessions/assignment/a1') { json({ session: assignmentSession, created: false, attempt: 2 }); return }
      if (path === '/api/sessions' && req.method === 'POST') { json({ session }); return }
      if (/^\/api\/sessions\/[^/]+\/doc$/.test(path)) { json({ content: doc, plainText: '' }); return }
      if (/^\/api\/sessions\/[^/]+\/sources$/.test(path)) { json({ sources: [] }); return }
      if (/^\/api\/sessions\/[^/]+\/snapshots$/.test(path)) { json({ ok: true }); return }
      if (/^\/api\/sessions\/[^/]+\/events$/.test(path)) { json({ ok: true, ingested: 0, ids: [] }); return }
      if (/^\/api\/sessions\/[^/]+$/.test(path)) { json({ session: path.endsWith('sess-a1') ? assignmentSession : session }); return }
      if (/^\/api\/chat\//.test(path)) { json({ messages: [] }); return }
      if (path.startsWith('/api/')) { json({ error: 'not in this test' }, 404); return }
      res.setHeader('Content-Type', 'text/html')
      res.end('<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/app.css"></head><body><div id="root"></div><script src="/app.js"></script></body></html>')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    browser = await chromium.launch({ channel: 'chrome', headless: true })
  }, 60_000)
  afterAll(async () => {
    await browser?.close()
    if (server) { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())) }
  })

  async function expectInView(page: Page, selector: string, height: number) {
    const box = (await page.locator(selector).boundingBox())!
    expect(box.y).toBeGreaterThan(0)
    expect(box.y + box.height).toBeLessThanOrEqual(height)
  }

  async function open(width: number, path = '/write'): Promise<Page> {
    const context = await browser.newContext({ viewport: { width, height: 812 } })
    const page = await context.newPage()
    page.on('pageerror', (e) => errors.push(e.message))
    await page.goto(`${base}${path}`)
    await page.locator('.ProseMirror').waitFor()
    return page
  }

  it('shows a first-time guest the data notice on a phone, then opens the editor', async () => {
    noticeAcked = false
    const context = await browser.newContext({ viewport: { width: 375, height: 812 } })
    try {
      const page = await context.newPage()
      page.on('pageerror', (e) => errors.push(e.message))
      await page.goto(`${base}/write`)
      // No session (and so no editor) before the notice is acknowledged.
      const dialog = page.getByRole('dialog')
      await dialog.waitFor()
      expect(await page.locator('.ProseMirror').count()).toBe(0)
      const box = (await dialog.boundingBox())!
      expect(box.x).toBeGreaterThanOrEqual(0)
      expect(box.x + box.width).toBeLessThanOrEqual(375)
      while (await dialog.getByRole('checkbox').count() === 0) await dialog.getByRole('button', { name: 'Next' }).click()
      const start = dialog.getByRole('button', { name: 'Start writing' })
      expect(await start.isDisabled()).toBe(true)
      await dialog.getByRole('checkbox').check()
      await start.click()
      await page.locator('.ProseMirror').waitFor()
      expect(await page.getByRole('dialog').count()).toBe(0)
      expect(noticeAcked).toBe(true)
      expect(errors).toEqual([])
    } finally {
      noticeAcked = true
      await context.close()
    }
  })

  it('gives the editor nearly the whole width at 375px, with no sideways page scroll', async () => {
    const page = await open(375)
    const paper = await page.locator('.editor-paper').boundingBox()
    expect(paper!.width).toBeGreaterThanOrEqual(340)
    // The document list starts closed; nothing pushes the page wider than the phone.
    expect(await page.getByRole('complementary', { name: 'Documents' }).count()).toBe(0)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375)
    // The word count and recording disclosure are on screen, not pushed below it,
    // and the toolbar keeps its height (one scrolling row).
    await expectInView(page, '[data-testid="doc-stats"]', 812)
    expect((await page.getByRole('toolbar', { name: 'Formatting' }).boundingBox())!.height).toBeGreaterThanOrEqual(40)
    // The header's panel buttons are icon-only here but still named.
    await page.getByRole('button', { name: 'Ask AI' }).waitFor()
    await page.getByRole('button', { name: 'Sources' }).waitFor()
    expect(errors).toEqual([])
    await page.context().close()
  })

  it('fits an assignment header (long title, attempt chip) on a phone', async () => {
    const page = await open(375, '/write?assignment=a1')
    await page.getByText('Attempt 2').waitFor()
    const submit = (await page.getByRole('button', { name: 'Submit' }).boundingBox())!
    expect(submit.x + submit.width).toBeLessThanOrEqual(375)
    expect((await page.locator('.editor-paper').boundingBox())!.width).toBeGreaterThanOrEqual(340)
    await expectInView(page, '[data-testid="doc-stats"]', 812)
    expect(await page.getByText('recorded and visible to your instructor').count()).toBe(1)
    expect(errors).toEqual([])
    await page.context().close()
  })

  it('opens the document list over the editor and closes it with Escape', async () => {
    const page = await open(375)
    await page.getByRole('button', { name: 'Show documents' }).click()
    const list = page.getByRole('complementary', { name: 'Documents' })
    await list.waitFor()
    const box = await list.boundingBox()
    expect(box!.x).toBe(0)
    // Overlay, not a column: the editor keeps its width underneath.
    expect((await page.locator('.editor-paper').boundingBox())!.width).toBeGreaterThanOrEqual(340)
    await page.keyboard.press('Escape')
    await expect.poll(() => list.count()).toBe(0)
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('aria-label'))).toBe('Show documents')
    await page.context().close()
  })

  it('opens Ask AI as a full-screen panel with a way back', async () => {
    const page = await open(375)
    await page.getByRole('button', { name: 'Ask AI' }).click()
    const panel = page.getByRole('complementary', { name: 'Writing assistant sidebar' })
    const box = (await panel.boundingBox())!
    expect(box.x).toBe(0)
    expect(box.width).toBe(375)
    // The guest demo pills step aside instead of covering the chat box.
    expect(await page.getByText('Request a live demo').count()).toBe(0)
    await page.getByLabel('Message to the AI assistant').press('Escape')
    await expect.poll(() => panel.count()).toBe(0)
    await page.context().close()
  })

  it('keeps the side-by-side layout on a laptop', async () => {
    const page = await open(1280)
    const list = page.getByRole('complementary', { name: 'Documents' })
    await list.waitFor()
    const listBox = (await list.boundingBox())!
    const paperBox = (await page.locator('.editor-paper').boundingBox())!
    expect(listBox.width).toBe(256)
    await expectInView(page, '[data-testid="doc-stats"]', 812)
    expect(paperBox.x).toBeGreaterThanOrEqual(listBox.x + listBox.width)
    await page.getByRole('button', { name: 'Ask AI' }).click()
    const panel = (await page.getByRole('complementary', { name: 'Writing assistant sidebar' }).boundingBox())!
    expect(panel.width).toBe(320)
    // Escape inside the panel does not close it on a wide screen.
    await page.getByLabel('Message to the AI assistant').press('Escape')
    expect(await page.getByRole('complementary', { name: 'Writing assistant sidebar' }).count()).toBe(1)
    expect(errors).toEqual([])
    await page.context().close()
  })
})
