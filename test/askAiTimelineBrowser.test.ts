/**
 * Ask AI on the report timeline, in real Chrome (opt-in, like the other
 * browser suites: DRAFTTRACE_BROWSER_TESTS=1). All data below is synthetic.
 * Set DRAFTTRACE_SHOT_DIR to also save screenshots (light and dark).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { build } from 'esbuild'
import { createServer, type Server } from 'node:http'
import { readdirSync, readFileSync } from 'node:fs'
import { chromium, type Browser, type Page } from 'playwright-core'

const T0 = Date.parse('2026-03-10T15:00:00Z')
const OFFSET = 95_000 // the device clock runs 1 m 35 s behind the server
const ANSWER = 'Lead each paragraph with its claim, then give the evidence that supports it.'

function fixture() {
  const events: unknown[] = []
  let pos = 1
  let id = 1
  const push = (ts: number, source: string, text: string) => {
    const flushAt = T0 + (Math.floor((ts - T0) / 2000) + 1) * 2000
    events.push({
      id: id++, sessionId: 'chat', ts, source, delta: text.length,
      steps: [{ stepType: 'replace', from: pos, to: pos, slice: { content: [{ type: 'text', text }] } }],
      pastedTextLen: source === 'ai' ? text.length : null,
      receivedAt: new Date(flushAt + OFFSET + 40).toISOString(),
    })
    pos += text.length
  }
  for (let i = 0; i < 40; i++) push(T0 + i * 300, 'input', 'a')
  push(T0 + 90_000, 'ai', ANSWER)
  for (let i = 0; i < 40; i++) push(T0 + 120_000 + i * 300, 'input', 'b')
  const chatMessages = [
    { id: 'q1', sessionId: 'chat', role: 'user', content: 'How do I structure a body paragraph?', createdAt: new Date(T0 + 60_000 + OFFSET).toISOString() },
    { id: 'a1', sessionId: 'chat', role: 'assistant', content: ANSWER, createdAt: new Date(T0 + 66_000 + OFFSET).toISOString() },
    { id: 'q2', sessionId: 'chat', role: 'user', content: 'Is my conclusion too short?', createdAt: new Date(T0 + 140_000 + OFFSET).toISOString() },
  ]
  return {
    session: { id: 'chat', userId: 'u', assignmentId: null, title: 'Essay with Ask AI', startedAt: new Date(T0).toISOString(), lastSeenAt: new Date(T0).toISOString(), submittedAt: null, deadlineAt: null },
    user: { name: 'Synthetic student', handle: 'synthetic' }, events, snapshots: [], submission: null,
    sources: [], chatMessages, attempts: [], quizQuestions: null, policy: null, aiEnabled: true,
  }
}

describe.skipIf(process.env.DRAFTTRACE_BROWSER_TESTS !== '1')('Ask AI on the report timeline in Chrome', { timeout: 60_000 }, () => {
  let server: Server, browser: Browser, page: Page, base: string
  const errors: string[] = []
  const shots = process.env.DRAFTTRACE_SHOT_DIR
  beforeAll(async () => {
    const bundle = await build({
      stdin: { contents: `
        import React from 'react'; import {createRoot} from 'react-dom/client';
        import {BrowserRouter,Routes,Route} from 'react-router-dom';
        import InstructorDetail from './src/pages/InstructorDetail';
        createRoot(document.getElementById('root')).render(<BrowserRouter><Routes><Route path="/instructor/sessions/:id" element={<InstructorDetail/>}/></Routes></BrowserRouter>);
      `, resolveDir: process.cwd(), loader: 'tsx' },
      bundle: true, write: false, format: 'iife', platform: 'browser', outfile: 'app.js',
      define: { 'process.env.NODE_ENV': '"production"' },
    })
    // The built stylesheet, when present (npm run build), so screenshots look real.
    let css = ''
    try {
      const f = readdirSync('dist/assets').find((n) => n.startsWith('index-') && n.endsWith('.css'))
      if (f) css = readFileSync(`dist/assets/${f}`, 'utf8')
    } catch { /* no build: unstyled, assertions still hold */ }
    const report = fixture()
    server = createServer((req, res) => {
      const path = req.url?.split('?')[0] ?? '/'
      const json = (value: unknown, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)) }
      if (path === '/app.js') { res.setHeader('Content-Type', 'application/javascript'); res.end(bundle.outputFiles[0].text); return }
      if (path === '/app.css') { res.setHeader('Content-Type', 'text/css'); res.end(css); return }
      if (path === '/api/auth/me') { json({ user: { id: 'teacher', name: 'Teacher', handle: 'teacher', role: 'instructor' } }); return }
      if (path === '/api/prefs') { json({ prefs: {} }); return }
      if (path === '/api/instructor/sessions/chat') { json(report); return }
      if (path.startsWith('/api/')) { json({ error: 'No synthetic data' }, 404); return }
      res.setHeader('Content-Type', 'text/html')
      res.end('<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/app.css"></head><body><div id="root"></div><script src="/app.js"></script></body></html>')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    browser = await chromium.launch({ channel: 'chrome', headless: true })
    page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    page.on('pageerror', (e) => errors.push(e.message))
  }, 30000)
  afterAll(async () => {
    await browser?.close()
    if (server) { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())) }
  })

  it('shows questions in the Activity timeline and opens the replay at a question', async () => {
    await page.goto(`${base}/instructor/sessions/chat`)
    await page.getByText('Matches the answer to question #1').waitFor()
    await page.getByText(/Activity timeline · edits and Ask AI questions/).click()
    await page.getByRole('button', { name: /Asked Ask AI \(#1\) · answered after 6s/ }).waitFor()
    await page.getByText('Transcript · 3 messages').click()
    await page.getByText(/device clock was about 1m 35s behind the server/).first().waitFor()
    if (shots) await page.locator('aside').screenshot({ path: `${shots}/side-panel-light.png` })
    // "View in transcript" from the insert focuses the answer it matched.
    await page.getByRole('button', { name: 'View in transcript' }).click()
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('data-chat-id'))).toBe('a1')
    // Open the replay at question #1: the document before the insert.
    await page.getByRole('button', { name: 'Show in replay' }).first().click()
    const url = new URL(page.url())
    expect(url.searchParams.get('view')).toBe('timeflow')
    expect(Number(url.searchParams.get('at'))).toBeGreaterThan(T0 + 11_700)
    expect(Number(url.searchParams.get('at'))).toBeLessThan(T0 + 90_000)
    await page.getByText(/event #40\b/).waitFor()
    await page.getByText('Ask AI: 1 of 2 questions asked by this point · latest #1', { exact: false }).waitFor()
    expect(errors).toEqual([])
  })

  it('puts question markers under the scrubber that seek, and names the answer behind an insert', async () => {
    await page.goto(`${base}/instructor/sessions/chat?view=timeflow`)
    const lane = page.getByRole('group', { name: 'Ask AI questions on the timeline' })
    await lane.waitFor()
    expect(await lane.getByRole('button').count()).toBe(2)
    await lane.getByRole('button', { name: /^Ask AI question #2/ }).click()
    await page.getByText(/Ask AI: 2 of 2 questions/).waitFor()
    // Keyboard: Space on a focused marker presses it rather than starting playback.
    await lane.getByRole('button', { name: /^Ask AI question #1/ }).focus()
    await page.keyboard.press('Space')
    await page.getByText(/Ask AI: 1 of 2 questions/).waitFor()
    await page.getByTitle('Play (Space)').waitFor() // still paused
    // Step to the insert (event #41) and reveal the answer it matches.
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
    await page.keyboard.press('ArrowRight')
    await page.getByText('This insert matches the answer to question #1.').waitFor()
    await page.getByRole('button', { name: 'Show answer' }).click()
    await page.getByText('Question #1:').waitFor()
    if (shots) {
      await page.locator('footer').screenshot({ path: `${shots}/replay-light.png` })
      await page.emulateMedia({ colorScheme: 'dark' })
      await page.evaluate(() => document.documentElement.classList.add('dark'))
      await page.locator('footer').screenshot({ path: `${shots}/replay-dark.png` })
      await page.getByRole('button', { name: 'Type Flow', exact: true }).click()
      await page.getByText('Transcript · 3 messages').click()
      await page.locator('aside').screenshot({ path: `${shots}/side-panel-dark.png` })
      await page.evaluate(() => document.documentElement.classList.remove('dark'))
    }
    expect(errors).toEqual([])
  })
})
