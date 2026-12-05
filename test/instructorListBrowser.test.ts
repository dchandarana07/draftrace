/** Submissions list and report navigation in a real browser; all HTTP data is synthetic. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { build } from 'esbuild'
import { createServer, type Server } from 'node:http'
import { chromium, type Browser, type Page } from 'playwright-core'

describe.skipIf(process.env.DRAFTTRACE_BROWSER_TESTS !== '1')('submissions list and report navigation in Chrome', { timeout: 60_000 }, () => {
  let server: Server, browser: Browser, page: Page, base: string
  const errors: string[] = []
  let exportStatus = 503
  let detailStatus = 200
  const row = (id: string, userName: string, uncited: number, lastSeenAt: string) => ({
    id, title: `Essay by ${userName}`, startedAt: lastSeenAt, lastSeenAt, submittedAt: lastSeenAt,
    userHandle: id === 's3' ? 'quiz-ab12cd34' : `h${id}`, userName, eventCount: 10, pasteCount: 0,
    lateEvents: 0, lateArrivals: 0, detectionScore: null, autoSubmitted: false, replayMismatch: null,
    categoryWords: { typed: 300 }, categoryChars: { typed: 1000 * (1 - uncited), external_unattributed: 1000 * uncited },
    attempt: 1, attemptCount: 1,
  })
  const rows = [
    row('s1', 'Amy Chen', 0, '2026-11-01T10:00:00Z'),
    row('s2', 'José Álvarez', 0.6, '2026-11-02T10:00:00Z'),
    row('s3', 'Quiz Taker', 0.1, '2026-11-03T10:00:00Z'),
  ]
  const detail = (id: string) => {
    const r = rows.find((x) => x.id === id)!
    return {
      session: { id, userId: id, assignmentId: 'A1', title: r.title, startedAt: r.startedAt, lastSeenAt: r.lastSeenAt, submittedAt: r.submittedAt, deadlineAt: null },
      user: { name: r.userName, handle: r.userHandle }, events: [], snapshots: [], submission: null,
      sources: [], chatMessages: [], attempts: [], quizQuestions: null, policy: null,
    }
  }
  beforeAll(async () => {
    const bundle = await build({
      stdin: { contents: `
        import React from 'react'; import {createRoot} from 'react-dom/client';
        import {BrowserRouter,Routes,Route} from 'react-router-dom';
        import InstructorList from './src/pages/InstructorList';
        import InstructorDetail from './src/pages/InstructorDetail';
        import {TimeFlowView} from './src/components/TimeFlowView';
        const replayDetail={events:Array.from({length:30},(_,i)=>({id:i,sessionId:'synthetic',ts:1000+i*1000,source:'input',delta:1,steps:[{stepType:'replace',from:i+1,to:i+1,slice:{content:[{type:'text',text:'a'}]}}]})),snapshots:[],sources:[]};
        createRoot(document.getElementById('root')).render(<BrowserRouter><Routes>
          <Route path="/instructor/assignments/:assignmentId" element={<InstructorList/>}/>
          <Route path="/instructor/sessions/:id" element={<InstructorDetail/>}/>
          <Route path="/replay-test" element={<TimeFlowView detail={replayDetail}/>}/>
        </Routes></BrowserRouter>);
      `, resolveDir: process.cwd(), loader: 'tsx' },
      bundle: true, write: false, format: 'iife', platform: 'browser', outfile: 'app.js', charset: 'utf8',
      define: { 'process.env.NODE_ENV': '"production"' },
    })
    server = createServer((req, res) => {
      const path = req.url?.split('?')[0] ?? '/'
      const json = (value: unknown, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)) }
      if (path === '/app.js') { res.setHeader('Content-Type', 'application/javascript; charset=utf-8'); res.end(bundle.outputFiles[0].text); return }
      if (path === '/api/auth/me') { json({ user: { id: 't', name: 'Teacher', handle: 'teacher', role: 'instructor' } }); return }
      if (path === '/api/prefs') { json({ prefs: {} }); return }
      if (path === '/api/instructor/assignments') { json({ assignments: [{ id: 'A1', title: 'Essay 1' }] }); return }
      if (path === '/api/instructor/sessions') { json({ sessions: rows, policy: null }); return }
      if (path === '/api/instructor/export.csv') {
        if (exportStatus === 200) {
          res.writeHead(200, { 'Content-Type': 'text/csv', 'Content-Disposition': 'attachment; filename="Essay_1_summary.csv"' })
          res.end('a,b\r\n')
        } else json({ error: 'Another export is running. Please retry shortly.', code: 'export_busy' }, 503)
        return
      }
      const m = /^\/api\/instructor\/sessions\/([^/]+)$/.exec(path)
      if (m) {
        if (detailStatus !== 200) { json({ error: detailStatus === 401 ? 'not logged in' : 'database unavailable' }, detailStatus); return }
        json(detail(m[1])); return
      }
      if (path.startsWith('/api/')) { json({ error: 'not found' }, 404); return }
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.end('<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div><script src="/app.js"></script></body></html>')
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    browser = await chromium.launch({ channel: 'chrome', headless: true })
    page = await browser.newPage({ acceptDownloads: true })
    page.on('pageerror', e => errors.push(e.message))
  }, 30000)
  afterAll(async () => {
    await browser?.close()
    if (server) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) }
  })

  const studentCells = () => page.locator('tbody tr td:first-child').allInnerTexts()

  it('the composition bar, its tooltip and the uncited label give one share, by characters', async () => {
    // José: 300 words, all typed; 1000 characters, 600 of them uncited paste.
    // The report and the review band read characters, so the bar must too.
    await page.goto(`${base}/instructor/assignments/A1`)
    await page.getByRole('heading', { name: 'Essay 1' }).waitFor()
    const cell = page.locator('tbody tr', { hasText: 'José Álvarez' }).locator('td').nth(2)
    expect(await cell.getByText('60% uncited').count()).toBe(1)
    expect(await cell.locator('[title]').first().getAttribute('title')).toBe('By characters: Typed 40% · Uncited paste 60%')
    expect(await cell.locator('.sr-only').first().innerText()).toBe('By characters: Typed 40% · Uncited paste 60%')
  })

  it('searches, filters and keeps the view in the URL', async () => {
    await page.goto(`${base}/instructor/assignments/A1`)
    await page.getByRole('heading', { name: 'Essay 1' }).waitFor()
    // Review priority: most uncited paste first.
    expect((await studentCells())[0]).toContain('José Álvarez')
    expect(await page.getByText('quiz-ab12cd34').count()).toBe(0)
    await page.getByLabel('Search students').fill('jose')
    await expect.poll(studentCells).toHaveLength(1)
    expect(page.url()).toContain('q=jose')
    await page.getByLabel('Search students').fill('')
    await page.getByRole('button', { name: /^Needs review/ }).click()
    await expect.poll(studentCells).toHaveLength(2)
    // Two quick changes in a row must both stick.
    await page.getByRole('button', { name: /^All/ }).click()
    await page.getByLabel('Sort by').selectOption('name')
    await expect.poll(studentCells).toHaveLength(3)
    await expect.poll(async () => (await studentCells())[0]).toContain('Amy Chen')
    expect(page.url()).toContain('sort=name')
  })

  it('explains a failed export in a sentence and stays on the page', async () => {
    exportStatus = 503
    await page.getByRole('button', { name: 'Summary', exact: true }).click()
    await page.getByRole('alert').getByText(/Another download is being prepared/).waitFor()
    expect(page.url()).toContain('/instructor/assignments/A1')
    exportStatus = 200
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'Summary', exact: true }).click(),
    ])
    expect(download.suggestedFilename()).toBe('Essay_1_summary.csv')
  })

  it('walks to the next student in the list order and back to the same view', async () => {
    // Sorted by name: Amy, José, Quiz Taker.
    await page.getByRole('link', { name: 'Essay by Amy Chen' }).click()
    await page.getByRole('heading', { name: 'Essay by Amy Chen', exact: true }).waitFor()
    const nav = page.getByRole('navigation', { name: 'Other students' })
    await nav.getByText('1 of 3').waitFor()
    await nav.getByRole('link', { name: /Next/ }).click()
    await page.getByRole('heading', { name: 'Essay by José Álvarez', exact: true }).waitFor()
    await nav.getByText('2 of 3').waitFor()
    expect(await page.getByRole('link', { name: 'Submissions' }).getAttribute('href')).toBe('/instructor/assignments/A1?sort=name')
    // The raw quiz identity is not in the header of the quiz-link student.
    await nav.getByRole('link', { name: /Next/ }).click()
    await page.getByRole('heading', { name: 'Essay by Quiz Taker', exact: true }).waitFor()
    expect(await page.locator('header').getByText(/@quiz-/).count()).toBe(0)
  })

  it('the replay slider is keyboard operable, one step per key press', async () => {
    await page.goto(`${base}/replay-test`)
    const slider = page.getByRole('slider', { name: 'Replay position' })
    await slider.focus()
    await page.keyboard.press('End')
    await expect.poll(() => slider.getAttribute('aria-valuetext')).toBe('Event 30 of 30')
    await page.keyboard.press('Home')
    await expect.poll(() => page.locator('footer').innerText()).toContain('Before first event')
    await page.keyboard.press('ArrowRight')
    await expect.poll(() => page.locator('footer').innerText()).toContain('event #1')
    await page.keyboard.press('ArrowRight')
    await expect.poll(() => slider.getAttribute('aria-valuetext')).toBe('Event 2 of 30')
    expect(await page.locator('footer').innerText()).toContain('event #2')
    await page.keyboard.press('PageUp')
    await expect.poll(() => slider.getAttribute('aria-valuetext')).toBe('Event 4 of 30')
  })

  it('a sign-in that expired mid-session shows the sign-in state, not a raw 401', async () => {
    detailStatus = 401
    await page.goto(`${base}/instructor/sessions/s1`)
    await page.getByRole('heading', { name: 'You are signed out' }).waitFor()
    expect(await page.getByText(/401/).count()).toBe(0)
    detailStatus = 500
    await page.goto(`${base}/instructor/sessions/s1`)
    await page.getByRole('alert').getByText(/Could not load this report/).waitFor()
    detailStatus = 200
    await page.getByRole('button', { name: 'Try again' }).click()
    await page.getByRole('heading', { name: 'Essay by Amy Chen', exact: true }).waitFor()
    expect(errors).toEqual([])
  })
})
