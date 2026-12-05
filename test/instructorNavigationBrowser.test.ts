/** Real React/router regressions; all HTTP data below is synthetic. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { build } from 'esbuild'
import { createServer, type Server } from 'node:http'
import { chromium, type Browser, type Page } from 'playwright-core'

describe.skipIf(process.env.DRAFTTRACE_BROWSER_TESTS !== '1')('instructor report navigation in Chrome', { timeout: 60_000 }, () => {
  let server: Server, browser: Browser, page: Page, base: string
  let slowRequests = 0
  const errors: string[] = []
  const report = (id: string) => ({
    session: { id, userId: id, assignmentId: null, title: `Report ${id}`, startedAt: '2026-01-01T00:00:00Z', lastSeenAt: '2026-01-01T00:00:00Z', submittedAt: null, deadlineAt: null },
    user: { name: `Student ${id}`, handle: id }, events: [], snapshots: [], submission: null,
    sources: [], chatMessages: [], attempts: [], quizQuestions: null, policy: null,
  })
  beforeAll(async () => {
    const bundle = await build({
      stdin: { contents: `
        import React,{useState} from 'react'; import {createRoot} from 'react-dom/client';
        import {BrowserRouter,Routes,Route,useNavigate} from 'react-router-dom';
        import InstructorDetail from './src/pages/InstructorDetail';
        import {TimeFlowView} from './src/components/TimeFlowView';
        const replayDetail={events:Array.from({length:30},(_,i)=>({id:i,sessionId:'synthetic',ts:1000+i*1000,source:'input',delta:1,steps:[{stepType:'replace',from:i+1,to:i+1,slice:{content:[{type:'text',text:'a'}]}}]})),snapshots:[],sources:[]};
        function Replay(){const[seek,setSeek]=useState(1000);const[request,setRequest]=useState(0);return <><button onClick={()=>{setSeek(20000);setRequest(n=>n+1)}}>Inspect evidence</button><TimeFlowView detail={replayDetail} seekTs={seek} seekRequest={request}/></>}
        function Root(){const navigate=useNavigate();window.go=navigate;return <Routes><Route path="/instructor/sessions/:id" element={<InstructorDetail/>}/><Route path="/replay-test" element={<Replay/>}/></Routes>}
        createRoot(document.getElementById('root')).render(<BrowserRouter><Root/></BrowserRouter>);
      `, resolveDir: process.cwd(), loader: 'tsx' },
      bundle: true, write: false, format: 'iife', platform: 'browser', outfile: 'app.js',
      define: { 'process.env.NODE_ENV': '"production"' },
    })
    server = createServer((req, res) => {
      const path = req.url?.split('?')[0] ?? '/'
      const json = (value: unknown, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)) }
      if (path === '/app.js') { res.setHeader('Content-Type', 'application/javascript'); res.end(bundle.outputFiles[0].text); return }
      if (path === '/api/auth/me') { json({ user: { id: 'teacher', name: 'Teacher', handle: 'teacher', role: 'instructor' } }); return }
      if (path === '/api/prefs') { json({ prefs: {} }); return }
      if (/\/api\/instructor\/sessions\/[^/]+$/.test(path)) {
        const id = path.split('/').at(-1)!
        if (id === 'slow') { slowRequests++; setTimeout(() => json(report(id)), 500); return }
        json(report(id)); return
      }
      if (path.startsWith('/api/')) { json({ error: 'No synthetic cohort' }, 404); return }
      res.setHeader('Content-Type', 'text/html')
      res.end('<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script src="/app.js"></script></body></html>')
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
  it('ignores a previous attempt response arriving after navigation', async () => {
    await page.goto(`${base}/instructor/sessions/slow`)
    await expect.poll(() => slowRequests).toBeGreaterThan(0)
    await page.evaluate(() => (window as any).go('/instructor/sessions/new'))
    await page.getByRole('heading', { name: 'Report new', exact: true }).waitFor()
    await page.waitForTimeout(700)
    expect(await page.getByRole('heading', { name: 'Report new', exact: true }).count()).toBe(1)
    expect(await page.getByText('Student slow', { exact: true }).count()).toBe(0)
    expect(errors).toEqual([])
  })
  it('supports linked views, browser Back and preserved demo context', async () => {
    await page.goto(`${base}/instructor/sessions/new?demo=1&view=timeflow`)
    const nav = page.getByRole('navigation', { name: 'Report views' })
    await nav.getByRole('button', { name: 'Time Flow', exact: true }).waitFor()
    expect(await nav.getByRole('button', { name: 'Time Flow', exact: true }).getAttribute('aria-current')).toBe('page')
    await nav.getByRole('button', { name: 'Type Flow', exact: true }).click()
    expect(new URL(page.url()).searchParams.get('demo')).toBe('1')
    expect(new URL(page.url()).searchParams.get('view')).toBe('typeflow')
    await page.goBack()
    // Back is a same-document popstate; React Router renders it in a transition,
    // so the DOM can lag the URL by a frame or two on a slow machine.
    expect(new URL(page.url()).searchParams.get('view')).toBe('timeflow')
    await expect.poll(() => nav.getByRole('button', { name: 'Time Flow', exact: true }).getAttribute('aria-current')).toBe('page')
    await page.reload()
    await nav.getByRole('button', { name: 'Time Flow', exact: true }).waitFor()
    expect(await nav.getByRole('button', { name: 'Time Flow', exact: true }).getAttribute('aria-current')).toBe('page')
    expect(errors).toEqual([])
  })
  it('cancels playback timers when seeking and honors repeated evidence requests', async () => {
    await page.goto(`${base}/replay-test`)
    await page.getByTitle('Play (Space)').click()
    await page.waitForTimeout(60)
    await page.getByRole('button', { name: 'Inspect evidence', exact: true }).click()
    await expect.poll(() => page.locator('footer').innerText()).toContain('event #19')
    await page.waitForTimeout(800)
    expect(await page.locator('footer').innerText()).toContain('event #19')
    expect(await page.getByTitle('Play (Space)').count()).toBe(1)
    await page.getByTitle('Jump to start (Home)').click()
    await expect.poll(() => page.locator('footer').innerText()).toContain('Before first event')
    await page.getByRole('button', { name: 'Inspect evidence', exact: true }).click()
    await expect.poll(() => page.locator('footer').innerText()).toContain('event #19')
    expect(errors).toEqual([])
  })
})
