/** Assignment-list management in a real browser; all HTTP data is synthetic. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { build } from 'esbuild'
import { createServer, type Server } from 'node:http'
import { chromium, type Browser, type Page } from 'playwright-core'

describe.skipIf(process.env.DRAFTTRACE_BROWSER_TESTS !== '1')('instructor assignment list in Chrome', { timeout: 60_000 }, () => {
  let server: Server, browser: Browser, page: Page, base: string
  const errors: string[] = []
  let signedIn = true
  /** Mirrors /api/auth/me's codeSignIn; undefined = an older server without the flag. */
  let codeSignIn: boolean | undefined = true
  let adminLoginEnabled = true
  let failList = false
  const calls: string[] = []
  const quiz = {
    id: 'q1', title: 'Quiz One', students: 3, sessions: 3, submitted: 1, lastActivity: null,
    canvasAssignmentId: null, canvasCourseId: null, dueAt: null, published: 'false', aiEnabled: true, aiLevel: 'coach',
    mode: 'quiz', entryToken: 'tok-old', unlockAt: null, lockAt: null, timeLimitMin: 15,
    enrolled: null, inProgress: 2, notStarted: null,
  }
  beforeAll(async () => {
    const bundle = await build({
      stdin: { contents: `
        import React from 'react'; import {createRoot} from 'react-dom/client';
        import {BrowserRouter,Routes,Route} from 'react-router-dom';
        import InstructorAssignments from './src/pages/InstructorAssignments';
        import InstructorList from './src/pages/InstructorList';
        createRoot(document.getElementById('root')).render(<BrowserRouter><Routes>
          <Route path="/instructor" element={<InstructorAssignments/>}/>
          <Route path="/instructor/assignments/:assignmentId" element={<InstructorList/>}/>
        </Routes></BrowserRouter>);
      `, resolveDir: process.cwd(), loader: 'tsx' },
      bundle: true, write: false, format: 'iife', platform: 'browser', outfile: 'app.js',
      define: { 'process.env.NODE_ENV': '"production"' },
    })
    server = createServer((req, res) => {
      const path = req.url?.split('?')[0] ?? '/'
      const json = (value: unknown, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)) }
      if (path === '/app.js') { res.setHeader('Content-Type', 'application/javascript'); res.end(bundle.outputFiles[0].text); return }
      if (path === '/api/auth/me') { json(signedIn ? { user: { id: 't', name: 'Teacher', handle: 'instr_x', role: 'instructor' } } : { user: null, ...(codeSignIn === undefined ? {} : { codeSignIn }) }); return }
      if (path === '/api/auth/admin-login') {
        if (!adminLoginEnabled) { json({ error: 'not found' }, 404); return }
        res.setHeader('Content-Type', 'text/html'); res.end('<form></form>'); return
      }
      if (path === '/api/prefs') { json({ prefs: {} }); return }
      if (path === '/api/instructor/assignments' && req.method === 'GET') {
        if (failList) { json({ error: 'database unavailable' }, 500); return }
        json({ assignments: [quiz], canvasConfigured: false }); return
      }
      if (path === '/api/instructor/assignments/q1' && req.method === 'PATCH') {
        let body = ''
        req.on('data', (c) => { body += c })
        req.on('end', () => {
          calls.push(`PATCH ${body}`)
          const patch = JSON.parse(body) as { published?: boolean; aiEnabled?: boolean; aiLevel?: string }
          if (patch.published !== undefined) quiz.published = patch.published ? 'true' : 'false'
          if (patch.aiEnabled !== undefined) quiz.aiEnabled = patch.aiEnabled
          if (patch.aiLevel !== undefined) quiz.aiLevel = patch.aiLevel
          json({ assignment: quiz })
        })
        return
      }
      if (path === '/api/instructor/assignments/q1/rotate-token') { calls.push('ROTATE'); quiz.entryToken = 'tok-new'; json({ assignment: quiz }); return }
      if (path.startsWith('/api/')) { json({ error: 'not logged in' }, 401); return }
      res.setHeader('Content-Type', 'text/html')
      res.end('<!doctype html><html><body><div id="root"></div><script src="/app.js"></script></body></html>')
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    browser = await chromium.launch({ channel: 'chrome', headless: true })
    page = await browser.newPage()
    page.on('pageerror', e => errors.push(e.message))
  }, 30000)
  afterAll(async () => {
    await browser?.close()
    if (server) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) }
  })

  it('shows a signed-out state instead of loading forever', async () => {
    signedIn = false
    for (const url of ['/instructor', '/instructor/assignments/q1']) {
      await page.goto(base + url)
      await page.getByRole('heading', { name: 'You are signed out' }).waitFor()
      await page.getByRole('link', { name: 'Sign in with a code' }).waitFor()
      expect(await page.getByRole('link', { name: 'Sign in with a code' }).getAttribute('href')).toBe('/api/auth/admin-login')
      expect(await page.getByText(/Loading/).count()).toBe(0)
    }
    signedIn = true
  })

  it('on a Canvas-only deployment, never offers the code sign-in that 404s', async () => {
    signedIn = false
    // Both a server that reports the flag and an older one that must be probed.
    for (const flag of [false, undefined]) {
      codeSignIn = flag
      adminLoginEnabled = false
      await page.goto(`${base}/instructor`)
      await page.getByRole('heading', { name: 'You are signed out' }).waitFor()
      await page.getByText(/Open DraftTrace from your Canvas course to sign in/).waitFor()
      expect(await page.getByRole('link', { name: 'Sign in with a code' }).count()).toBe(0)
    }
    // An older server with code sign-in on: the probe finds the form.
    codeSignIn = undefined
    adminLoginEnabled = true
    await page.goto(`${base}/instructor`)
    await page.getByRole('link', { name: 'Sign in with a code' }).waitFor()
    codeSignIn = true
    signedIn = true
  })

  it('shows a load error with a working retry', async () => {
    failList = true
    await page.goto(`${base}/instructor`)
    await page.getByRole('alert').getByText(/database unavailable/).waitFor()
    failList = false
    await page.getByRole('button', { name: 'Try again' }).click()
    await page.getByText('Quiz One').waitFor()
  })

  it('publishes, and keeps the controls outside the card link', async () => {
    await page.goto(`${base}/instructor`)
    await page.getByText('Unpublished', { exact: true }).waitFor()
    // No interactive control may sit inside the navigation link.
    expect(await page.locator('a button, a [role="switch"], a select').count()).toBe(0)
    await page.getByRole('button', { name: 'Publish', exact: true }).click()
    await page.getByRole('button', { name: 'Unpublish', exact: true }).waitFor()
    expect(calls).toContain('PATCH {"published":true}')
    expect(new URL(page.url()).pathname).toBe('/instructor')
    expect(await page.getByText('Open', { exact: true }).count()).toBe(1)
  })

  it('unpublishes and rotates the link only after a confirmation', async () => {
    await page.getByRole('button', { name: 'Unpublish', exact: true }).click()
    await page.getByRole('alertdialog').getByText(/2 students are still working/).waitFor()
    // A quiz student whose page reloads resumes their attempt while unpublished.
    expect(await page.getByRole('alertdialog').getByText(/can still submit/).count()).toBe(0)
    await page.getByRole('alertdialog').getByText(/reloads can continue their attempt/).waitFor()
    await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).click()
    expect(calls).not.toContain('PATCH {"published":false}')

    expect(await page.getByRole('button', { name: 'Copy student link' }).getAttribute('title')).toBe(`${base}/q/tok-old`)
    await page.getByRole('button', { name: 'New link' }).click()
    expect(calls).not.toContain('ROTATE')
    await page.getByRole('alertdialog').getByRole('button', { name: 'Replace link' }).click()
    await expect.poll(() => page.getByRole('button', { name: 'Copy student link' }).getAttribute('title')).toBe(`${base}/q/tok-new`)
    expect(calls).toContain('ROTATE')
    expect(errors).toEqual([])
  })

  it('sets the Ask AI level, keeps Off live, and locks the other level once students have started', async () => {
    await page.goto(`${base}/instructor`)
    const level = page.getByRole('combobox', { name: 'Ask AI level' })
    const optionDisabled = (v: string) => level.locator(`option[value="${v}"]`).evaluate((o) => (o as HTMLOptionElement).disabled)
    await level.waitFor()
    expect(await level.inputValue()).toBe('coach')
    // 3 sessions exist: the other level is locked, Off is not.
    expect(await optionDisabled('clarify')).toBe(true)
    expect(await optionDisabled('off')).toBe(false)
    await level.selectOption('off')
    await expect.poll(() => calls.includes('PATCH {"aiEnabled":false}')).toBe(true)
    await expect.poll(() => level.inputValue()).toBe('off')
    await level.selectOption('coach')
    await expect.poll(() => calls.includes('PATCH {"aiEnabled":true,"aiLevel":"coach"}')).toBe(true)

    // Before anyone starts, either level can be chosen.
    quiz.sessions = 0
    await page.goto(`${base}/instructor`)
    await level.waitFor()
    expect(await optionDisabled('clarify')).toBe(false)
    await level.selectOption('clarify')
    await expect.poll(() => calls.includes('PATCH {"aiEnabled":true,"aiLevel":"clarify"}')).toBe(true)
    await expect.poll(() => level.inputValue()).toBe('clarify')
    quiz.sessions = 3
    expect(errors).toEqual([])
  })

  it('a quiz that has been Off since students started does not call the stored level a choice', async () => {
    quiz.aiEnabled = false
    quiz.aiLevel = 'coach'
    try {
      await page.goto(`${base}/instructor`)
      const level = page.getByRole('combobox', { name: 'Ask AI level' })
      await level.waitFor()
      expect(await level.inputValue()).toBe('off')
      const help = await page.getByRole('button', { name: /the Ask AI setting/i }).getAttribute('aria-label') ?? ''
      const title = await level.locator('xpath=..').getAttribute('title') ?? ''
      expect(title).not.toMatch(/The level \(Coach\) is fixed/)
      expect(title).toMatch(/if you turn Ask AI on, it runs as Coach for every attempt/)
      expect(await level.locator('option[value="clarify"]').innerText()).toBe('Clarify only (fixed: students started)')
      expect(help).toBeTruthy()
    } finally { quiz.aiEnabled = true; quiz.aiLevel = 'coach' }
  })

  it('a quiz row has the quiz icon, and the open/closed chip explains itself without a mouse', async () => {
    await page.goto(`${base}/instructor`)
    await page.getByRole('combobox', { name: 'Ask AI level' }).waitFor()
    expect(await page.locator('[data-kind-icon="quiz"]').count()).toBe(1)
    expect(await page.locator('[data-kind-icon="code"], [data-kind-icon="writing"]').count()).toBe(0)
    const tip = page.getByRole('button', { name: /when students can start/i })
    expect(await tip.count()).toBe(1)
  })
})
