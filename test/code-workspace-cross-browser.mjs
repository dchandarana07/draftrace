/**
 * The student workspace end to end in Chrome, Firefox and WebKit, against the
 * real server and database: the things that differ between browsers and could
 * cost an honest student their work or a correct record.
 *
 * Per browser, in a regular (persistent) profile:
 *   open the link, type, paste from another site, copy and paste inside the
 *   workspace, run the tests in the sandboxed runner, reload with changes that
 *   had not reached the server, open the attempt in a second tab, try it inside
 *   a frame from another site, submit; then read the record back from the
 *   server and check every label.
 * And in a private (non-persistent) context: does the browser keep a backup copy?
 *
 * Prerequisites as for test/code-workspace-browser.mjs (ide/dist, runner/dist, dist), then:
 *   CODE_E2E_PORT=3118 node test/code-workspace-cross-browser.mjs
 *
 *   XB_BROWSERS=chromium,firefox,webkit   (default all; chromium = installed Chrome)
 *   PLAYWRIGHT_CORE=/abs/path/playwright-core/index.mjs   another playwright-core (the repo's
 *                  1.61.1 Firefox does not start on macOS 27; 1.65.1's does)
 *   CODE_E2E_HEADED=1, CODE_E2E_SHOTS=dir
 *
 * A browser that cannot be started is reported as not run, on a line of its own, and the others
 * still run. Exits non-zero on any failure of a browser that ran, or when no browser could be started.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { config as loadEnv } from 'dotenv'

const pw = process.env.PLAYWRIGHT_CORE ? await import(pathToFileURL(process.env.PLAYWRIGHT_CORE).href) : await import('playwright-core')
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const PORT = Number(process.env.CODE_E2E_PORT ?? 3118)
const BASE = `http://localhost:${PORT}`
const OTHER = `http://127.0.0.1:${PORT}`
const SHOTS = process.env.CODE_E2E_SHOTS
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control'
const BROWSERS = (process.env.XB_BROWSERS ?? 'chromium,firefox,webkit').split(',').map((s) => s.trim()).filter(Boolean)

for (const need of ['ide/dist/index.html', 'runner/dist/runner.html', 'dist/index.html']) {
  if (!existsSync(join(ROOT, need))) throw new Error(`Missing ${need}: build it first.`)
}

const env = { ...process.env }
loadEnv({ path: join(ROOT, '.env'), processEnv: env, quiet: true })
if (process.env.CODE_E2E_DATABASE_URL) env.DATABASE_URL = process.env.CODE_E2E_DATABASE_URL
if (!env.DATABASE_URL) throw new Error('DATABASE_URL is not set (.env or CODE_E2E_DATABASE_URL).')
const serverLog = []
const server = spawn(join(ROOT, 'node_modules/.bin/tsx'), [join(ROOT, 'server/index.ts')], {
  cwd: ROOT,
  // LTI_FRAME_ANCESTORS: the server lets this origin frame its pages, so the frame step plays the course
  // page. (Not CANVAS_BASE_URL: frame ancestors from it must be https, and OTHER is plain-http loopback,
  // which only LTI_FRAME_ANCESTORS takes, outside production.) No Canvas REST for this server.
  env: { ...env, PORT: String(PORT), NODE_ENV: 'development', DISABLE_SWEEPER: '1', CANVAS_BASE_URL: '', CANVAS_API_TOKEN: '', LTI_FRAME_ANCESTORS: OTHER },
  stdio: ['ignore', 'pipe', 'pipe'],
})
server.stdout.on('data', (d) => serverLog.push(String(d)))
server.stderr.on('data', (d) => serverLog.push(String(d)))
const stopServer = () => { try { server.kill('SIGTERM') } catch { /* gone */ } }
process.on('exit', stopServer)
for (let i = 0; ; i++) {
  if (server.exitCode !== null) throw new Error(`server exited:\n${serverLog.join('').slice(-2000)}`)
  try { if ((await fetch(`${BASE}/api/health`)).ok) break } catch { /* not yet */ }
  if (i > 120) throw new Error('server did not start')
  await new Promise((r) => setTimeout(r, 500))
}

