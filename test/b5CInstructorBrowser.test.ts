/**
 * Batch 5, track C, in real Chrome with the real Tailwind build: the instructor
 * pages reflow at phone widths (WCAG 1.4.10), the new-quiz dialog keeps
 * focus, and the admin's one-time code is not shown silently. All HTTP data
 * below is synthetic.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { build } from 'esbuild'
import { readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import postcss from 'postcss'
import tailwind from 'tailwindcss'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core'

const PORT = 5534

describe.skipIf(process.env.DRAFTTRACE_BROWSER_TESTS !== '1')('instructor pages at phone width', { timeout: 120_000 }, () => {
  let server: Server, browser: Browser, base: string
  const errors: string[] = []
  // A standalone (code sign-in) admin: the chip with the longest content,
  // a name plus a Sign out button.
  const me = {
    user: { id: 't', name: 'Dr. Alexandra Instructor-Longname', handle: 'instr_abcdef', role: 'instructor' },
    admin: true,
    codeSignIn: true,
  }
  const assignments = [
    { id: 'A1', title: 'Essay 1: a long assignment title that has to fit on a phone', mode: 'assignment', published: 'true', entryToken: null, unlockAt: null, lockAt: null, canvasAssignmentId: 7, students: 3, enrolled: 5, notStarted: 2, submitted: 2, inProgress: 1, sessions: 3, aiEnabled: true, aiLevel: 'coach', dueAt: '2026-12-01T00:00:00Z', lastActivity: '2026-11-01T10:00:00Z', canEdit: true },
    { id: 'Q1', title: 'Quiz 1', mode: 'quiz', published: 'true', entryToken: 'tok123', unlockAt: null, lockAt: null, canvasAssignmentId: null, students: 1, submitted: 1, inProgress: 0, sessions: 1, aiEnabled: true, aiLevel: 'coach', timeLimitMin: 15, canEdit: true },
    { id: 'C1', title: 'Lab 3', mode: 'code', published: 'false', entryToken: 'ctok', unlockAt: null, lockAt: null, canvasAssignmentId: 9, students: 0, submitted: 0, inProgress: 0, sessions: 0, canEdit: true },
  ]
  const row = (id: string, userName: string, typed: number) => ({
    id, title: `Essay by ${userName}`, startedAt: '2026-11-01T10:00:00Z', lastSeenAt: '2026-11-01T10:00:00Z', submittedAt: '2026-11-01T10:00:00Z',
    userHandle: `lti_${id}`, userName, eventCount: 10, pasteCount: 0, lateEvents: 0, lateArrivals: 0, detectionScore: null,
    autoSubmitted: false, replayMismatch: null, categoryWords: { typed }, categoryChars: { typed: typed * 5 }, attempt: 1, attemptCount: 1,
  })
  // Rows under the word minimum carry the band's sr-only suffix: the
  // batch-4 leak that widened the page to 406px.
  const sessions = [row('s1', 'Amy Chen', 300), row('s2', 'Short One', 4), row('s3', 'Short Two', 3), row('s4', 'Short Three', 2)]
  const accounts = [{ id: 'i1', name: 'Dr. B. Example', email: 'b@school.edu', active: true, lastUsedAt: null, assignments: 4 }]

  beforeAll(async () => {
    const bundle = await build({
      stdin: {
        contents: `
          import React from 'react'; import {createRoot} from 'react-dom/client';
          import {BrowserRouter,Routes,Route} from 'react-router-dom';
          import InstructorAssignments from './src/pages/InstructorAssignments';
          import InstructorList from './src/pages/InstructorList';
          import InstructorAccounts from './src/pages/InstructorAccounts';
          createRoot(document.getElementById('root')).render(<BrowserRouter><Routes>
            <Route path="/instructor" element={<InstructorAssignments/>}/>
            <Route path="/instructor/assignments/:assignmentId" element={<InstructorList/>}/>
            <Route path="/instructor/accounts" element={<InstructorAccounts/>}/>
            <Route path="/instructor/code/:assignmentId" element={<p>Code roster</p>}/>
          </Routes></BrowserRouter>);
        `,
        resolveDir: process.cwd(), loader: 'tsx',
      },
      bundle: true, write: false, format: 'iife', platform: 'browser', outfile: 'app.js', charset: 'utf8',
      loader: { '.css': 'empty' },
      define: { 'process.env.NODE_ENV': '"production"' },
    })
    const css = (await postcss([tailwind({ config: './tailwind.config.js' })]).process(
      readFileSync('src/index.css', 'utf8'),
      { from: 'src/index.css' },
    )).css
    server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://x')
      const path = url.pathname
      const json = (value: unknown, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)) }
      if (path === '/app.js') { res.setHeader('Content-Type', 'application/javascript; charset=utf-8'); res.end(bundle.outputFiles[0].text); return }
      if (path === '/app.css') { res.setHeader('Content-Type', 'text/css'); res.end(css); return }
      if (path === '/api/auth/me') { json(me); return }
      if (path === '/api/prefs') { json({ prefs: {} }); return }
      if (path === '/api/instructor/assignments' && req.method === 'GET') { json({ assignments, canvasConfigured: true }); return }
      if (path === '/api/instructor/sessions') {
        if (url.searchParams.get('assignmentId') === 'C1') {
          json({ code: 'code_assignment', error: 'This is a coding assignment. Its attempts are on its own page.' }, 409)
          return
        }
        json({ sessions, policy: null, canEdit: true }); return
      }
      if (path === '/api/instructor/accounts' && req.method === 'GET') { json({ accounts }); return }
      if (path === '/api/instructor/accounts' && req.method === 'POST') {
        json({ account: { id: 'i2', name: 'New Person', email: null, active: true, lastUsedAt: null, assignments: 0 }, code: 'ONE-TIME-CODE-123' })
        return
      }
      if (path.startsWith('/api/')) { json({ error: 'not in this test' }, 404); return }
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.end('<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/app.css"></head><body><div id="root"></div><script src="/app.js"></script></body></html>')
    })
    await new Promise<void>((resolve) => server.listen(PORT, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${PORT}`
    browser = await chromium.launch({ channel: 'chrome', headless: true })
  }, 90_000)
  afterAll(async () => {
    await browser?.close()
    if (server) { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())) }
  })

  async function open(width: number, path: string, ready: (p: Page) => Promise<unknown>): Promise<{ page: Page; context: BrowserContext }> {
    const context = await browser.newContext({ viewport: { width, height: 800 } })
    // The welcome tour is not under test here.
    await context.addInitScript(() => { try { localStorage.setItem('asu_onboarding_instructor_v1', '1') } catch { /* ignore */ } })
    const page = await context.newPage()
    page.on('pageerror', (e) => errors.push(e.message))
    await page.goto(`${base}${path}`)
    await ready(page)
    return { page, context }
  }
  const sideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)

  const pages: Array<[string, string, (p: Page) => Promise<unknown>]> = [
    ['assignments', '/instructor', (p) => p.getByText('Lab 3').waitFor()],
    ['submissions', '/instructor/assignments/A1', (p) => p.getByRole('cell', { name: 'Short Three', exact: true }).waitFor()],
    ['accounts', '/instructor/accounts', (p) => p.getByText('Dr. B. Example').waitFor()],
  ]
  for (const [name, path, ready] of pages) {
    it(`the ${name} page does not scroll sideways at 320, 360 and 375`, async () => {
      const { page, context } = await open(320, path, ready)
      try {
        for (const width of [320, 360, 375]) {
          await page.setViewportSize({ width, height: 800 })
          await page.reload()
          await ready(page)
          expect({ width, extra: await sideways(page) }).toEqual({ width, extra: 0 })
          // Sign out stays reachable: the chip truncates, it is never hidden.
          const signOut = page.getByRole('button', { name: 'Sign out' })
          const box = (await signOut.boundingBox())!
          expect(box.x + box.width).toBeLessThanOrEqual(width)
        }
      } finally {
        await context.close()
      }
    })
  }

  it('a coding assignment opened on the writing page goes to its own page', async () => {
    const { page, context } = await open(1280, '/instructor/assignments/C1', (p) => p.getByText('Code roster').waitFor())
    try {
      expect(new URL(page.url()).pathname).toBe('/instructor/code/C1')
      expect(await page.getByText('No students have started').count()).toBe(0)
      // Replaced, not pushed: Back does not return to the writing page.
      await page.goBack()
      expect(page.url()).not.toContain('/instructor/assignments/C1')
    } finally {
      await context.close()
    }
  })

  it('shows the Publish button and the Canvas note on a Canvas-linked coding assignment', async () => {
    const { page, context } = await open(1280, '/instructor', (p) => p.getByText('Lab 3').waitFor())
    try {
      const card = page.locator('li', { hasText: 'Lab 3' })
      await card.getByRole('button', { name: 'Publish' }).waitFor()
      await card.getByText('Publishing in Canvas does not open it here. Publish it here too.').waitFor()
      // The Canvas writing row keeps Canvas in charge.
      const essay = page.locator('li', { hasText: 'Essay 1' })
      expect(await essay.getByRole('button', { name: /^(Un)?publish$/ }).count()).toBe(0)
    } finally {
      await context.close()
    }
  })

  it('the new-quiz dialog takes focus, keeps Tab inside and gives it back', async () => {
    const { page, context } = await open(1280, '/instructor', (p) => p.getByText('Lab 3').waitFor())
    try {
      const opener = page.getByRole('button', { name: 'New quiz' })
      await opener.focus()
      await page.keyboard.press('Enter')
      const dialog = page.getByRole('dialog', { name: 'New in-class quiz' })
      await dialog.waitFor()
      await expect.poll(() => page.evaluate(() => (document.activeElement as HTMLInputElement | null)?.placeholder)).toMatch(/^Quiz 1/)
      for (let i = 0; i < 40; i++) {
        await page.keyboard.press(i % 3 === 0 ? 'Shift+Tab' : 'Tab')
        expect(await page.evaluate(() => !!document.activeElement?.closest('[role="dialog"]'))).toBe(true)
      }
      await dialog.getByRole('textbox', { name: 'Question 1' }).waitFor()
      // Removing a question moves focus to the one that took its place.
      await dialog.getByRole('button', { name: 'Remove question 1' }).click()
      expect(await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))).toBe('Question 1')
      await page.keyboard.press('Escape')
      await expect.poll(() => dialog.count()).toBe(0)
      expect(await page.evaluate(() => document.activeElement?.textContent?.trim())).toBe('New quiz')
    } finally {
      await context.close()
    }
  })

  it('moves focus to a newly issued sign-in code', async () => {
    const { page, context } = await open(1280, '/instructor/accounts', (p) => p.getByText('Dr. B. Example').waitFor())
    try {
      await page.getByRole('textbox', { name: 'Name' }).fill('New Person')
      await page.keyboard.press('Enter')
      const panel = page.getByRole('region', { name: /Sign-in code for New Person/ })
      await panel.waitFor()
      await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('aria-labelledby'))).toBe('issued-code-heading')
      expect(await panel.getByLabel('One-time sign-in code for New Person').innerText()).toBe('ONE-TIME-CODE-123')
      expect(errors).toEqual([])
    } finally {
      await context.close()
    }
  })
})
