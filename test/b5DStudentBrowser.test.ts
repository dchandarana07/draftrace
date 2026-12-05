/**
 * Batch 5, track D, in real Chrome (DRAFTTRACE_BROWSER_TESTS=1):
 *  - item 31: the submit dialogs take focus, keep Tab inside, give it back,
 *    and announce the outcome
 *  - item 32: the save line's live region does not tick
 *  - item 24: the close notice before and after an assignment's lockAt
 *  - item 47: switching documents keeps each document's newest text
 * All HTTP data below is synthetic.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { build } from 'esbuild'
import { readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import postcss from 'postcss'
import tailwind from 'tailwindcss'
import { chromium, type Browser, type Page } from 'playwright-core'
import { NOTICE_VERSION } from '../src/lib/dataNotice'

const T = 90_000

describe.skipIf(process.env.DRAFTTRACE_BROWSER_TESTS !== '1')('b5 track D: student writing page', { timeout: 120_000 }, () => {
  let server: Server, browser: Browser, base: string
  const errors: string[] = []
  const empty = { type: 'doc', content: [{ type: 'paragraph' }] }
  const sealedDoc = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'My submitted essay about the readings.' }] }] }
  const log: Array<{ method: string; path: string; body: string }> = []
  let eventsFail = false
  let holdRepeatDocs = false
  let guestSessions = 0
  const docReads = new Map<string, number>()
  let submitReply: { status: number; body: unknown } = { status: 200, body: { ok: true } }

  const unlockAt = '2026-12-01T17:00:00.000Z'
  // Relative to when the list is served, so a slow run cannot cross them.
  const SOON = 'soon-lock', GRACE = 'grace-lock'
  const withLocks = (list: unknown[]) => JSON.parse(JSON.stringify(list)
    .split(`"${SOON}"`).join(JSON.stringify(new Date(Date.now() + 10 * 60_000).toISOString()))
    .split(`"${GRACE}"`).join(JSON.stringify(new Date(Date.now() - 2 * 60_000).toISOString())))
  const sess = (id: string, assignmentId: string | null, submittedAt: string | null = null) =>
    ({ id, userId: 'u', assignmentId, title: assignmentId ? 'Reflection essay' : 'Untitled document', startedAt: '2026-01-01T00:00:00Z', lastSeenAt: '2026-01-01T00:00:00Z', submittedAt, deadlineAt: null })
  const assignments = [
    { id: 'a1', title: 'Reflection essay', instructions: '', dueAt: null, unlockAt: null, lockAt: SOON, state: 'open', aiEnabled: true, mode: null, attempts: [{ sessionId: 's-a1', attempt: 1, startedAt: '2026-01-01T00:00:00Z', lastSeenAt: '2026-01-01T00:00:00Z', submittedAt: null }] },
    { id: 'a2', title: 'Later essay', instructions: '', dueAt: null, unlockAt, lockAt: null, state: 'locked_until', aiEnabled: true, mode: null, attempts: [] },
    { id: 'a4', title: 'Closing essay', instructions: '', dueAt: null, unlockAt: null, lockAt: GRACE, state: 'closed', aiEnabled: true, mode: null, attempts: [{ sessionId: 's-a4', attempt: 1, startedAt: '2026-01-01T00:00:00Z', lastSeenAt: '2026-01-01T00:00:00Z', submittedAt: null }] },
    { id: 'a3', title: 'Reflection essay', instructions: '', dueAt: null, unlockAt: null, lockAt: null, state: 'open', aiEnabled: true, mode: null, attempts: [{ sessionId: 's-a3', attempt: 1, startedAt: '2026-01-01T00:00:00Z', lastSeenAt: '2026-01-01T00:00:00Z', submittedAt: '2026-01-02T00:00:00Z' }] },
  ]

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
    server = createServer((req, res) => {
      const path = req.url?.split('?')[0] ?? '/'
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        if (path.startsWith('/api/')) log.push({ method: req.method ?? 'GET', path, body })
        const json = (value: unknown, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)) }
        if (path === '/app.js') { res.setHeader('Content-Type', 'application/javascript'); res.end(bundle.outputFiles[0].text); return }
        if (path === '/app.css') { res.setHeader('Content-Type', 'text/css'); res.end(css); return }
        const student = (req.headers.referer ?? '').includes('assignment=')
        if (path === '/api/auth/me') {
          json({ user: student ? { id: 'stu-1', name: 'Student', handle: 'canvas-stu-1', role: 'student' } : { id: 'guest-1', name: 'Guest', handle: 'guest-abc', role: 'student' } })
          return
        }
        if (path === '/api/notice') { json({ version: NOTICE_VERSION, acknowledgedVersion: NOTICE_VERSION, acknowledgedAt: '2026-01-01T00:00:00Z' }); return }
        if (path === '/api/assignments/mine') { json({ assignments: student ? withLocks(assignments) : [] }); return }
        if (path === '/api/sessions/assignment/a1') { json({ session: sess('s-a1', 'a1'), created: false, attempt: 1 }); return }
        if (path === '/api/sessions/assignment/a2') {
          json({ error: `this assignment opens ${new Date(unlockAt).toLocaleString('en-US', { timeZone: 'UTC' })}.`, code: 'assignment_locked', unlockAt }, 403)
          return
        }
        if (path === '/api/sessions/assignment/a4') { json({ session: sess('s-a4', 'a4'), created: false, attempt: 1 }); return }
        if (path === '/api/sessions/assignment/a3') { json({ session: sess('s-a3b', 'a3'), created: true, attempt: 2 }); return }
        if (path === '/api/sessions' && req.method === 'POST') { json({ session: sess(`s-guest-${++guestSessions}`, null) }); return }
        if (holdRepeatDocs && /^\/api\/sessions\/[^/]+\/doc$/.test(path)) {
          const n = (docReads.get(path) ?? 0) + 1
          docReads.set(path, n)
          // The mock has no replay: a second read would hand back an empty
          // document and the page would load that over the local text. Hold
          // it, so the editor shows what it was opened with (IndexedDB).
          if (n > 1) return
        }
        if (/^\/api\/sessions\/[^/]+\/doc$/.test(path)) { json({ content: path.includes('s-a3/') ? sealedDoc : empty, plainText: '' }); return }
        if (/^\/api\/sessions\/[^/]+\/sources$/.test(path)) { json({ sources: [] }); return }
        if (/^\/api\/sessions\/[^/]+\/snapshots$/.test(path)) { json({ ok: true }); return }
        if (/^\/api\/sessions\/[^/]+\/events$/.test(path)) {
          if (eventsFail) { json({ error: 'unavailable' }, 503); return }
          const n = (JSON.parse(body || '{}').events ?? []).length
          json({ ok: true, ingested: n, ids: [] }); return
        }
        if (/^\/api\/sessions\/[^/]+\/submit$/.test(path)) { json(submitReply.body, submitReply.status); return }
        const one = /^\/api\/sessions\/([^/]+)$/.exec(path)
        if (one) {
          const id = one[1]
          if (req.method === 'PATCH') { json({ session: sess(id, null) }); return }
          json({ session: id === 's-a3' ? sess('s-a3', 'a3', '2026-01-02T00:00:00Z') : id === 's-a4' ? sess('s-a4', 'a4') : sess(id, id.startsWith('s-guest') ? null : 'a1') })
          return
        }
        if (/^\/api\/chat\//.test(path)) { json({ messages: [] }); return }
        if (path.startsWith('/api/')) { json({ error: 'not in this test' }, 404); return }
        res.setHeader('Content-Type', 'text/html')
        res.end('<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/app.css"></head><body><div id="root"></div><script src="/app.js"></script></body></html>')
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    browser = await chromium.launch({ channel: 'chrome', headless: true })
  }, T)
  afterAll(async () => {
    // Chrome sometimes does not answer a close while a page is still unloading; the tests are
    // done by now, so the teardown does not wait for it for long.
    await Promise.race([browser?.close(), new Promise((resolve) => setTimeout(resolve, 10_000))])
    if (server) { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())) }
  }, T)

  async function open(width: number, path: string, waitFor = '.ProseMirror'): Promise<Page> {
    const context = await browser.newContext({ viewport: { width, height: 812 } })
    const page = await context.newPage()
    page.on('pageerror', (e) => errors.push(e.message))
    await page.goto(`${base}${path}`)
    await page.locator(waitFor).first().waitFor()
    return page
  }
  async function typeInEditor(page: Page, text: string) {
    await expect.poll(() => page.locator('.ProseMirror').getAttribute('contenteditable'), { timeout: 15_000 }).toBe('true')
    await page.locator('.ProseMirror').click()
    await page.keyboard.type(text)
  }

  const activeInDialog = (page: Page) => page.evaluate(() => !!document.activeElement?.closest('[role="dialog"],[role="alertdialog"]'))

  it('item 31: the submit flow keeps keyboard focus in the dialog and announces the result', async () => {
    const page = await open(1280, '/write?assignment=a1')
    await typeInEditor(page, 'This is a long enough answer to be submitted for the reflection essay.')
    const submit = page.getByRole('button', { name: 'Submit', exact: true })
    await submit.focus()
    await page.keyboard.press('Enter')
    const dialog = page.getByRole('dialog', { name: 'Before you submit' })
    await dialog.waitFor()
    expect(await page.evaluate(() => (document.activeElement as HTMLInputElement | null)?.type)).toBe('checkbox')
    for (let i = 0; i < 25; i++) {
      await page.keyboard.press(i % 5 === 4 ? 'Shift+Tab' : 'Tab')
      expect(await activeInDialog(page)).toBe(true)
    }
    // Escape closes it and focus goes back to Submit.
    await page.keyboard.press('Escape')
    await expect.poll(() => dialog.count()).toBe(0)
    await expect.poll(() => page.evaluate(() => document.activeElement?.textContent?.trim())).toBe('Submit')
    // Again, answering with the keyboard only.
    await page.keyboard.press('Enter')
    await dialog.waitFor()
    await dialog.getByRole('checkbox', { name: 'I wrote this entirely myself' }).focus()
    await page.keyboard.press('Space')
    await dialog.getByRole('button', { name: 'Submit with my answers' }).focus()
    await page.keyboard.press('Enter')
    const result = page.getByRole('dialog', { name: 'Submitted' })
    await result.waitFor()
    await expect.poll(() => page.evaluate(() => document.activeElement?.textContent?.trim()), { timeout: 10_000 }).toBe('Done')
    expect(await result.getByRole('status').filter({ hasText: 'Your work has been submitted' }).count()).toBe(1)
    await page.keyboard.press('Enter')
    await expect.poll(() => result.count()).toBe(0)
    await expect.poll(() => page.evaluate(() => document.activeElement?.textContent?.trim())).toBe('Submit')
    await page.context().close()
  }, T)

  it('item 31: a failed submit is an alertdialog with an alert, and focus lands on Close', async () => {
    submitReply = { status: 500, body: { error: 'server down' } }
    try {
      const page = await open(1280, '/write?assignment=a1')
      await typeInEditor(page, 'This is a long enough answer to be submitted for the reflection essay.')
      await page.getByRole('button', { name: 'Submit', exact: true }).click()
      await page.getByRole('button', { name: 'Submit without answering' }).click()
      const failed = page.getByRole('alertdialog', { name: 'Submission failed' })
      await failed.waitFor({ timeout: 40_000 })
      expect(await failed.getByRole('alert').count()).toBe(1)
      await expect.poll(() => page.evaluate(() => document.activeElement?.textContent?.trim()), { timeout: 10_000 }).toBe('Close')
      await page.context().close()
    } finally { submitReply = { status: 200, body: { ok: true } } }
  }, T)

  it('item 32: the spoken save status does not change while idle; the visible line still ticks', async () => {
    const page = await open(1280, '/write')
    await typeInEditor(page, 'Some words.')
    const spoken = page.getByTestId('save-spoken')
    await expect.poll(() => spoken.innerText(), { timeout: 15_000 }).toBe('Saved')
    expect(await spoken.getAttribute('role')).toBe('status')
    expect(await page.locator('[data-save-tone]').getAttribute('aria-hidden')).toBe('true')
    const shownBefore = await page.locator('[data-save-tone]').innerText()
    const changes = await page.evaluate(() => new Promise<number>((resolve) => {
      let n = 0
      const target = document.querySelector('[data-testid="save-spoken"]')!
      const mo = new MutationObserver(() => { n++ })
      mo.observe(target, { childList: true, characterData: true, subtree: true })
      setTimeout(() => { mo.disconnect(); resolve(n) }, 21_000)
    }))
    expect(changes).toBe(0)
    expect(await page.locator('[data-save-tone]').innerText()).not.toBe(shownBefore)
    await page.context().close()
  }, T)

  it('item 24: the close is announced before it happens, at phone width', async () => {
    const page = await open(375, '/write?assignment=a1')
    const notice = page.getByTestId('close-notice')
    await notice.waitFor()
    expect(await notice.innerText()).toMatch(/^This assignment closes (at|on) .+\. Submit before then\.$/)
    expect(await notice.evaluate((el) => el.parentElement?.getAttribute('role'))).toBe('status')
    const box = (await notice.boundingBox())!
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(375)
    await page.context().close()
  }, T)

  it('item 24: after the close, inside the grace, it says Submit still works and Submit is offered', async () => {
    const page = await open(1280, '/write?assignment=a4')
    const notice = page.getByTestId('close-notice')
    await notice.waitFor()
    expect(await notice.innerText()).toMatch(/^This assignment closed (at|on) .+\. You can still submit what you have until .+\.$/)
    await typeInEditor(page, 'This is a long enough answer to be submitted for the closing essay.')
    await expect.poll(() => page.getByRole('button', { name: 'Submit', exact: true }).getAttribute('aria-disabled')).toBeNull()
    await page.context().close()
  }, T)

  it('item 47: switching between documents opens each one with its newest saved text', async () => {
    holdRepeatDocs = true
    try {
      const page = await open(1280, '/write')
      const editorText = () => page.locator('.ProseMirror').innerText()
      const saved = () => expect.poll(() => page.getByTestId('save-spoken').innerText(), { timeout: 15_000 }).toBe('Saved')
      await typeInEditor(page, 'First document text.')
      await saved()
      await page.getByRole('button', { name: 'New document' }).click()
      await expect.poll(editorText, { timeout: 15_000 }).not.toContain('First document text.')
      await typeInEditor(page, 'Second document text.')
      await saved()
      const list = page.getByRole('complementary', { name: 'Documents' })
      await list.getByRole('button', { name: 'Second document text.', exact: true }).waitFor()
      await list.getByRole('button', { name: 'First document text.', exact: true }).click()
      await expect.poll(editorText, { timeout: 15_000 }).toBe('First document text.')
      await list.getByRole('button', { name: 'Second document text.', exact: true }).click()
      await expect.poll(editorText, { timeout: 15_000 }).toBe('Second document text.')
      await list.getByRole('button', { name: 'First document text.', exact: true }).click()
      await expect.poll(editorText, { timeout: 15_000 }).toBe('First document text.')
      // The list follows the recency order IndexedDB keeps.
      const titles = await list.locator('button[aria-current], button:not([title])').allInnerTexts()
      expect(titles.filter((t) => /document text/.test(t))).toEqual(['Second document text.', 'First document text.'])
      expect(errors).toEqual([])
      await page.context().close()
    } finally { holdRepeatDocs = false }
  }, T)
})