const STARTER = { 'main.py': 'def double(n):\n    pass\n\n\nprint(double(int(input())))\n' }
const PASTED = '# Adapted from the week 3 notes'
const results = {}
const failures = []
/** Browsers that could not be started, with why: not run, not failed. */
const notRun = []

const instructor = await pw.request.newContext({ baseURL: BASE })
assert.equal((await instructor.get(`/api/auth/dev-login?handle=xb-instr-${Date.now().toString(36)}&role=instructor&redirect=/api/auth/me`)).status(), 200)

async function newAssignment(title) {
  const r = await instructor.post('/api/code/assignments', { data: {
    title, instructions: 'Finish double(n).', language: 'python', entry: 'main.py', starter: STARTER,
    tests: [{ name: 'Seven', stdin: '7\n', expected: '14\n' }],
    settings: { runSeconds: 10, reflection: false }, published: true,
  } })
  assert.equal(r.status(), 200, await r.text())
  return (await r.json()).assignment.entryToken
}

/** Waits for the workspace. A browser that cannot run programs is told so first; the student continues. Returns whether it was. */
async function waitReady(p) {
  await p.waitForFunction(() => document.documentElement.dataset.ideReady === 'true' || document.documentElement.dataset.ideGate === 'no-runner', null, { timeout: 120_000 })
  const noRunner = await p.evaluate(() => document.documentElement.dataset.ideGate === 'no-runner')
  if (noRunner) {
    const gate = p.getByRole('alertdialog', { name: 'Your code can’t run in this browser' })
    assert.match(await gate.textContent(), /Chrome, Microsoft Edge or Firefox/)
    await gate.getByRole('button', { name: 'Continue without running code' }).click()
    await p.waitForFunction(() => document.documentElement.dataset.ideReady === 'true', null, { timeout: 120_000 })
  }
  return noRunner
}
const waitSaved = (p, timeout = 30_000) => p.locator('.dt-save', { hasText: /^Saved$/ }).waitFor({ timeout })
const expectEditor = (p, text) => p.waitForFunction((want) => [...document.querySelectorAll('.monaco-editor .view-line')].map((l) => l.textContent.replace(/ /g, ' ')).join('\n').includes(want), text, { timeout: 15_000 })

