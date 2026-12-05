/**
 * The writing report's view switcher in real Chrome: it stays at the top on
 * an opaque strip as wide as the cards, so a card scrolling up goes under it
 * instead of showing its heading through and beside a floating pill (final
 * walkthrough, shot 95b). All HTTP data is synthetic.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { build } from 'esbuild'
import { readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import postcss from 'postcss'
import tailwind from 'tailwindcss'
import { chromium, type Browser } from 'playwright-core'

describe.skipIf(process.env.DRAFTTRACE_BROWSER_TESTS !== '1')('report view switcher', { timeout: 120_000 }, () => {
  let server: Server, browser: Browser, base: string
  const errors: string[] = []
  const t0 = Date.parse('2026-11-21T22:30:00Z')
  const events = Array.from({ length: 40 }, (_, i) => ({
    id: i + 1, ts: t0 + i * 1000, source: 'typed', delta: 1, pastedTextLen: null, clientSeq: i + 1,
    steps: [{ stepType: 'replace', from: 1 + i, to: 1 + i, slice: { content: [{ type: 'text', text: 'a' }] } }],
  }))
  const detail = {
    session: { id: 's1', userId: 'u1', assignmentId: 'A1', title: 'Essay', startedAt: new Date(t0).toISOString(), lastSeenAt: new Date(t0 + 60_000).toISOString(), submittedAt: new Date(t0 + 60_000).toISOString(), deadlineAt: null },
    user: { name: 'Maya Okafor', handle: 'lti_abc' }, events, snapshots: [], submission: null,
    sources: [], chatMessages: [], attempts: [], quizQuestions: null, policy: null, canEdit: true,
  }

  beforeAll(async () => {
    const bundle = await build({
      stdin: { contents: `
        import React from 'react'; import {createRoot} from 'react-dom/client';
        import {BrowserRouter,Routes,Route} from 'react-router-dom';
        import InstructorDetail from './src/pages/InstructorDetail';
        import {useEditor, EditorContent} from '@tiptap/react';
        import {extensions} from './src/editor/extensions';
        import {LockedTemplate} from './src/editor/extensions/LockedTemplate';
        import {templateDoc, templatePromptTexts} from './src/lib/quizTemplate';
        const qs = [{prompt:'What does a thesis do?'},{prompt:'Give an example.'}];
        function Paper(){
          // The quiz page's editor set-up (src/pages/Quiz.tsx): empty placeholder, locked template.
          const editor = useEditor({ extensions: [...extensions.map((e) => e.name === 'placeholder' ? e.configure({ placeholder: '' }) : e),
            LockedTemplate.configure({ questionTexts: templatePromptTexts(qs) })], content: templateDoc(qs) });
          window.__paper = editor;
          return <main className="quiz-canvas editor-surface"><EditorContent editor={editor}/></main>;
        }
        createRoot(document.getElementById('root')).render(<BrowserRouter><Routes>
          <Route path="/instructor/sessions/:id" element={<InstructorDetail/>}/>
          <Route path="/paper" element={<Paper/>}/>
        </Routes></BrowserRouter>);
      `, resolveDir: process.cwd(), loader: 'tsx' },
      bundle: true, write: false, format: 'iife', platform: 'browser', outfile: 'app.js', charset: 'utf8',
      loader: { '.css': 'empty' },
      define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'error',
    })
    const css = (await postcss([tailwind({ config: './tailwind.config.js' })]).process(
      readFileSync('src/index.css', 'utf8') + readFileSync('src/editor/styles.css', 'utf8'),
      { from: 'src/index.css' },
    )).css
    server = createServer((req, res) => {
      const path = req.url?.split('?')[0] ?? '/'
      const json = (value: unknown, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)) }
      if (path === '/app.js') { res.setHeader('Content-Type', 'application/javascript; charset=utf-8'); res.end(bundle.outputFiles[0].text); return }
      if (path === '/app.css') { res.setHeader('Content-Type', 'text/css'); res.end(css); return }
      if (path === '/api/auth/me') { json({ user: { id: 't', name: 'Teacher', handle: 'teacher', role: 'instructor' } }); return }
      if (path === '/api/prefs') { json({ prefs: {} }); return }
      if (path === '/api/instructor/sessions/s1') { json(detail); return }
      if (path.startsWith('/api/')) { json({ error: 'not found' }, 404); return }
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.end('<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/app.css"></head><body><div id="root"></div><script src="/app.js"></script></body></html>')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    browser = await chromium.launch({ channel: 'chrome', headless: true })
  }, 120_000)
  afterAll(async () => {
    await browser?.close()
    if (server) { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())) }
  })

  it('the quiz paper shows "Your answer to question N" in each empty answer, also on the line holding the caret', async () => {
    const page = await browser.newPage({ viewport: { width: 1200, height: 800 } })
    page.on('pageerror', (e) => errors.push(e.message))
    await page.goto(`${base}/paper`)
    await page.locator('.ProseMirror').waitFor()
    const hints = () => page.evaluate(() => [...document.querySelectorAll('.ProseMirror > p.quiz-answer-empty')]
      .map((p) => getComputedStyle(p, '::before').content))
    expect(await hints()).toEqual(['"Your answer to question 1"', '"Your answer to question 2"'])
    // Caret in question 1's answer line (where the Placeholder extension also decorates).
    await page.evaluate(() => { const ed = (window as unknown as { __paper: { commands: { focus: (p: number) => void } ; state: { doc: { child: (i: number) => { nodeSize: number } } } } }).__paper
      ed.commands.focus(ed.state.doc.child(0).nodeSize + 1) })
    await page.waitForTimeout(200)
    expect(await hints()).toEqual(['"Your answer to question 1"', '"Your answer to question 2"'])
    await page.keyboard.type('My answer.')
    expect(await hints()).toEqual(['"Your answer to question 2"'])
    expect(errors).toEqual([])
    await page.close()
  })

  it('cards scroll under an opaque strip as wide as they are, not around a floating pill', async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 700 } })
    page.on('pageerror', (e) => errors.push(e.message))
    await page.goto(`${base}/instructor/sessions/s1`)
    const nav = page.getByRole('navigation', { name: 'Report views' })
    await nav.waitFor()
    await page.mouse.wheel(0, 400)
    await page.waitForTimeout(300)
    const got = await page.evaluate(() => {
      const strip = document.querySelector('[data-report-views]') as HTMLElement
      const r = strip.getBoundingClientRect()
      const bg = getComputedStyle(strip).backgroundColor
      // A point just right of the pill, inside the strip: the strip, not a card, is on top there.
      const navBox = strip.querySelector('nav')!.getBoundingClientRect()
      const probe = document.elementFromPoint(navBox.right + 40, r.top + r.height / 2)
      const card = strip.parentElement!.querySelector(':scope > section, :scope > div:not([data-report-views])') as HTMLElement | null
      return { top: r.top, width: r.width, bg, onTop: !!probe && strip.contains(probe), cardWidth: card?.getBoundingClientRect().width ?? 0, scrolled: window.scrollY }
    })
    expect(got.scrolled).toBeGreaterThan(0)
    expect(got.top).toBe(0)
    expect(got.bg).not.toMatch(/rgba\(.*, 0(\.\d+)?\)$/)
    expect(got.bg).not.toBe('transparent')
    expect(got.onTop).toBe(true)
    expect(got.width).toBeGreaterThanOrEqual(got.cardWidth - 1)
    expect(errors).toEqual([])
    await page.close()
  })
})
