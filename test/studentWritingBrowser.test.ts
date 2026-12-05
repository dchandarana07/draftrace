/**
 * The student writing page in real Chrome: the personal-document title
 * field, the save line offline and with the server failing, Submit's reason
 * on a phone, the launch gate toast, pasted markdown, reopening a submitted
 * assignment from its launch link, and a refused submit. All HTTP data below
 * is synthetic.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { build } from 'esbuild'
import { readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import postcss from 'postcss'
import tailwind from 'tailwindcss'
import { chromium, type Browser, type Page } from 'playwright-core'
import { NOTICE_VERSION } from '../src/lib/dataNotice'
import { when } from '../src/lib/dateFormat'

const T = 60_000

describe.skipIf(process.env.DRAFTTRACE_BROWSER_TESTS !== '1')('student writing page', { timeout: 120_000 }, () => {
  let server: Server, browser: Browser, base: string
  const errors: string[] = []
  const empty = { type: 'doc', content: [{ type: 'paragraph' }] }
  const sealedDoc = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'My submitted essay about the readings.' }] }] }
  const log: Array<{ method: string; path: string; body: string }> = []
  let eventsFail = false
  // While set, event uploads get no answer until released (a slow server).
  let eventsHold = false
  const heldEvents: Array<() => void> = []
  let submitReply: { status: number; body: unknown } = { status: 200, body: { ok: true } }
  /** Per-test knobs; a test that sets one puts it back. */
  const knobs: {
    askAiAvailable?: boolean
    noticeNeeded: boolean
    reply: null | ((path: string) => { status: number; body: unknown; headers?: Record<string, string> } | null)
  } = { noticeNeeded: false, reply: null }

  const unlockAt = '2026-12-01T17:00:00.000Z'
  const sess = (id: string, assignmentId: string | null, submittedAt: string | null = null) =>
    ({ id, userId: 'u', assignmentId, title: assignmentId ? 'Reflection essay' : 'Untitled document', startedAt: '2026-01-01T00:00:00Z', lastSeenAt: '2026-01-01T00:00:00Z', submittedAt, deadlineAt: null })
  const assignments = [
    { id: 'a1', title: 'Reflection essay', instructions: '', dueAt: null, unlockAt: null, lockAt: null, state: 'open', aiEnabled: true, mode: null, attempts: [{ sessionId: 's-a1', attempt: 1, startedAt: '2026-01-01T00:00:00Z', lastSeenAt: '2026-01-01T00:00:00Z', submittedAt: null }] },
    { id: 'a2', title: 'Later essay', instructions: '', dueAt: null, unlockAt, lockAt: null, state: 'locked_until', aiEnabled: true, mode: null, attempts: [] },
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
          json({
            user: student ? { id: 'stu-1', name: 'Student', handle: 'canvas-stu-1', role: 'student' } : { id: 'guest-1', name: 'Guest', handle: 'guest-abc', role: 'student' },
            ...(knobs.askAiAvailable !== undefined ? { askAiAvailable: knobs.askAiAvailable } : {}),
          })
          return
        }
        if (path === '/api/notice') { json({ version: NOTICE_VERSION, acknowledgedVersion: knobs.noticeNeeded ? null : NOTICE_VERSION, acknowledgedAt: knobs.noticeNeeded ? null : '2026-01-01T00:00:00Z' }); return }
        if (path === '/api/notice/ack') { json({ ok: true, version: NOTICE_VERSION }); return }
        if (knobs.reply) {
          const r = knobs.reply(path)
          if (r) { res.writeHead(r.status, { 'Content-Type': 'application/json', ...r.headers }); res.end(JSON.stringify(r.body)); return }
        }
        if (path === '/api/assignments/mine') { json({ assignments: student ? assignments : [] }); return }
        if (path === '/api/sessions/assignment/a1') { json({ session: sess('s-a1', 'a1'), created: false, attempt: 1 }); return }
        if (path === '/api/sessions/assignment/a2') {
          json({ error: `this assignment opens ${new Date(unlockAt).toLocaleString('en-US', { timeZone: 'UTC' })}.`, code: 'assignment_locked', unlockAt }, 403)
          return
        }
        if (path === '/api/sessions/assignment/a3') { json({ session: sess('s-a3b', 'a3'), created: true, attempt: 2 }); return }
        if (path === '/api/sessions' && req.method === 'POST') { json({ session: sess('s-guest', null) }); return }
        if (/^\/api\/sessions\/[^/]+\/doc$/.test(path)) { json({ content: path.includes('s-a3/') ? sealedDoc : empty, plainText: '' }); return }
        if (/^\/api\/sessions\/[^/]+\/sources$/.test(path)) { json({ sources: [] }); return }
        if (/^\/api\/sessions\/[^/]+\/snapshots$/.test(path)) { json({ ok: true }); return }
        if (/^\/api\/sessions\/[^/]+\/events$/.test(path)) {
          if (eventsFail) { json({ error: 'unavailable' }, 503); return }
          const n = (JSON.parse(body || '{}').events ?? []).length
          if (eventsHold) { heldEvents.push(() => json({ ok: true, ingested: n, ids: [] })); return }
          json({ ok: true, ingested: n, ids: [] }); return
        }
        if (/^\/api\/sessions\/[^/]+\/submit$/.test(path)) { json(submitReply.body, submitReply.status); return }
        const one = /^\/api\/sessions\/([^/]+)$/.exec(path)
        if (one) {
          const id = one[1]
          if (req.method === 'PATCH') { json({ session: sess(id, null) }); return }
          json({ session: id === 's-a3' ? sess('s-a3', 'a3', '2026-01-02T00:00:00Z') : sess(id, id === 's-guest' ? null : 'a1') })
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
  const saveLine = (page: Page) => page.locator('[data-save-tone]').innerText()
  async function typeInEditor(page: Page, text: string) {
    await expect.poll(() => page.locator('.ProseMirror').getAttribute('contenteditable'), { timeout: 15_000 }).toBe('true')
    await page.locator('.ProseMirror').click()
    await page.keyboard.type(text)
  }

  it('the personal-document title keeps every keystroke, spaces included, and can be cleared', async () => {
    const page = await open(1280, '/write')
    const title = page.getByLabel('Document title')
    await title.click()
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.type('My essay draft')
    expect(await title.inputValue()).toBe('My essay draft')
    await page.keyboard.type(' a b')
    expect(await title.inputValue()).toBe('My essay draft a b')
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.press('Backspace')
    expect(await title.inputValue()).toBe('')
    await page.keyboard.type('Hello')
    await page.keyboard.press('Enter')
    expect(await title.inputValue()).toBe('Hello')
    // The document list follows, and the server gets the settled title, not every keystroke.
    await page.getByRole('button', { name: 'Hello', exact: true }).waitFor()
    await expect.poll(() => log.filter((r) => r.method === 'PATCH').map((r) => JSON.parse(r.body).title).at(-1)).toBe('Hello')
    expect(log.filter((r) => r.method === 'PATCH').length).toBeLessThanOrEqual(3)
    await page.context().close()
  }, T)

  it('a title typed just before a reload is kept, here and on the server', async () => {
    const page = await open(1280, '/write')
    const title = page.getByLabel('Document title')
    await title.click()
    await page.keyboard.press('ControlOrMeta+a')
    log.length = 0
    // Typed at a quick but human pace, then reloaded at once: well inside
    // the server send's typing pause.
    await page.keyboard.type('Quick title', { delay: 60 })
    await page.reload()
    await page.locator('.ProseMirror').first().waitFor()
    await expect.poll(() => page.getByLabel('Document title').inputValue()).toBe('Quick title')
    await expect.poll(() => log.filter((r) => r.method === 'PATCH').map((r) => JSON.parse(r.body).title).at(-1)).toBe('Quick title')
    await page.context().close()
  }, T)

  it('the "write at least 50 characters" message goes once the student has written enough', async () => {
    const page = await open(1280, '/write?assignment=a1')
    await typeInEditor(page, 'Short.')
    await page.getByRole('button', { name: 'Submit', exact: true }).click({ force: true })
    await expect.poll(() => page.getByTestId('gate-toast').innerText()).toMatch(/at least 50 characters to submit \(6 so far\)/)
    await page.locator('.ProseMirror').click()
    await page.keyboard.type(' And now a good deal more text, well past the fifty characters that Submit needs.')
    await expect.poll(() => page.getByTestId('gate-toast').count()).toBe(0)
    await page.context().close()
  }, T)

  it('the save line says offline while offline, and Saved again only once the server has the writing', async () => {
    const page = await open(1280, '/write?assignment=a1')
    await typeInEditor(page, 'A first sentence typed while connected.')
    await expect.poll(() => saveLine(page), { timeout: 10_000 }).toMatch(/^Saved/)
    await page.context().setOffline(true)
    await page.keyboard.type(' More words typed offline.')
    await expect.poll(() => saveLine(page), { timeout: 10_000 }).toMatch(/^Offline · saved in this browser/)
    await page.waitForTimeout(3000)
    expect(await saveLine(page)).not.toMatch(/^Saved/)
    await page.context().setOffline(false)
    await expect.poll(() => saveLine(page), { timeout: 15_000 }).toMatch(/^Saved/)
    expect(errors).toEqual([])
    await page.context().close()
  }, T)

  it('with the server refusing uploads, the line stops saying Saved', async () => {
    const page = await open(1280, '/write?assignment=a1')
    eventsFail = true
    try {
      await typeInEditor(page, 'Typed while the server is down.')
      await expect.poll(() => saveLine(page), { timeout: 15_000 }).toBe('Saved in this browser · sending…')
      expect(await page.locator('[data-save-tone]').getAttribute('data-save-tone')).toBe('busy')
    } finally { eventsFail = false }
    await expect.poll(() => saveLine(page), { timeout: 15_000 }).toMatch(/^Saved/)
    await page.context().close()
  }, T)

  it('says Saved only once the server has answered for the last change', async () => {
    const page = await open(1280, '/write?assignment=a1')
    const tone = () => page.locator('[data-save-tone]').getAttribute('data-save-tone')
    await typeInEditor(page, 'Settled first.')
    await expect.poll(tone, { timeout: 15_000 }).toBe('ok')
    eventsHold = true
    try {
      // One keystroke after a quiet spell, then a short burst: the server
      // has not answered for either, so the line must not say Saved, even
      // after this browser has its own copy (600 ms). Sampled for less than
      // the 5 s after which a stuck upload reads "sending".
      await page.waitForTimeout(1500)
      await page.keyboard.type('x')
      await page.waitForTimeout(300)
      await page.keyboard.type(' trailing words')
      const tones: string[] = []
      const labels = new Set<string>()
      for (const t0 = Date.now(); Date.now() - t0 < 3500;) {
        tones.push(String(await tone()))
        if (Date.now() - t0 < 2500) labels.add(await saveLine(page))
        await page.waitForTimeout(40)
      }
      expect(heldEvents.length).toBeGreaterThan(0)
      expect(tones.filter((t) => t === 'ok')).toEqual([])
      expect([...labels]).toEqual(['Saving…'])
    } finally {
      eventsHold = false
      for (const reply of heldEvents.splice(0)) reply()
    }
    await expect.poll(tone, { timeout: 15_000 }).toBe('ok')
    expect(await saveLine(page)).toMatch(/^Saved/)
    await page.context().close()
  }, T)

  it('a keystroke made between two backlog readings is never shown as Saved', async () => {
    // The once-a-second backlog poll slowed to 30 s: only the reading taken
    // after each edit can notice the new keystroke before this browser's own
    // save (600 ms) ends the "Saving…".
    const context = await browser.newContext({ viewport: { width: 1280, height: 812 } })
    await context.addInitScript(() => {
      const every = window.setInterval
      window.setInterval = ((fn: TimerHandler, ms?: number, ...rest: unknown[]) => every(fn, ms === 1000 ? 30_000 : ms, ...rest)) as typeof window.setInterval
    })
    const page = await context.newPage()
    page.on('pageerror', (e) => errors.push(e.message))
    await page.goto(`${base}/write?assignment=a1`)
    const tone = () => page.locator('[data-save-tone]').getAttribute('data-save-tone')
    await expect.poll(() => page.locator('.ProseMirror').getAttribute('contenteditable'), { timeout: 15_000 }).toBe('true')
    await page.locator('.ProseMirror').click()
    await expect.poll(tone, { timeout: 15_000 }).toBe('ok')
    eventsHold = true
    try {
      await page.keyboard.type('x')
      const tones: string[] = []
      for (const t0 = Date.now(); Date.now() - t0 < 2500;) {
        tones.push(String(await tone()))
        await page.waitForTimeout(40)
      }
      expect(tones.filter((t) => t === 'ok')).toEqual([])
    } finally {
      eventsHold = false
      for (const reply of heldEvents.splice(0)) reply()
    }
    // Once answered, the next reading (here: after a caret move) says Saved.
    // The caret has to really move each time to cause a reading: one step left from the end of
    // a one-letter document moves once and then no more, so the steps alternate.
    let step = 0
    await expect.poll(async () => { await page.keyboard.press(step++ % 2 ? 'ArrowRight' : 'ArrowLeft'); return tone() }, { timeout: 15_000 }).toBe('ok')
    await context.close()
  }, T)

  it('on a server with no AI provider: the notice leaves Ask AI out, and the editor has no Ask AI button', async () => {
    knobs.askAiAvailable = false
    knobs.noticeNeeded = true
    try {
      const page = await open(1280, '/write?assignment=a1', '[role="dialog"]')
      await page.getByRole('button', { name: 'Next' }).click()
      const notice = page.getByTestId('data-notice')
      await notice.waitFor()
      expect(await notice.innerText()).not.toMatch(/If you use Ask AI|OpenRouter|outside AI model/)
      await page.getByRole('checkbox').check()
      await page.getByRole('button', { name: 'Start writing' }).click()
      await expect.poll(() => page.locator('.ProseMirror').getAttribute('contenteditable'), { timeout: 15_000 }).toBe('true')
      expect(await page.getByRole('button', { name: 'Ask AI' }).count()).toBe(0)
      expect(await page.getByRole('tab', { name: /Ask AI/ }).count()).toBe(0)
      await page.context().close()
      // With a provider, the same notice still says where Ask AI questions go.
      knobs.askAiAvailable = true
      const again = await open(1280, '/write?assignment=a1', '[role="dialog"]')
      await again.getByRole('button', { name: 'Next' }).click()
      await again.getByTestId('data-notice').waitFor()
      expect(await again.getByTestId('data-notice').innerText()).toMatch(/If you use Ask AI/)
      await again.context().close()
      // A launch of a Clarify-only assignment: the notice says the draft is not sent.
      ;(assignments[0] as Record<string, unknown>).aiLevel = 'clarify'
      const clarify = await open(1280, '/write?assignment=a1', '[role="dialog"]')
      await clarify.getByRole('button', { name: 'Next' }).click()
      await expect.poll(() => clarify.getByTestId('data-notice').innerText()).toMatch(/your draft is not sent/i)
      await clarify.context().close()
      // A launch of an assignment with Ask AI off: no Ask AI section.
      ;(assignments[0] as Record<string, unknown>).aiEnabled = false
      const off = await open(1280, '/write?assignment=a1', '[role="dialog"]')
      await off.getByRole('button', { name: 'Next' }).click()
      await expect.poll(() => off.getByTestId('data-notice').innerText()).not.toMatch(/If you use Ask AI/)
      await off.context().close()
    } finally {
      knobs.askAiAvailable = undefined; knobs.noticeNeeded = false
      ;(assignments[0] as Record<string, unknown>).aiEnabled = true
      delete (assignments[0] as Record<string, unknown>).aiLevel
    }
  }, T)

  it('a reload refused by the server\'s rate limit says so in its words and opens by itself once the limit passes', async () => {
    const page = await open(1280, '/write?assignment=a1')
    await typeInEditor(page, 'Some words.')
    let refused = 0
    knobs.reply = (path) => {
      if (path !== '/api/sessions/s-a1/doc' || refused >= 1) return null
      refused++
      return { status: 429, body: { error: 'Please wait a moment before reloading again.', code: 'rate_limited' }, headers: { 'Retry-After': '2', 'RateLimit-Reset': '2' } }
    }
    try {
      await page.reload()
      const banner = page.getByText(/The server is limiting requests from this page/)
      await banner.waitFor({ timeout: 15_000 })
      const said = await banner.innerText()
      expect(said).toMatch(/Please wait a moment before reloading again\./)
      expect(said).toMatch(/by itself in about 2 seconds/)
      expect(said).not.toMatch(/internet|connection/i)
      // No click: it opens again once the limit has passed.
      await expect.poll(() => page.locator('.ProseMirror').getAttribute('contenteditable'), { timeout: 15_000 }).toBe('true')
      expect(refused).toBe(1)
      expect(await page.getByText(/The server is limiting requests/).count()).toBe(0)
    } finally { knobs.reply = null }
    await page.context().close()
  }, T)

  it('a Canvas launch refused by the rate limit waits on the home list, says why, and opens the assignment by itself', async () => {
    let refused = 0
    knobs.reply = (path) => {
      if (path !== '/api/sessions/assignment/a1' || refused >= 1) return null
      refused++
      return { status: 429, body: { error: 'Too many requests right now. Wait a moment, then try again.', code: 'rate_limited' }, headers: { 'Retry-After': '2' } }
    }
    try {
      const page = await open(1280, '/write?assignment=a1', '[data-testid="gate-toast"]')
      const toast = await page.getByTestId('gate-toast').innerText()
      expect(toast).toMatch(/The server is limiting requests from this page/)
      expect(toast).toMatch(/The assignment opens here by itself in about 2 seconds/)
      await expect.poll(() => page.locator('.ProseMirror').getAttribute('contenteditable'), { timeout: 15_000 }).toBe('true')
      expect(refused).toBe(1)
      await page.context().close()
    } finally { knobs.reply = null }
  }, T)

  it('on a phone, pressing an unavailable Submit says why in a readable, announced toast', async () => {
    const page = await open(375, '/write?assignment=a1')
    await expect.poll(() => page.locator('.ProseMirror').getAttribute('contenteditable'), { timeout: 15_000 }).toBe('true')
    const submit = page.getByRole('button', { name: 'Submit', exact: true })
    expect(await submit.getAttribute('aria-disabled')).toBe('true')
    // aria-disabled, not disabled: a tap still arrives (Playwright's own
    // actionability check treats aria-disabled as not clickable).
    await submit.click({ force: true })
    const toast = page.getByTestId('gate-toast')
    await toast.waitFor()
    expect(await toast.innerText()).toMatch(/Write at least 50 characters to submit \(0 so far\)/)
    expect(await toast.evaluate((el) => el.parentElement?.getAttribute('role'))).toBe('status')
    const box = (await toast.boundingBox())!
    expect(box.width).toBeGreaterThan(200)
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(375)
    // The disclosure dialog did not open.
    expect(await page.getByRole('dialog').count()).toBe(0)
    await page.getByRole('button', { name: 'Dismiss message' }).click()
    expect(await toast.count()).toBe(0)
    await page.context().close()
  }, T)

  it('a launch before the assignment opens explains when, in the student’s time zone', async () => {
    const page = await open(375, '/write?assignment=a2', '[data-testid="gate-toast"]')
    // The product's one date form (src/lib/dateFormat.ts); this machine's zone is the browser's.
    const expected = when(unlockAt)
    expect(await page.getByTestId('gate-toast').innerText()).toContain(`This assignment opens ${expected}.`)
    await page.context().close()
  }, T)

  it('pasted markdown stays as it was pasted (no paste rule rewrites the document)', async () => {
    const page = await open(1280, '/write?assignment=a1')
    await typeInEditor(page, 'Intro. ')
    await page.locator('.ProseMirror').evaluate((el) => {
      const data = new DataTransfer()
      data.setData('text/plain', 'Pasted **key point** here.')
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
    })
    await expect.poll(() => page.locator('.ProseMirror').innerText()).toContain('Pasted **key point** here.')
    expect(await page.locator('.ProseMirror strong').count()).toBe(0)
    await page.context().close()
  }, T)

  it('a real copy and paste of the student\'s own sentence in Chrome asks for no source', async () => {
    const page = await open(1280, '/write?assignment=a1')
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base })
    const own = 'Cities should replace parking minimums with transit investment.'
    await typeInEditor(page, own)
    // At a person's pace: ProseMirror reads each new selection on selectionchange.
    const key = async (k: string) => { await page.keyboard.press(k); await page.waitForTimeout(150) }
    await key('Shift+Home')
    await key('ControlOrMeta+c')
    await key('ArrowRight') // collapse to the end (End scrolls on macOS)
    await key('Enter')
    await key('ControlOrMeta+v')
    await expect.poll(() => page.locator('.ProseMirror').innerText()).toMatch(/investment\.\s+Cities should replace/)
    await page.waitForTimeout(500)
    expect(await page.getByText(/You pasted \d+ characters/).count()).toBe(0)
    await page.context().close()
  }, T)

  it('an attempt staff deleted: reopening the launch says so on the new attempt, and the old one says why it is gone', async () => {
    const page = await open(1280, '/write?assignment=a1')
    await typeInEditor(page, 'Words in the attempt that will be deleted.')
    await expect.poll(() => saveLine(page), { timeout: 15_000 }).toMatch(/^Saved/)
    const posted = () => log.filter((r) => r.method === 'POST' && r.path === '/api/sessions/s-a1/events').length
    knobs.reply = (path) => {
      if (path === '/api/sessions/assignment/a1') return { status: 200, body: { session: sess('s-a1-new', 'a1'), created: true, attempt: 1 } }
      if (path === '/api/sessions/s-a1' || path === '/api/sessions/s-a1/doc') {
        return { status: 410, body: { error: 'This attempt was deleted by your instructor or the site administrator, with everything recorded in it.', code: 'deleted' } }
      }
      return null
    }
    try {
      await page.reload()
      const notice = page.getByTestId('deleted-earlier')
      await notice.waitFor({ timeout: 15_000 })
      expect(await notice.innerText()).toMatch(/earlier attempt on this assignment was deleted by your instructor or the site administrator/)
      await expect.poll(() => page.locator('.ProseMirror').getAttribute('contenteditable'), { timeout: 15_000 }).toBe('true')
      expect(await page.locator('.ProseMirror').innerText()).not.toContain('will be deleted')
      const before = posted()
      // The old attempt, still listed in this browser: final, no retry, no copy offered back.
      await page.getByRole('button', { name: 'Reflection essay' }).last().click()
      await page.getByText(/This attempt was deleted by your instructor or the site administrator/).waitFor({ timeout: 15_000 })
      expect(await page.getByRole('button', { name: 'Retry' }).count()).toBe(0)
      expect(await page.getByText(/check your internet/i).count()).toBe(0)
      await page.waitForTimeout(2500)
      expect(posted()).toBe(before)
      // Opened again later, the new attempt is resumed, not created: nothing more is said.
      const resumed = knobs.reply
      knobs.reply = (path) => path === '/api/sessions/assignment/a1'
        ? { status: 200, body: { session: sess('s-a1-new', 'a1'), created: false, attempt: 1 } }
        : resumed!(path)
      await page.reload()
      await expect.poll(() => page.locator('.ProseMirror').getAttribute('contenteditable'), { timeout: 15_000 }).toBe('true')
      await page.waitForTimeout(1000)
      expect(await page.getByTestId('deleted-earlier').count()).toBe(0)
    } finally { knobs.reply = null }
    await page.context().close()
  }, T)

  it('pasting a copy of the student\'s own sentence asks for no source; an outside paste still does', async () => {
    const page = await open(1280, '/write?assignment=a1')
    const own = 'Parking minimums raise housing costs and push buildings apart.'
    await typeInEditor(page, own + ' ')
    // `inEditor`: what ProseMirror itself puts on the clipboard (data-pm-slice).
    const paste = (text: string, inEditor = false) => page.locator('.ProseMirror').evaluate((el, [t, pm]) => {
      const data = new DataTransfer()
      data.setData('text/plain', t as string)
      if (pm) data.setData('text/html', `<p data-pm-slice="1 1 []">${t}</p>`)
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
    }, [text, inEditor] as const)
    await paste(own, true)
    await expect.poll(() => page.locator('.ProseMirror').innerText()).toContain(own + ' ' + own)
    await page.waitForTimeout(500)
    expect(await page.getByText(/You pasted \d+ characters/).count()).toBe(0)
    await page.getByRole('button', { name: 'Sources' }).first().click()
    expect(await page.getByText(/Pastes without a source/i).count()).toBe(0)
    await paste(' According to one institute, a structured parking space can cost a great deal to build.')
    await page.getByText(/You pasted \d+ characters/).waitFor()
    // The same outside text pasted again from outside (no editor mark) is still asked about.
    await page.getByRole('button', { name: 'Skip' }).click()
    await expect.poll(() => page.getByText(/You pasted \d+ characters/).count()).toBe(0)
    await paste(' According to one institute, a structured parking space can cost a great deal to build.')
    await page.getByText(/You pasted \d+ characters/).waitFor()
    await page.context().close()
  }, T)

  it('reopening the launch link after submitting shows the submission and starts no new attempt', async () => {
    const before = log.length
    const page = await open(1280, '/write?assignment=a3')
    await page.getByText('My submitted essay about the readings.').waitFor()
    await page.getByText(/this record is sealed/).waitFor()
    expect(log.slice(before).some((r) => r.path === '/api/sessions/assignment/a3')).toBe(false)
    expect(await page.locator('.ProseMirror').getAttribute('contenteditable')).toBe('false')
    await page.context().close()
  }, T)

  it('a submit refused because the assignment closed says so, and leaves a way to keep the text', async () => {
    submitReply = { status: 403, body: { error: 'this assignment closed and no longer accepts submissions.', code: 'assignment_closed' } }
    try {
      const page = await open(1280, '/write?assignment=a1')
      await typeInEditor(page, 'This is a long enough answer to be submitted for the reflection essay.')
      await page.getByRole('button', { name: 'Submit', exact: true }).click()
      await page.getByRole('button', { name: 'Submit without answering' }).click()
      await page.getByText('Submission failed').waitFor()
      // The dialog (not a role=dialog) and the banner both say why.
      expect(await page.getByText(/closed before your submission arrived/).count()).toBe(2)
      expect(await page.getByText(/when connected/).count()).toBe(0)
      await page.getByRole('button', { name: 'Close dialog' }).click()
      await page.getByRole('alert').filter({ hasText: 'closed before your submission arrived' }).getByRole('button', { name: /Download my text/ }).waitFor()
      expect(await page.getByText('have not heard back').count()).toBe(0)
      expect(await page.locator('.ProseMirror').getAttribute('contenteditable')).toBe('false')
      await page.context().close()
    } finally { submitReply = { status: 200, body: { ok: true } } }
  }, T)
})