async function runBrowser(name) {
  const steps = []
  results[name] = steps
  let step = ''
  const ok = (s) => { steps.push({ step: s, ok: true }); console.log(`  ok  ${s}`) }
  const note = (s) => { steps.push({ step: s, note: true }); console.log(`  --  ${s}`) }
  const type = pw[name]
  const launchOpts = { ...(name === 'chromium' ? { channel: 'chrome' } : {}), headless: process.env.CODE_E2E_HEADED !== '1' }
  const profile = mkdtempSync(join(tmpdir(), `xb-${name}-`))
  let context
  try {
    context = await type.launchPersistentContext(profile, { ...launchOpts, viewport: { width: 1366, height: 820 } })
  } catch (error) {
    rmSync(profile, { recursive: true, force: true })
    notRun.push(`${name}: ${error.message.split('\n')[0]}`)
    console.log(`  NOT RUN the browser could not be started (${error.message.split('\n')[0]})`)
    return
  }
  if (name === 'chromium') for (const origin of [BASE, OTHER]) await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin })
  const pageErrors = []
  const watch = (p) => {
    p.on('pageerror', (e) => pageErrors.push(e.message))
    p.on('dialog', (d) => void d.accept())
    p.setDefaultTimeout(30_000)
  }
  context.on('page', watch)
  const page = context.pages()[0] ?? await context.newPage()
  watch(page)
  const shot = async (n, p = page) => { if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await p.screenshot({ path: join(SHOTS, `${name}-${n}.png`) }).catch(() => {}) } }
  try {
    step = 'open the link'
    const token = await newAssignment(`Cross-browser ${name}`)
    await page.goto(`${BASE}/c/${token}`)
    await page.getByLabel('Your full name').fill(`XB ${name}`)
    await page.getByRole('button', { name: 'Open the workspace' }).click()
    await page.waitForURL(/\/ide\/\?attempt=[0-9a-f-]{36}$/)
    const attemptId = new URL(page.url()).searchParams.get('attempt')
    const noRunner = await waitReady(page)
    // Only WebKit is known to be unable to run programs (src/code/runnerProbe.ts); anywhere else the warning would be wrong.
    assert.equal(noRunner, name === 'webkit', `the "code can't run" warning ${noRunner ? 'was' : 'was not'} shown`)
    if (noRunner) note('told before starting that code cannot run in this browser; continued without running code')
    await page.getByRole('dialog').getByRole('button', { name: 'Start' }).click()
    await waitSaved(page)
    const backupWarning = await page.getByText('not keeping a backup copy').count()
    assert.equal(backupWarning, 0, 'a regular profile keeps a backup copy (IndexedDB)')
    ok('opened the workspace from the link; this profile keeps a backup copy')

    step = 'type'
    await page.locator('.view-line', { hasText: 'pass' }).click()
    await page.keyboard.press('End')
    for (let i = 0; i < 4; i++) await page.keyboard.press('Backspace')
    await page.keyboard.type('return n * 2', { delay: 20 })
    await expectEditor(page, '    return n * 2')
    ok('typed the function body')

    step = 'paste from another site'
    const other = await context.newPage()
    await other.goto(`${OTHER}/api/health`)
    await other.evaluate((text) => {
      document.body.innerHTML = '<textarea id="src"></textarea>'
      const t = document.getElementById('src')
      t.value = text
      t.focus()
      t.select()
    }, PASTED)
    await other.keyboard.press(`${MOD}+c`)
    await other.close()
    await page.bringToFront()
    await page.locator('.view-line', { hasText: 'return n * 2' }).click()
    await page.keyboard.press('End')
    await page.keyboard.press('Enter')
    await page.keyboard.press(`${MOD}+v`)
    await expectEditor(page, PASTED)
    await page.getByRole('region', { name: 'Note about a paste' }).waitFor()
    ok('pasted text copied on another site: the note about it was offered')

    step = 'copy and paste inside the workspace'
    await page.locator('.view-line', { hasText: 'def double' }).click()
    await page.keyboard.press('Home')
    await page.keyboard.press('Shift+End')
    await page.keyboard.press(`${MOD}+c`)
    await page.locator('.view-line', { hasText: 'print(double' }).click()
    await page.keyboard.press('End')
    await page.keyboard.press('Enter')
    await page.keyboard.type('# ', { delay: 20 })
    await page.keyboard.press(`${MOD}+v`)
    await expectEditor(page, '# def double(n):')
    await page.waitForTimeout(600)
    await waitSaved(page)
    ok('copied a line in the editor and pasted it')

    step = 'run tests'
    if (!noRunner) {
      await page.getByRole('button', { name: 'Run tests' }).click()
      await page.locator('.dt-run-status', { hasText: /Tests: 1 of 1 passed\./ }).waitFor({ timeout: 120_000 })
      await waitSaved(page)
      ok('ran the test in the sandboxed runner: passed')
    }

    step = 'reload with unsent work'
    await page.route('**/api/code/attempts/*/events', (route) => route.abort('internetdisconnected'))
    await page.locator('.view-line', { hasText: '# def double' }).click()
    await page.keyboard.press('End')
    await page.keyboard.type(' # kept across a reload', { delay: 20 })
    await page.locator('.dt-save', { hasText: 'Offline' }).waitFor()
    await page.reload({ waitUntil: 'commit' })
    if (noRunner) await page.getByRole('button', { name: 'Continue without running code' }).click()
    await page.getByText('Changes from your last visit are safe on this computer').waitFor()
    await shot('reload-offline')
    await page.unroute('**/api/code/attempts/*/events')
    await waitReady(page)
    await waitSaved(page)
    await expectEditor(page, '# kept across a reload')
    ok('reloaded while saving was blocked: the changes came back from this browser and reached the server')

    step = 'second tab'
    const second = await context.newPage()
    await second.goto(`${BASE}/ide/?attempt=${attemptId}`)
    // Where code cannot run, the new tab asks first; it takes the attempt over once the student continues.
    if (noRunner) await second.getByRole('button', { name: 'Continue without running code' }).click()
    await page.getByRole('alertdialog').getByText('This attempt is open in another tab').waitFor()
    assert(await page.locator('#workbench').evaluate((el) => el.inert), 'the first tab takes no more input')
    await waitReady(second)
    await waitSaved(second)
    await expectEditor(second, '# kept across a reload')
    await second.locator('.view-line', { hasText: 'print(double' }).click()
    await second.keyboard.press('End')
    await second.keyboard.type(' # second tab', { delay: 20 })
    await waitSaved(second)
    ok('a second tab took over; the first stepped back and took no more input')

    step = 'inside a frame from another site'
    const host = await context.newPage()
    await host.goto(`${OTHER}/api/health`)
    await host.evaluate((src) => { document.body.innerHTML = `<iframe id="f" src="${src}" style="width:1200px;height:700px"></iframe>` }, `${BASE}/ide/?attempt=${attemptId}`)
    // The server lets only this site frame /ide/ (frame-ancestors 'self', X-Frame-Options SAMEORIGIN:
    // server/lib/codeStatic.ts), so the browser refuses to show it there at all; the page's own
    // "open in its own tab" screen (ide/src/entry.ts) is the fallback should the headers be lost.
    // Either way the workspace never starts in the frame and never takes the attempt over.
    const claims = []
    host.on('request', (r) => { if (/\/api\/code\/attempts\/[^/]+\/claim/.test(r.url())) claims.push(r.url()) })
    await host.waitForTimeout(5000)
    const shown = await Promise.all(host.frames().filter((f) => f.url().startsWith(BASE)).map((f) => f.evaluate(() => ({
      ready: document.documentElement.dataset.ideReady === 'true',
      workbench: !!document.querySelector('.monaco-workbench'),
      gate: document.documentElement.dataset.ideGate ?? null,
    })).catch(() => null)))
    // (WebKit leaves an empty document at the blocked URL; Chrome an error page of its own.)
    assert(!shown.some((x) => x?.ready || x?.workbench), `the workspace did not start inside the frame (${JSON.stringify(shown)})`)
    assert(shown.every((x) => !x || x.gate === null || x.gate === 'framed'), `nothing but the "own tab" screen shows (${JSON.stringify(shown)})`)
    assert.deepEqual(claims, [], 'the frame did not claim the attempt')
    await shot('framed', host)
    await host.close()
    await second.waitForTimeout(500)
    assert.equal(await second.locator('.dt-cover').count(), 0, 'the working tab was not taken over by the frame')
    ok(`inside a frame from another site the workspace does not start (${shown.some((x) => x?.gate === 'framed') ? 'the frame shows the "own tab" screen' : 'the browser refuses to show it'}), and the working tab keeps the attempt`)

    step = 'submit'
    await second.bringToFront()
    await second.getByRole('button', { name: 'Submit' }).click()
    await second.getByRole('dialog', { name: 'Submit your work?' }).getByRole('button', { name: 'Submit' }).click()
    await second.getByRole('alertdialog').getByText('Submitted', { exact: true }).waitFor()
    ok('submitted')

    step = 'record'
    const rec = await (await second.request.get(`${BASE}/api/code/attempts/${attemptId}/record`)).json()
    rec.events.forEach((e, i) => assert.equal(e.seq, i + 1, 'events contiguous'))
    const main = rec.submission.files['main.py']
    for (const want of ['    return n * 2', PASTED, '# def double(n): # kept across a reload', '# second tab']) assert(main.includes(want), `final main.py has ${JSON.stringify(want)}`)
    const edits = rec.events.filter((e) => e.type === 'edit')
    const kinds = edits.map((e) => e.cause.kind)
    const unknown = edits.filter((e) => e.cause.kind === 'unknown')
    assert.deepEqual(unknown.map((e) => [e.cause.detail, e.changes.map((c) => c.t).join('')]), [], 'nothing the student did is labelled unknown')
    const typed = edits.filter((e) => e.cause.kind === 'type' || e.cause.kind === 'auto').map((e) => e.changes.map((c) => c.t).join('')).join('')
    for (const t of ['return n * 2', ' # kept across a reload', ' # second tab']) assert(typed.includes(t), `typed as typing: ${JSON.stringify(t)}`)
    const external = edits.filter((e) => e.cause.kind === 'paste.external')
    assert.deepEqual(external.map((e) => e.changes.map((c) => c.t).join('')), [PASTED], 'exactly one paste from outside, with that text')
    const internal = edits.filter((e) => e.cause.kind === 'paste.internal')
    assert.deepEqual(internal.map((e) => e.changes.map((c) => c.t).join('')), ['def double(n):'], 'the copy inside the workspace is a paste from inside')
    if (!noRunner) assert(rec.events.find((e) => e.type === 'run.end' && e.passed === 1), 'the test run is in the record')
    const meta = rec.events.filter((e) => e.type === 'meta').map((e) => e.info.kind)
    assert(!meta.includes('capture-degraded') && !meta.includes('capture-integrity'), `capture stayed whole (${meta.join(', ')})`)
    ok(`record: ${rec.events.length} events; labels ${[...new Set(kinds)].join(', ')}; no unknown; one outside paste, one inside paste${noRunner ? '' : '; test run kept'}`)
    assert.deepEqual(pageErrors, [], 'no page errors')
    ok('no page errors')
  } catch (error) {
    failures.push(`${name}: ${step}: ${error.message.split('\n')[0]}`)
    steps.push({ step, ok: false, error: error.message.split('\n').slice(0, 4).join(' ') })
    console.log(`  FAIL ${step}: ${error.stack?.split('\n').slice(0, 6).join('\n       ')}`)
    for (const [i, p] of context.pages().entries()) {
      const file = join(tmpdir(), `xb-${name}-failure-${i}.png`)
      await p.screenshot({ path: file }).catch(() => {})
      console.log(`       screenshot: ${file} (${p.url()})`)
    }
    if (pageErrors.length) console.log(`       page errors: ${pageErrors.join(' | ')}`)
  } finally {
    await context.close().catch(() => {})
    rmSync(profile, { recursive: true, force: true })
  }

  // A course page that frames the assignment link itself (a fresh browser, never signed in at the
  // top level). Reported, not asserted: the entry page and the server decide most of this.
  try {
    const browser = await type.launch(launchOpts)
    const ctx = await browser.newContext()
    const host = await ctx.newPage()
    host.on('dialog', (d) => void d.accept())
    const token = await newAssignment(`Cross-browser framed ${name}`)
    const starts = []
    host.on('response', (r) => { if (/\/api\/code\/entry\/[^/]+\/start/.test(r.url())) starts.push(r.status()) })
    await host.goto(`${OTHER}/api/health`)
    await host.evaluate((src) => { document.body.innerHTML = `<iframe id="f" src="${src}" style="width:1200px;height:760px"></iframe>` }, `${BASE}/c/${token}`)
    const frame = host.frameLocator('#f')
    // Inside another site's frame the entry page starts nothing: it says to open the link in its own tab (CodeEntry.tsx).
    await frame.getByText('This assignment needs its own browser tab').waitFor({ timeout: 30_000 })
    await host.waitForTimeout(1000)
    const inner = host.frames().find((f) => f.url().startsWith(BASE))
    const where = inner ? new URL(inner.url()).pathname + new URL(inner.url()).search : '(no frame)'
    const gate = await frame.getByText(/needs its own browser tab|Open this assignment in its own tab/).count()
    const text = (await frame.locator('body').textContent().catch(() => '') ?? '').replace(/\s+/g, ' ').slice(0, 160)
    const cookie = (await ctx.cookies(BASE)).some((c) => c.name === 'asu_uid')
    let newTab = '(not tried)'
    if (inner && inner.url().includes('/ide/')) {
      const tab = await ctx.newPage()
      tab.on('dialog', (d) => void d.accept())
      await tab.goto(inner.url())
      await tab.waitForFunction(() => document.documentElement.dataset.ideReady === 'true' || document.documentElement.dataset.ideGate || /signed out|not available/i.test(document.body.innerText), null, { timeout: 60_000 }).catch(() => {})
      newTab = await tab.evaluate(() => document.documentElement.dataset.ideReady === 'true' ? 'workspace ready' : (document.querySelector('.dt-cover-title, .dt-gate h1')?.textContent ?? document.body.innerText.slice(0, 80)))
    }
    note(`course page frames the link: start replied ${starts.join(',') || 'never'}; sign-in cookie ${cookie ? 'kept' : 'not kept'}; frame at ${where}; ${gate ? 'frame shows "open in its own tab"' : `frame shows: ${text}`}; that link in a new tab: ${newTab}`)
    await browser.close()
  } catch (error) {
    note(`framed entry check could not run: ${error.message.split('\n')[0]}`)
  }

  // A private window: does the browser still keep a backup copy, and does the page say so if not?
  try {
    const browser = await type.launch(launchOpts)
    const ctx = await browser.newContext()
    const p = await ctx.newPage()
    p.on('dialog', (d) => void d.accept())
    const token = await newAssignment(`Cross-browser private ${name}`)
    await p.goto(`${BASE}/c/${token}`)
    await p.getByLabel('Your full name').fill(`XB private ${name}`)
    await p.getByRole('button', { name: 'Open the workspace' }).click()
    await waitReady(p)
    const warned = await p.getByText('not keeping a backup copy').count()
    const durable = await p.evaluate(() => new Promise((resolve) => {
      try {
        const r = indexedDB.open('xb-probe')
        r.onsuccess = () => resolve(true)
        r.onerror = () => resolve(false)
      } catch { resolve(false) }
    }))
    note(`private context: IndexedDB ${durable ? 'works' : 'unavailable'}; "not keeping a backup copy" notice ${warned ? 'shown' : 'not shown'}`)
    if (!durable && !warned) { failures.push(`${name}: private context without IndexedDB and no warning`); console.log('  FAIL no warning without IndexedDB') }
    await browser.close()
  } catch (error) {
    note(`private context check could not run: ${error.message.split('\n')[0]}`)
  }
}

try {
  for (const name of BROWSERS) {
    console.log(`\n# ${name}`)
    await runBrowser(name)
  }
} finally {
  await instructor.dispose()
  stopServer()
}
const ran = BROWSERS.length - notRun.length
if (notRun.length) console.log(`\nNot run (the browser could not be started): ${notRun.length} of ${BROWSERS.length}\n  ${notRun.join('\n  ')}`)
console.log(failures.length ? `\n${failures.length} failure(s):\n  ${failures.join('\n  ')}\nserver log (tail):\n${serverLog.join('').slice(-1200)}` : ran ? `\nAll cross-browser workspace steps passed in the ${ran} browser${ran === 1 ? '' : 's'} that ran.` : '\nNo browser could be started, so nothing was checked.')
process.exit(failures.length || !ran ? 1 : 0)
