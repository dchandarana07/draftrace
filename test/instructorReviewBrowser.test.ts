/**
 * Instructor list and report regressions from review 2, in a real browser:
 * tab switches keep the list view, read-only viewers get no policy editor, the
 * search box edits mid-text, Previous/Next keep focus and stay up while the
 * next report loads, help tips survive scroll-into-view, and Previous/Next
 * follow a saved policy. All HTTP data is synthetic.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { build } from 'esbuild'
import { createServer, type Server } from 'node:http'
import { chromium, type Browser, type Page } from 'playwright-core'

describe.skipIf(process.env.DRAFTTRACE_BROWSER_TESTS !== '1')('instructor list and report review fixes in Chrome', { timeout: 90_000 }, () => {
  let server: Server, browser: Browser, page: Page, base: string
  const errors: string[] = []
  let canEdit: boolean | undefined = true
  // While set, report requests wait until the test calls release().
  let holdDetail = false
  let held: Array<() => void> = []
  const release = () => { holdDetail = false; held.splice(0).forEach((f) => f()) }
  let savedPolicy: Record<string, number> | null = null
  const row = (id: string, userName: string, uncited: number, words: number, lastSeenAt: string) => ({
    id, title: `Essay by ${userName}`, startedAt: lastSeenAt, lastSeenAt, submittedAt: lastSeenAt,
    userHandle: `h${id}`, userName, eventCount: 10, pasteCount: 0,
    lateEvents: 0, lateArrivals: 0, detectionScore: null, autoSubmitted: false, replayMismatch: null,
    categoryWords: { typed: words }, categoryChars: { typed: 1000 * (1 - uncited), external_unattributed: 1000 * uncited },
    attempt: 1, attemptCount: 1,
  })
  // Review priority (default policy): José, Quiz Taker, Amy. With a minimum of
  // 150 words, José's short text gets no band and drops to the end.
  const rows = [
    row('s1', 'Amy Chen', 0, 300, '2026-11-01T10:00:00Z'),
    row('s2', 'José Álvarez', 0.6, 120, '2026-11-02T10:00:00Z'),
    row('s3', 'Quiz Taker', 0.1, 300, '2026-11-03T10:00:00Z'),
  ]
  const detail = (id: string) => {
    const r = rows.find((x) => x.id === id)!
    return {
      session: { id, userId: id, assignmentId: 'A1', title: r.title, startedAt: r.startedAt, lastSeenAt: r.lastSeenAt, submittedAt: r.submittedAt, deadlineAt: null },
      user: { name: r.userName, handle: r.userHandle }, events: [], snapshots: [], submission: null,
      sources: [], chatMessages: [], attempts: [], quizQuestions: null, policy: savedPolicy, canEdit: true,
    }
  }
  beforeAll(async () => {
    const bundle = await build({
      stdin: { contents: `
        import React from 'react'; import {createRoot} from 'react-dom/client';
        import {BrowserRouter,Routes,Route} from 'react-router-dom';
        import InstructorList from './src/pages/InstructorList';
        import InstructorDetail from './src/pages/InstructorDetail';
        import {HelpTip} from './src/components/HelpTip';
        function Tips(){return <div id="box" style={{height:200,overflowY:'auto',border:'1px solid #ccc'}}>
          {Array.from({length:20},(_,i)=><p key={i} style={{height:70,margin:0}}>Row {i} <HelpTip topic={'tip '+i}>Explanation {i}</HelpTip></p>)}
        </div>}
        createRoot(document.getElementById('root')).render(<BrowserRouter><Routes>
          <Route path="/instructor/assignments/:assignmentId" element={<InstructorList/>}/>
          <Route path="/instructor/sessions/:id" element={<InstructorDetail/>}/>
          <Route path="/tips" element={<Tips/>}/>
        </Routes></BrowserRouter>);
      `, resolveDir: process.cwd(), loader: 'tsx' },
      bundle: true, write: false, format: 'iife', platform: 'browser', outfile: 'app.js', charset: 'utf8',
      define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'error',
    })
    server = createServer((req, res) => {
      const path = req.url?.split('?')[0] ?? '/'
      const json = (value: unknown, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)) }
      if (path === '/app.js') { res.setHeader('Content-Type', 'application/javascript; charset=utf-8'); res.end(bundle.outputFiles[0].text); return }
      if (path === '/api/auth/me') { json({ user: { id: 't', name: 'Teacher', handle: 'teacher', role: 'instructor' } }); return }
      if (path === '/api/prefs') { json({ prefs: {} }); return }
      if (path === '/api/instructor/assignments') { json({ assignments: [{ id: 'A1', title: 'Essay 1' }] }); return }
      if (path === '/api/instructor/sessions') { json({ sessions: rows, policy: savedPolicy, ...(canEdit === undefined ? {} : { canEdit }) }); return }
      if (path === '/api/instructor/assignments/A1/policy' && req.method === 'PUT') {
        let body = ''
        req.on('data', (c) => { body += c })
        req.on('end', () => { savedPolicy = JSON.parse(body); json({ ok: true, policy: savedPolicy }) })
        return
      }
      const m = /^\/api\/instructor\/sessions\/([^/]+)$/.exec(path)
      if (m) { const send = () => json(detail(m[1])); if (holdDetail) held.push(send); else send(); return }
      if (path.startsWith('/api/')) { json({ error: 'not found' }, 404); return }
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.end('<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div><script src="/app.js"></script></body></html>')
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    browser = await chromium.launch({ channel: 'chrome', headless: true })
    page = await browser.newPage()
    page.on('pageerror', e => errors.push(e.message))
  }, 120_000)
  afterEach(() => release())
  afterAll(async () => {
    await browser?.close()
    if (server) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) }
  })

  const nav = () => page.getByRole('navigation', { name: 'Other students' })
  const submissionsHref = () => page.getByRole('link', { name: 'Submissions' }).getAttribute('href')

  it('the search box edits in the middle of the text', async () => {
    await page.goto(`${base}/instructor/assignments/A1`)
    await page.getByRole('heading', { name: 'Essay 1' }).waitFor()
    const box = page.getByLabel('Search students')
    await box.click()
    await page.keyboard.type('jose', { delay: 30 })
    for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowLeft')
    await page.keyboard.type('ab', { delay: 30 })
    expect(await box.inputValue()).toBe('abjose')
    await expect.poll(() => page.url()).toContain('q=abjose')
    // Cleared from elsewhere (the empty-state button), the box follows the URL.
    await page.getByRole('button', { name: 'Clear search and filter' }).click()
    await expect.poll(() => box.inputValue()).toBe('')
  })

  it('a tab switch or replay seek keeps the list view: position and back link', async () => {
    await page.goto(`${base}/instructor/assignments/A1?sort=name`)
    await page.getByRole('link', { name: 'Essay by Amy Chen' }).click()
    await page.getByRole('heading', { name: 'Essay by Amy Chen', exact: true }).waitFor()
    await nav().getByText('1 of 3').waitFor()
    await page.getByRole('button', { name: 'Comparisons' }).click()
    await expect.poll(() => page.url()).toContain('view=comparisons')
    expect(await nav().getByText('1 of 3').count()).toBe(1)
    expect(await submissionsHref()).toBe('/instructor/assignments/A1?sort=name')
    await page.getByRole('button', { name: 'Time Flow' }).click()
    await expect.poll(() => page.url()).toContain('view=timeflow')
    expect(await nav().getByText('1 of 3').count()).toBe(1)
    expect(await submissionsHref()).toBe('/instructor/assignments/A1?sort=name')
  })

  it('Next keeps keyboard focus on Next and the nav stays up while the next report loads', async () => {
    const active = () => page.evaluate(() => document.activeElement?.textContent ?? '')
    await page.goto(`${base}/instructor/assignments/A1?sort=name`)
    await page.getByRole('link', { name: 'Essay by Amy Chen' }).click()
    await nav().getByText('1 of 3').waitFor()
    holdDetail = true
    await nav().getByRole('link', { name: /Next/ }).focus()
    await page.keyboard.press('Enter')
    await expect.poll(() => page.url()).toContain('/instructor/sessions/s2')
    // José's report has not arrived: the nav is already there and has focus.
    await nav().getByText('2 of 3').waitFor({ timeout: 5000 })
    await expect.poll(active).toMatch(/^Next/)
    expect(await page.getByRole('heading', { name: 'Essay by José Álvarez', exact: true }).count()).toBe(0)
    release()
    await page.getByRole('heading', { name: 'Essay by José Álvarez', exact: true }).waitFor()
    expect(await active()).toMatch(/^Next/)
    // At the end of the class the Next link is gone: focus goes to Previous.
    await page.keyboard.press('Enter')
    await page.getByRole('heading', { name: 'Essay by Quiz Taker', exact: true }).waitFor()
    await expect.poll(active).toMatch(/Previous/)
  })

  it('Previous/Next follow a policy saved on the list', async () => {
    // Fill the nav's cache from a report, under the default policy.
    await page.goto(`${base}/instructor/assignments/A1`)
    await page.getByRole('link', { name: 'Essay by José Álvarez' }).click()
    await nav().getByText('1 of 3').waitFor()
    await page.getByRole('link', { name: 'Submissions' }).click()
    await page.getByRole('heading', { name: 'Essay 1' }).waitFor()
    await page.getByRole('button', { name: /Review policy/ }).click()
    await page.getByLabel('Minimum words before a review band is given').fill('150')
    await page.getByRole('button', { name: 'Save policy' }).click()
    await page.getByRole('button', { name: /Review policy · custom/ }).waitFor()
    await page.getByRole('link', { name: 'Essay by José Álvarez' }).click()
    await page.getByRole('heading', { name: 'Essay by José Álvarez', exact: true }).waitFor()
    await nav().getByText('3 of 3').waitFor()
  })

  it('a read-only viewer sees the policy but cannot save it; an older server keeps the editor', async () => {
    canEdit = false
    await page.goto(`${base}/instructor/assignments/A1`)
    await page.getByRole('button', { name: /Review policy/ }).click()
    await page.getByText(/Only the course's instructors can change/).waitFor()
    expect(await page.getByRole('button', { name: 'Save policy' }).count()).toBe(0)
    expect(await page.getByLabel('Minimum words before a review band is given').isDisabled()).toBe(true)
    canEdit = undefined
    await page.goto(`${base}/instructor/assignments/A1`)
    await page.getByRole('button', { name: /Review policy/ }).click()
    await page.getByRole('button', { name: 'Save policy' }).waitFor()
    canEdit = true
  })

  it('a help tip reached by Tab stays open when focus scrolls it into view', async () => {
    await page.goto(`${base}/tips`)
    await page.getByRole('button', { name: 'About tip 0' }).waitFor()
    await page.getByRole('button', { name: 'About tip 0' }).focus()
    for (let i = 1; i <= 5; i++) {
      await page.keyboard.press('Tab')
      expect(await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))).toBe(`About tip ${i}`)
      await expect.poll(() => page.locator('body > div[aria-hidden]').innerText().catch(() => '')).toBe(`Explanation ${i}`)
    }
    expect(await page.evaluate(() => document.getElementById('box')!.scrollTop)).toBeGreaterThan(0)
    // Scrolled out of its panel, the tip closes.
    await page.evaluate(() => { document.getElementById('box')!.scrollTop = 0 })
    await expect.poll(() => page.locator('body > div[aria-hidden]').count()).toBe(0)
    expect(errors).toEqual([])
  })
})
