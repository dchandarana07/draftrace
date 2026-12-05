/**
 * End to end, in real Chrome, against the real Express server and database:
 * an instructor publishes a coding assignment through the API, a student
 * opens the link, works in the workspace (/ide/?attempt=…), and submits; the
 * record shows what happened.
 *
 * Prerequisites (built bundles; the server serves them):
 *   (cd ide && npm run build)          ide/dist     the workspace page (production build, no test bridge)
 *   (cd runner && npm run build)       runner/dist  the sandboxed runner (or keep an existing build)
 *   npx vite build                     dist         the app (entry page /c/:token and the record page)
 * Then:
 *   node test/code-workspace-browser.mjs
 *
 * The test starts its own server (`tsx server/index.ts`) on CODE_E2E_PORT (default 3108)
 * with the database from .env (DATABASE_URL, the migrated dev database) unless
 * CODE_E2E_DATABASE_URL is set, and stops it at the end.
 *
 *   CHROME_PATH=/path/to/chrome     use this binary instead of the installed Chrome
 *   CODE_E2E_HEADED=1               show the browser
 *   CODE_E2E_SHOTS=dir              save screenshots of each stage there
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHmac, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { config as loadEnv } from 'dotenv'
import { chromium } from 'playwright-core'
import pg from 'pg'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const PORT = Number(process.env.CODE_E2E_PORT ?? 3108)
const BASE = `http://localhost:${PORT}`
/** A second origin for "copied from another site". */
const OTHER = `http://127.0.0.1:${PORT}`
const SHOTS = process.env.CODE_E2E_SHOTS
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control'

for (const need of ['ide/dist/index.html', 'runner/dist/runner.html', 'dist/index.html']) {
  if (!existsSync(join(ROOT, need))) throw new Error(`Missing ${need}: build it first (see the comment at the top of this file).`)
}
const ideAssets = readdirSync(join(ROOT, 'ide/dist/assets')).filter((f) => f.endsWith('.js'))
for (const f of ideAssets) {
  const text = readFileSync(join(ROOT, 'ide/dist/assets', f), 'utf8')
  assert(!/drafttraceIde\b/.test(text) && !text.includes('installTestBridge'), `ide/dist/assets/${f} contains the test bridge`)
}

/* ───────────── server ───────────── */

const env = { ...process.env }
loadEnv({ path: join(ROOT, '.env'), processEnv: env, quiet: true })
if (process.env.CODE_E2E_DATABASE_URL) env.DATABASE_URL = process.env.CODE_E2E_DATABASE_URL
// Course launches (step 15) are signed here with a key made for this run, and
// nothing may reach a real Canvas: no Canvas REST for this server. OTHER plays
// the LMS that frames the tool.
const LTI = { key: `e2e-${randomBytes(4).toString('hex')}`, secret: randomBytes(24).toString('base64url'), url: `${BASE}/api/lti/launch` }
Object.assign(env, {
  LTI_CONSUMER_KEY: LTI.key, LTI_SHARED_SECRET: LTI.secret, LTI_LAUNCH_URL: LTI.url, LTI_APP_BASE: '',
  CANVAS_BASE_URL: '', CANVAS_API_TOKEN: '', CANVAS_COURSE_ID: '', LTI_FRAME_ANCESTORS: OTHER,
  // This server lets staff delete coding records (step 16). Step 20 starts a second server with
  // the setting off, as it is by default.
  CODE_DELETION_ENABLED: '1',
})
if (!env.DATABASE_URL) throw new Error('DATABASE_URL is not set (.env or CODE_E2E_DATABASE_URL).')
const serverLog = []
const server = spawn(join(ROOT, 'node_modules/.bin/tsx'), [join(ROOT, 'server/index.ts')], {
  cwd: ROOT,
  env: { ...env, PORT: String(PORT), NODE_ENV: 'development', DISABLE_SWEEPER: '1' },
  stdio: ['ignore', 'pipe', 'pipe'],
})
server.stdout.on('data', (d) => serverLog.push(String(d)))
server.stderr.on('data', (d) => serverLog.push(String(d)))
const stopServer = () => { try { server.kill('SIGTERM') } catch { /* gone */ } }
process.on('exit', stopServer)

async function waitForServer() {
  for (let i = 0; i < 120; i++) {
    if (server.exitCode !== null) throw new Error(`server exited:\n${serverLog.join('').slice(-2000)}`)
    try { if ((await fetch(`${BASE}/api/health`)).ok) return } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 500))
  }
  throw new Error('server did not start')
}

/* ───────────── harness ───────────── */

let step = ''
const log = (s) => console.log(`  ok  ${s}`)
let page
async function shot(name, p = page) {
  if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await p.screenshot({ path: join(SHOTS, `${name}.png`) }) }
}

const STARTER = {
  'main.py': 'def shout(text):\n    pass\n\n\nname = input("Name: ")\nprint("Hello, " + shout(name))\n',
  'notes.txt': 'Write shout(text) so it returns the text in capitals with "!" at the end.\n',
}
const PASTED = '# Adapted from the week 2 notes on input()'
const REFLECTION = 'I wrote shout myself and took the comment from the course notes.'

const browser = await chromium.launch({
  ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }),
  headless: process.env.CODE_E2E_HEADED !== '1',
})
let failed = false
try {
  step = 'start the server'
  await waitForServer()
  log(`server on ${BASE}`)

  /* ── 1. instructor creates and publishes an assignment through the API ── */
  step = 'instructor creates the assignment'
  const instructor = await browser.newContext()
  const handle = `e2e-instr-${Date.now().toString(36)}`
  assert.equal((await instructor.request.get(`${BASE}/api/auth/dev-login?handle=${handle}&role=instructor&redirect=/api/auth/me`)).status(), 200)
  const created = await instructor.request.post(`${BASE}/api/code/assignments`, { data: {
    title: 'Shout a greeting',
    instructions: 'Finish shout(text): it returns the text in capitals followed by "!".\nRun the program and type a name to try it.',
    language: 'python', entry: 'main.py', starter: STARTER,
    tests: [
      { name: 'A short name', stdin: 'ada\n', expected: 'Name: Hello, ADA!\n' },
      { name: 'Two letters', stdin: 'Bo\n', expected: 'Name: Hello, BO!' },
      { name: 'Hidden case', stdin: 'x\n', expected: 'Name: Hello, X!', hidden: true },
      // Fails on purpose: the instructor's run must show what it expected and what was printed.
      { name: 'Hidden lower', stdin: 'q\n', expected: 'Name: Hello, q!', hidden: true },
    ],
    settings: { runSeconds: 8, reflection: true }, timeLimitMin: 45, published: true,
  } })
  assert.equal(created.status(), 200, await created.text())
  const { assignment } = await created.json()
  const token = assignment.entryToken
  log(`assignment published (${assignment.id})`)

  /* ── 1b. a one-minute timed attempt, started now and checked at the end ── */
  step = 'timed attempt starts'
  const timedRes = await instructor.request.post(`${BASE}/api/code/assignments`, { data: {
    title: 'One minute', language: 'python', entry: 'main.py', starter: { 'main.py': 'print("hi")\n' },
    settings: { reflection: true }, timeLimitMin: 1, published: true,
  } })
  assert.equal(timedRes.status(), 200)
  const timedToken = (await timedRes.json()).assignment.entryToken
  const timedCtx = await browser.newContext({ viewport: { width: 1280, height: 760 } })
  const timed = await timedCtx.newPage()
  timed.on('dialog', (d) => void d.accept())
  await timed.goto(`${BASE}/c/${timedToken}`)
  await timed.getByLabel('Your full name').fill('Grace Hopper')
  await timed.getByRole('button', { name: 'Open the workspace' }).click()
  await timed.waitForURL(/\/ide\/\?attempt=/)
  const timedAttempt = new URL(timed.url()).searchParams.get('attempt')
  await waitReady(timed)
  await timed.getByRole('dialog').getByRole('button', { name: 'Start' }).click()
  assert.match(await timed.locator('.dt-time > [aria-hidden]').textContent(), /^(1:00|0:[0-5]\d) left$/)
  await timed.locator('.view-line', { hasText: 'print' }).click()
  await timed.keyboard.press('End')
  await timed.keyboard.type('\n# last line before time ran out', { delay: 10 })
  const timedStarted = Date.now()
  log('a one-minute timed attempt is running alongside')

  /* ── 1c. another one-minute attempt: Submit pressed seconds before the limit, its answer comes after it ── */
  step = 'submit at the limit starts'
  const bellRes = await instructor.request.post(`${BASE}/api/code/assignments`, { data: {
    title: 'Submit at the limit', language: 'python', entry: 'main.py', starter: { 'main.py': 'print("bell")\n' },
    settings: {}, timeLimitMin: 1, published: true,
  } })
  assert.equal(bellRes.status(), 200)
  const bellToken = (await bellRes.json()).assignment.entryToken
  const bellCtx = await browser.newContext({ viewport: { width: 1280, height: 760 } })
  const bell = await bellCtx.newPage()
  bell.on('dialog', (d) => void d.accept())
  await bell.goto(`${BASE}/c/${bellToken}`)
  await bell.getByLabel('Your full name').fill('Katherine Johnson')
  await bell.getByRole('button', { name: 'Open the workspace' }).click()
  await bell.waitForURL(/\/ide\/\?attempt=/)
  const bellAttempt = new URL(bell.url()).searchParams.get('attempt')
  await waitReady(bell)
  await bell.getByRole('dialog').getByRole('button', { name: 'Start' }).click()
  await bell.locator('.view-line', { hasText: 'print' }).click()
  await bell.keyboard.press('End')
  await bell.keyboard.type('\n# done before the limit', { delay: 10 })
  // The server and this test share a clock (same machine).
  const bellEnds = Date.parse((await (await bell.request.get(`${BASE}/api/code/attempts/${bellAttempt}`)).json()).attempt.deadlineAt)
  const bellSubmits = []
  // Runs beside the steps below; checked with the other timed attempt.
  const bellDone = (async () => {
    await bell.route('**/api/code/attempts/*/submit', async (route) => {
      bellSubmits.push(route.request().postDataJSON())
      // The server gets it at once; its answer reaches the page four seconds after the time limit.
      const response = await route.fetch()
      await new Promise((r) => setTimeout(r, Math.max(0, bellEnds + 4_000 - Date.now())))
      await route.fulfill({ response })
    })
    await waitSaved(bell)
    await new Promise((r) => setTimeout(r, Math.max(0, bellEnds - 6_000 - Date.now())))
    assert(Date.now() < bellEnds - 2_000, 'Submit is pressed before the limit')
    await bell.keyboard.press('F1')
    await bell.keyboard.type('Assignment: Submit', { delay: 5 })
    await bell.keyboard.press('Enter')
    await bell.getByRole('dialog', { name: 'Submit your work?' }).getByRole('button', { name: 'Submit' }).click()
    await bell.getByRole('alertdialog').getByText('Submitted', { exact: true }).waitFor({ timeout: 40_000 })
    return await bell.getByRole('alertdialog').textContent()
  })()
  bellDone.catch(() => undefined)
  log('a third one-minute attempt is running alongside, to be submitted just before its limit')

  /* ── 2. student opens the link and lands in the workspace ── */
  step = 'student opens the link'
  const student = await browser.newContext({ viewport: { width: 1366, height: 820 } })
  for (const origin of [BASE, OTHER]) await student.grantPermissions(['clipboard-read', 'clipboard-write'], { origin })
  page = await student.newPage()
  page.setDefaultTimeout(30_000)
  const pageErrors = []
  const watch = (p) => {
    p.on('pageerror', (e) => pageErrors.push(e.message))
    // Leaving or reloading always asks (the workbench locks window.confirmBeforeClose); a student would answer "Leave".
    p.on('dialog', (d) => void d.accept())
  }
  watch(page)
  await page.goto(`${BASE}/c/${token}`)
  // Timed: the instructions wait for the start, and the page says so instead of showing them.
  await page.getByLabel('Your full name').waitFor()
  const entryText = await page.locator('main').textContent()
  assert.match(entryText, /This assignment is timed\. Its instructions appear in the workspace when you start, and the timer starts then/)
  assert(!entryText.includes('Finish shout(text)'), 'timed instructions are not on the entry page')
  // The data notice for coding assignments, above the start button: all four parts, the readers and the browser copy.
  const notice = page.getByTestId('code-data-notice')
  const noticeText = await notice.textContent()
  for (const h of ['What is recorded', 'How it is used', 'Who can see it', 'How long it is kept']) assert(noticeText.includes(h), `notice has "${h}"`)
  assert.match(noticeText, /teaching assistants of its course/)
  assert.match(noticeText, /site administrator/)
  assert.match(noticeText, /came from the same browser/)
  assert.match(noticeText, /kept in this browser/)
  assert.match(noticeText, /not scores or verdicts/)
  assert(!/You and your instructor see the same record/.test(entryText), 'the old one-reader line is gone')
  assert.equal(await page.locator('#code-notice-ack').textContent(), 'Starting confirms you have read the notice above.')
  const noticeBox = await notice.boundingBox()
  const startBox = await page.getByRole('button', { name: 'Open the workspace' }).boundingBox()
  assert(noticeBox && startBox && noticeBox.y < startBox.y, 'the notice is above the start button')
  await page.getByLabel('Your full name').fill('Ada Lovelace')
  const startSent = page.waitForRequest((r) => r.url().endsWith(`/api/code/entry/${token}/start`) && r.method() === 'POST')
  await page.getByRole('button', { name: 'Open the workspace' }).click()
  assert.equal(JSON.parse((await startSent).postData() ?? '{}').noticeVersion, 3, 'the start request says which notice was shown (version 3: deletion on)')
  await page.waitForURL(/\/ide\/\?attempt=[0-9a-f-]{36}$/)
  const attemptId = new URL(page.url()).searchParams.get('attempt')
  await waitReady(page)
  const bar = page.getByRole('banner')
  assert.match(await bar.textContent(), /Shout a greeting/)
  assert.match(await bar.textContent(), /Ada Lovelace/)
  assert.match(await page.locator('.dt-time > [aria-hidden]').textContent(), /^(45|44) min left$/)
  // First visit: the instructions open; they name the visible tests and never the hidden one.
  const intro = page.getByRole('dialog', { name: 'Shout a greeting' })
  await intro.waitFor()
  assert.match(await intro.textContent(), /A short name/)
  assert(!(await intro.textContent()).includes('Hidden case'), 'hidden test not shown')
  await shot('1-instructions')
  await intro.getByRole('button', { name: 'Start' }).click()
  await waitSaved(page)
  log('student entered a name and the workspace opened on the starter files')

  /* ── 3. real keystrokes ── */
  step = 'type in the editor'
  await page.locator('.view-line', { hasText: 'pass' }).click()
  await page.keyboard.press('End')
  for (let i = 0; i < 4; i++) await page.keyboard.press('Backspace')
  await page.keyboard.type('return text.upper() + "!"', { delay: 25 })
  await expectEditor(page, '    return text.upper() + "!"')
  log('typed the function body key by key')

  /* ── 4. paste from another site, and say where it came from ── */
  step = 'paste from outside'
  const other = await student.newPage()
  watch(other)
  await other.goto(`${OTHER}/api/health`)
  await other.evaluate((text) => {
    document.body.innerHTML = '<textarea id="src" style="width:400px;height:60px"></textarea>'
    const t = document.getElementById('src')
    t.value = text
    t.focus()
    t.select()
  }, PASTED)
  await other.keyboard.press(`${MOD}+c`)
  await other.close()
  await page.bringToFront()
  await page.locator('.view-line', { hasText: 'print("Hello, "' }).click()
  await page.keyboard.press('End')
  await page.keyboard.press('Enter')
  await page.keyboard.press(`${MOD}+v`)
  await expectEditor(page, PASTED)
  const noteToast = page.getByRole('region', { name: 'Note about a paste' })
  await noteToast.waitFor()
  // Counted as the record counts it: no spaces (the record page says the same number).
  assert.match(await noteToast.textContent(), new RegExp(`You pasted ${PASTED.replace(/\s/g, '').length} characters \\(not counting spaces\\) from outside the workspace into main.py`))
  // The note never takes the focus from the editor.
  assert(await page.evaluate(() => !!document.activeElement?.closest('.monaco-editor')), 'focus stays in the editor')
  await shot('2-paste-note')
  await noteToast.getByRole('radio', { name: 'Course material' }).click()
  await noteToast.getByLabel('Details (optional)').fill('Week 2 slides')
  await noteToast.getByRole('button', { name: 'Save note' }).click()
  await noteToast.waitFor({ state: 'detached' })
  await waitSaved(page)
  log('pasted text copied on another site and added a note about it')

  /* ── 4b. text copied from the instructions: the workspace notes where it came from ── */
  step = 'paste from the instructions'
  await page.getByRole('button', { name: 'Instructions' }).click()
  const instr = page.getByRole('dialog', { name: 'Shout a greeting' })
  await instr.waitFor()
  await instr.locator('.dt-instructions').evaluate((el) => {
    const text = el.firstChild
    const at = text.textContent.indexOf('Run the program')
    const range = document.createRange()
    range.setStart(text, at)
    range.setEnd(text, text.textContent.length)
    getSelection().removeAllRanges()
    getSelection().addRange(range)
  })
  await page.keyboard.press(`${MOD}+c`)
  await page.keyboard.press('Escape')
  await page.locator('.view-line', { hasText: PASTED }).click()
  await page.keyboard.press('End')
  await page.keyboard.press('Enter')
  await page.keyboard.type('# ', { delay: 15 })
  await page.keyboard.press(`${MOD}+v`)
  await expectEditor(page, '# Run the program and type a name to try it.')
  await page.waitForTimeout(500)
  assert.equal(await page.getByRole('region', { name: 'Note about a paste' }).count(), 0, 'no question about text the workspace saw being copied')
  await waitSaved(page)
  log('copied a line from the instructions and pasted it: the workspace noted that itself, no question asked')

  /* ── 5. run the program and answer its input ── */
  step = 'run with input'
  await page.getByRole('button', { name: 'Run', exact: true }).click()
  await page.locator('.dt-run-status', { hasText: 'Waiting for input in the terminal' }).waitFor({ timeout: 90_000 })
  // The terminal has the keyboard now.
  await page.waitForFunction(() => !!document.activeElement?.closest('.terminal'))
  await page.keyboard.type('Ada')
  await page.keyboard.press('Enter')
  await page.locator('.dt-run-status', { hasText: /^Finished/ }).waitFor()
  await shot('3-run')
  log('ran main.py, typed a name into the terminal, it finished')

  /* ── 6. run the visible tests ── */
  step = 'run tests'
  await page.getByRole('button', { name: 'Run tests' }).click()
  await page.locator('.dt-run-status', { hasText: 'Tests: 2 of 2 passed.' }).waitFor({ timeout: 60_000 })
  await waitSaved(page)
  log('ran the two visible tests: both passed')

  /* ── 6b. a file name the workspace cannot keep: refused at once, and the student is told why ── */
  step = 'refused file name'
  await page.locator('.explorer-folders-view').hover()
  await page.locator('.action-label[aria-label^="New File"]:visible').first().click()
  await page.locator('.explorer-folders-view .monaco-inputbox input').fill('my notes!.py')
  await page.locator('.explorer-folders-view .monaco-inputbox input').press('Enter')
  const refusal = page.locator('.dt-limit-notice[role=alert]')
  await refusal.getByText(/That name cannot be used here\. Names may use letters, digits, spaces/).waitFor({ timeout: 10_000 })
  await shot('3b-name-refused')
  await page.keyboard.press('Escape')
  await refusal.getByRole('button', { name: 'Close' }).click()
  await waitSaved(page)
  assert.equal(await page.locator('.dt-cover').count(), 0, 'recording did not stop')
  log('a new file named "my notes!.py" was refused in the workspace with the reason shown; recording carried on')

  /* ── 7. reload with work that has not reached the server ── */
  step = 'reload with unsent work'
  await page.route('**/api/code/attempts/*/events', (route) => route.abort('internetdisconnected'))
  // A slow computer: this page hears of each finished write to its store late (on a slow CI
  // runner the store fell behind the typing, and the reload lost the last keys typed).
  await page.evaluate(() => {
    const d = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, 'oncomplete')
    Object.defineProperty(IDBTransaction.prototype, 'oncomplete', {
      configurable: true,
      get() { return d.get.call(this) },
      set(fn) { d.set.call(this, fn ? function (ev) { setTimeout(() => fn.call(this, ev), 300) } : fn) },
    })
  })
  await page.locator('.view-line', { hasText: PASTED }).click()
  await page.keyboard.press('End')
  await page.keyboard.press('Enter')
  await page.keyboard.type('# kept across a reload', { delay: 15 })
  await page.locator('.dt-save', { hasText: 'Offline' }).waitFor()
  await page.reload({ waitUntil: 'commit' })
  // The new page finds the unsent changes on this computer and keeps trying to deliver them.
  await page.getByText('Changes from your last visit are safe on this computer').waitFor()
  await shot('4-reload-offline')
  await page.unroute('**/api/code/attempts/*/events')
  await waitReady(page)
  await waitSaved(page)
  await expectEditor(page, '# kept across a reload')
  log('reloaded while saving was blocked and the store was slow: the changes came back from this computer and reached the server')

  /* ── 7b. the reload drops writes the store had not finished: the page kept them as it closed ── */
  step = 'reload with unfinished writes'
  await page.route('**/api/code/attempts/*/events', (route) => route.abort('internetdisconnected'))
  // Every write of an event to the store from here on is lost, as an unfinished one is when the page goes away.
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function (...args) {
      const req = put.apply(this, args)
      if (args[0]?.event) this.transaction.abort()
      return req
    }
  })
  await page.locator('.view-line', { hasText: '# kept across a reload' }).click()
  await page.keyboard.press('End')
  await page.keyboard.press('Enter')
  await page.keyboard.type('# typed as the page closed', { delay: 15 })
  await page.locator('.dt-save', { hasText: 'Offline' }).waitFor()
  await page.reload({ waitUntil: 'commit' })
  await page.getByText('Changes from your last visit are safe on this computer').waitFor()
  await page.unroute('**/api/code/attempts/*/events')
  await waitReady(page)
  await waitSaved(page)
  await expectEditor(page, '# typed as the page closed')
  assert.equal(await page.locator('.monaco-editor .view-line', { hasText: '# typed as the page closed' }).count(), 1, 'the kept line arrives once')
  log('reloaded when the store had lost the last writes: the page had kept them as it closed, and they reached the server once')

  /* ── 8. the network drops and returns ── */
  step = 'offline and back'
  await student.setOffline(true)
  await page.locator('.view-line', { hasText: '# kept across a reload' }).click()
  await page.keyboard.press('End')
  await page.keyboard.type(' (offline)', { delay: 15 })
  await page.locator('.dt-save', { hasText: 'Offline · kept on this computer' }).waitFor()
  await page.getByText('Can’t reach the server. Keep working').waitFor()
  await shot('5-offline')
  await student.setOffline(false)
  await waitSaved(page, 45_000)
  assert.equal(await page.getByText('Can’t reach the server. Keep working').count(), 0, 'notice gone')
  log('went offline, kept typing, came back: everything saved')

  step = 'signed out and back'
  const cookies = await student.cookies()
  await student.clearCookies()
  await page.keyboard.type(' (signed out)', { delay: 15 })
  await page.locator('.dt-save', { hasText: 'Signed out' }).waitFor()
  await student.addCookies(cookies)
  await waitSaved(page, 45_000)
  await expectEditor(page, '(offline) (signed out)')
  log('lost the sign-in cookie mid-work: told so, kept the changes, saved them once signed in again')

  step = 'another device takes over'
  // What a claim from another computer does: the server makes it the writer.
  assert.equal((await student.request.post(`${BASE}/api/code/attempts/${attemptId}/claim`, { data: { previous: null } })).status(), 200)
  await page.keyboard.type('!', { delay: 15 })
  const elsewhere = page.getByRole('alertdialog')
  await elsewhere.getByText('This attempt is open in another window').waitFor()
  assert(await page.locator('#workbench').evaluate((el) => el.inert), 'no more input once another window has the attempt')
  await shot('5b-elsewhere')
  await elsewhere.getByRole('button', { name: 'Use this window instead' }).click()
  await waitReady(page)
  // The key typed after the other window took over is not added to the record, and the student is told.
  await page.getByText('1 change from an earlier visit could not be added').waitFor()
  await waitSaved(page)
  await expectEditor(page, '(offline) (signed out)')
  log('another window claimed the attempt: this one stopped, then took it back with nothing lost but the one key typed after')

  /* ── 9. a second tab takes over; the first steps back ── */
  step = 'second tab'
  // Two more tabs at the same instant (a restored browser session does this): exactly one ends up working.
  const [tabB, tabC] = [await student.newPage(), await student.newPage()]
  for (const t of [tabB, tabC]) { watch(t); t.setDefaultTimeout(30_000) }
  await Promise.all([tabB.goto(`${BASE}/ide/?attempt=${attemptId}`), tabC.goto(`${BASE}/ide/?attempt=${attemptId}`)])
  await page.getByRole('alertdialog').getByText('This attempt is open in another tab').waitFor()
  assert(await page.locator('#workbench').evaluate((el) => el.inert), 'first tab no longer takes input')
  const winner = await Promise.race([
    tabB.waitForFunction(() => document.documentElement.dataset.ideReady === 'true', null, { timeout: 120_000 }).then(() => tabB),
    tabC.waitForFunction(() => document.documentElement.dataset.ideReady === 'true', null, { timeout: 120_000 }).then(() => tabC),
  ])
  const loser = winner === tabB ? tabC : tabB
  await loser.getByRole('alertdialog').getByText('This attempt is open in another tab').waitFor()
  await loser.getByRole('button', { name: 'Use this tab instead' }).waitFor()
  await new Promise((r) => setTimeout(r, 1500))
  assert.notEqual(await winner.evaluate(() => document.documentElement.dataset.ideReady), undefined)
  assert.equal(await winner.locator('.dt-cover').count(), 0, 'the working tab is not covered')
  await loser.close()
  const second = winner
  await waitSaved(second)
  await expectEditor(second, '# kept across a reload (offline)')
  await second.locator('.view-line', { hasText: 'shout(name))' }).click()
  await second.keyboard.press(`${MOD}+End`)
  await second.keyboard.type('# from the second tab', { delay: 15 })
  await waitSaved(second)
  await shot('6-first-tab-yielded')
  log('opened two more tabs at once: exactly one works, the others stepped back with a way to come back')

  /* ── 10. submit with a reflection ── */
  step = 'submit'
  // From the keyboard: the command palette has the bar's actions.
  await second.keyboard.press('F1')
  await second.keyboard.type('Assignment: Submit', { delay: 10 })
  await second.keyboard.press('Enter')
  const dialog = second.getByRole('dialog', { name: 'Submit your work?' })
  await dialog.waitFor()
  const submitButton = dialog.getByRole('button', { name: 'Submit' })
  assert(await submitButton.isDisabled(), 'reflection required before submitting')
  await dialog.getByLabel('Reflection').fill(REFLECTION)
  await submitButton.click()
  await second.getByRole('alertdialog').getByText('Submitted', { exact: true }).waitFor()
  await shot('7-submitted', second)
  log('submitted with a reflection')

  step = 'the first tab after submit'
  await page.getByRole('button', { name: 'Use this tab instead' }).click()
  await page.getByRole('alertdialog').getByText('This attempt is submitted').waitFor()
  log('the first tab, reopened, shows the attempt as submitted')

  step = 'timed attempt submits itself'
  await timed.getByRole('alertdialog').getByText('Submitted', { exact: true }).waitFor({ timeout: Math.max(5_000, 90_000 - (Date.now() - timedStarted)) })
  await shot('7b-timed-submitted', timed)
  const timedRec = await (await timed.request.get(`${BASE}/api/code/attempts/${timedAttempt}/record`)).json()
  assert(timedRec.submission, 'timed attempt sealed')
  assert.equal(timedRec.submission.autoSubmitted, true, 'recorded as submitted when the time ran out')
  assert(timedRec.submission.files['main.py'].includes('# last line before time ran out'))
  // Typing stopped at the limit and what was typed before it was sent then: at most the end of the
  // attempt itself (a stopped run, the last save) reaches the server after it.
  const timedLate = timedRec.late?.afterDeadline
  assert(!timedLate || timedLate.events <= 3, `few events after the limit (${timedLate?.events})`)
  // On a shared computer the work being in is the moment to sign out: the identity cookie outlasts the window.
  assert.match(await timed.getByRole('alertdialog').textContent(), /On a shared computer, sign out of this browser when you are done.*Closing the window does not sign you out\./)
  // Signing out from a page opened again on the submitted attempt (it never opens the local store)
  // still clears what an earlier visit left on this computer: rows in IndexedDB and the copy kept as a page closed.
  await timed.reload()
  await timed.getByRole('alertdialog').getByText('This attempt is submitted').waitFor()
  const leftHere = (id) => new Promise((resolve, reject) => {
    const req = indexedDB.open('drafttrace-code', 1)
    req.onerror = () => reject(req.error)
    req.onsuccess = () => {
      const tx = req.result.transaction('events', 'readonly')
      const get = tx.objectStore('events').getAll(IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]))
      get.onsuccess = () => { req.result.close(); resolve({ rows: get.result.length, spill: localStorage.getItem(`drafttrace-code-unsent:${id}`) }) }
      get.onerror = () => reject(get.error)
    }
  })
  await timed.evaluate((id) => new Promise((resolve, reject) => {
    const event = { seq: 9_999, ts: 1, type: 'attention', state: 'blur' }
    localStorage.setItem(`drafttrace-code-unsent:${id}`, JSON.stringify({ writer: 'an-earlier-page', events: [event] }))
    const req = indexedDB.open('drafttrace-code', 1)
    req.onupgradeneeded = () => { req.result.createObjectStore('events', { keyPath: ['attempt', 'seq'] }); req.result.createObjectStore('meta') }
    req.onerror = () => reject(req.error)
    req.onsuccess = () => {
      const tx = req.result.transaction('events', 'readwrite')
      tx.objectStore('events').put({ attempt: id, seq: event.seq, event })
      tx.oncomplete = () => { req.result.close(); resolve() }
      tx.onerror = () => reject(tx.error)
    }
  }), timedAttempt)
  assert.deepEqual(await timed.evaluate(leftHere, timedAttempt), { rows: 1, spill: JSON.stringify({ writer: 'an-earlier-page', events: [{ seq: 9_999, ts: 1, type: 'attention', state: 'blur' }] }) })
  const timedCover = timed.getByRole('alertdialog')
  await timedCover.getByRole('button', { name: 'Sign out of this browser' }).click()
  await timed.getByRole('alertdialog').getByText('Signed out of this browser').waitFor()
  assert.deepEqual(await timed.evaluate(leftHere, timedAttempt), { rows: 0, spill: null }, 'nothing of the attempt is left on this computer')
  const timedEntry = await timedCtx.newPage()
  await timedEntry.goto(`${BASE}/c/${timedToken}`)
  await timedEntry.getByLabel('Your full name').waitFor()
  assert(!(await timedEntry.locator('main').textContent()).includes('Grace Hopper'), 'after signing out, the next person does not see the name')
  await timedEntry.close()
  log('the timed attempt counted down to zero and submitted itself with everything typed; signing out of the browser leaves no name behind')

  step = 'submit at the limit'
  const bellCover = await bellDone
  // The limit passed while the student's submit waited for its answer: no automatic submit was
  // sent beside it, the page never said time was not up, and the student's submit is the one kept.
  assert.equal(bellSubmits.length, 1, `one submit request (${JSON.stringify(bellSubmits)})`)
  assert.equal(bellSubmits[0].auto, undefined)
  assert.match(bellCover, /Your work is in\./)
  assert(!/Time is not up yet/.test(bellCover))
  const bellRec = await (await bell.request.get(`${BASE}/api/code/attempts/${bellAttempt}/record`)).json()
  assert.equal(bellRec.submission.autoSubmitted, false, 'recorded as the student\'s own submit')
  assert(Date.parse(bellRec.attempt.submittedAt) < bellEnds, 'recorded as submitted before the limit')
  assert(bellRec.submission.files['main.py'].includes('# done before the limit'))
  await bellCtx.close()
  log('Submit pressed seconds before the limit, answered after it: no automatic submit beside it; kept as the student\'s own, on time')

  /* ── 11. the record, as the server holds it ── */
  step = 'record (API)'
  const recRes = await second.request.get(`${BASE}/api/code/attempts/${attemptId}/record`)
  assert.equal(recRes.status(), 200)
  const rec = await recRes.json()
  // Stamped at the start with the notice the entry page showed (code_attempts.notice_*).
  assert.deepEqual(rec.notice, { version: 3, mode: 'acknowledged' })
  assert.equal(rec.canDelete, false, 'the student cannot delete their own record')
  const events = rec.events
  // Typing a name into the running program key by key is not text "entered in one piece".
  assert(!events.some((e) => e.type === 'meta' && e.info.kind === 'program-input'), 'typed program input is not noted as pasted')
  events.forEach((e, i) => assert.equal(e.seq, i + 1, 'events are contiguous'))
  const main = rec.submission.files['main.py']
  for (const want of ['    return text.upper() + "!"', PASTED, '# kept across a reload (offline)', '# from the second tab']) {
    assert(main.includes(want), `final main.py has ${JSON.stringify(want)}`)
  }
  assert.equal(main.split('# typed as the page closed').length, 2, 'the line kept as the page closed is in main.py once')
  assert.equal(rec.submission.reflection, REFLECTION)
  // Typed: every character of the function body arrived by typing (or the editor's closing pair), none by paste.
  const edits = events.filter((e) => e.type === 'edit' && e.file === 'main.py')
  const typed = edits.filter((e) => e.cause.kind === 'type' || e.cause.kind === 'auto').map((e) => e.changes.map((c) => c.t).join('')).join('')
  // One edit per key: the letters arrive in order. Brackets and quotes interleave with the
  // editor's closing pairs and the keys that type over them, so only the words are compared.
  assert(typed.includes('return text.upper'), `typed text recorded as typing (${JSON.stringify(typed.slice(0, 80))})`)
  // Pasted: one external paste edit with exactly that text, and the note points at it.
  const pastes = edits.filter((e) => e.cause.kind === 'paste.external')
  assert.equal(pastes.length, 2, 'two pastes from outside the editor')
  const fromInstructions = events.find((e) => e.type === 'note' && e.ref === pastes[1].seq)
  assert.equal(pastes[1].changes.map((c) => c.t).join(''), 'Run the program and type a name to try it.')
  assert.match(fromInstructions?.text ?? '', /^Noted by the workspace: copied from the assignment instructions/)
  assert.equal(fromInstructions.by, 'workspace', 'the workspace’s own note says the workspace wrote it')
  assert.equal(fromInstructions.fact, 'instructions')
  assert.equal(pastes[0].changes.map((c) => c.t).join(''), PASTED)
  const note = events.find((e) => e.type === 'note' && e.ref === pastes[0].seq)
  assert(note, 'a note about the paste')
  assert.equal(note.kind, 'course-material')
  assert.equal(note.text, 'Week 2 slides')
  assert.equal(note.by, 'student', 'the student’s note says the student wrote it')
  assert(!edits.some((e) => e.cause.kind === 'paste.external' && e.changes.some((c) => c.t.includes('return'))), 'typing never labelled as paste')
  // Runs: the program run with its input and output, and the test run.
  const runs = events.filter((e) => e.type === 'run')
  const program = runs.find((e) => !e.tests)
  const testRun = runs.find((e) => e.tests)
  assert(program && testRun, 'both runs recorded')
  const programEnd = events.find((e) => e.type === 'run.end' && e.runId === program.runId)
  assert.equal(programEnd.status, 'ok')
  const testEnd = events.find((e) => e.type === 'run.end' && e.runId === testRun.runId)
  assert.deepEqual([testEnd.passed, testEnd.failed], [2, 0])
  const programOut = rec.runs.find((r) => r.runId === program.runId)?.output
  assert(programOut, 'program output uploaded')
  assert.equal(programOut.v, 1)
  assert.equal(programOut.stdin, 'Ada')
  assert.match(programOut.stdout.head, /Name: Hello, ADA!/)
  const testOut = rec.runs.find((r) => r.runId === testRun.runId)?.output
  assert.deepEqual(testOut.tests.map((t) => [t.name, t.passed]), [['A short name', true], ['Two letters', true]])
  // What ran is what was recorded: replaying up to the run gives main.py with the typed body.
  log(`record: ${events.length} events in order, typed vs pasted labels right, note linked, runs and output uploaded`)

  /* ── 12. the record page shows it ── */
  step = 'record page'
  await second.getByRole('button', { name: 'View your record' }).click()
  await second.waitForURL(new RegExp(`/c/${token}/record/${attemptId}$`))
  const summary = second.getByRole('img', { name: /Non-space characters by origin/ }).first()
  await summary.waitFor()
  const label = await summary.getAttribute('aria-label')
  assert.match(label, /Typed: \d+/)
  assert.match(label, /Pasted from outside: \d+/)
  const pastedCount = Number(label.match(/Pasted from outside: (\d+)/)[1])
  assert.equal(pastedCount, (PASTED + 'Run the program and type a name to try it.').replace(/\s/g, '').length, 'pasted characters counted exactly')
  await second.getByRole('tab', { name: /Insertions/ }).click()
  await second.getByRole('button', { name: /Pasted from outside.*\d+ characters/ }).first().click()
  const detail = second.getByRole('region', { name: 'Insertion detail' })
  await detail.waitFor()
  assert.match(await detail.textContent(), /Course material/)
  assert.match(await detail.textContent(), /Week 2 slides/)
  await second.getByRole('tab', { name: /Runs/ }).click()
  const panel = second.getByRole('tabpanel')
  await second.getByRole('button', { name: /Ran without an error/ }).click()
  assert.match(await panel.textContent(), /Name: Hello, ADA!/)
  assert.match(await panel.textContent(), /Input\s*Ada/)
  await second.getByRole('button', { name: /Tests: 2 of 2 passed/ }).click()
  assert.match(await panel.textContent(), /A short name/)
  await shot('8-record', second)
  const pastedFact = second.getByRole('region', { name: 'Summary' }).locator('dl > div').filter({ has: second.locator('dt', { hasText: 'Pasted from outside' }) })
  assert.match(await pastedFact.textContent(), /1 with a note from you · 1 noted only by the workspace/)
  // The student has no way to run the tests here, and the page holds nothing about hidden ones.
  assert.equal(await second.getByRole('region', { name: 'Run the tests now in your browser' }).count(), 0)
  assert.equal(await second.locator('iframe').count(), 0, 'no runner frame on the student’s record page')
  const studentPage = await second.content()
  for (const word of ['Hidden case', 'Hidden lower', 'Name: Hello, q!']) assert(!studentPage.includes(word), `student record page does not contain ${word}`)
  log('record page: typed and pasted counted apart, the paste carries its note, the workspace’s note counted apart, runs show input, output and tests')

  /* ── 13. the instructor runs every test, hidden ones included, in their own browser ── */
  step = 'instructor runs the tests now'
  const before = await (await instructor.request.get(`${BASE}/api/code/attempts/${attemptId}/record`)).json()
  assert.equal(before.viewer, 'instructor')
  assert.equal(before.config.tests.length, 4)
  const teacher = await instructor.newPage()
  teacher.setDefaultTimeout(30_000)
  watch(teacher)
  const writes = []
  teacher.on('request', (r) => { if (r.method() !== 'GET' && r.method() !== 'HEAD' && new URL(r.url()).pathname.startsWith('/api/')) writes.push(`${r.method()} ${r.url()}`) })
  await teacher.goto(`${BASE}/instructor/code/${assignment.id}/attempts/${attemptId}`)
  await teacher.getByRole('tab', { name: /Runs/ }).click()
  const runNow = teacher.getByRole('region', { name: 'Run the tests now in your browser' })
  assert.match(await runNow.textContent(), /Runs all 4 tests \(2 hidden from students\) on the submitted files/)
  assert.equal(await teacher.locator('iframe').count(), 0, 'no runner until asked')
  await runNow.getByRole('button', { name: 'Run 4 tests' }).click()
  const frame = teacher.locator('iframe[title="Code runner"]')
  await frame.waitFor({ state: 'attached' })
  assert.equal(await frame.getAttribute('sandbox'), 'allow-scripts', 'student code runs in the sandboxed frame')
  assert.match(await frame.getAttribute('src'), new RegExp(`^${BASE}/code-runner/runner\\.html#`))
  await runNow.getByText(/^Run now in your browser, .*: 3 of 4 passed$/).waitFor({ timeout: 120_000 })
  const results = runNow.getByRole('list', { name: 'Results of the tests run now' }).getByRole('listitem')
  assert.equal(await results.count(), 4)
  assert.match(await results.nth(2).textContent(), /^✓Hidden casepassed hidden from students/)
  const lower = await results.nth(3).textContent()
  assert.match(lower, /^✗Hidden lowerdid not pass hidden from students/)
  assert.match(lower, /ExpectedName: Hello, q!PrintedName: Hello, Q!/)
  // The student's own test run is still listed as the student's browser reported it.
  assert.match(await teacher.getByRole('tabpanel').textContent(), /During the attempt/)
  await shot('9-instructor-run', teacher)
  // Nothing was written: no request changed anything, and the record is as it was.
  assert.deepEqual(writes, [], 'no writes to the server during the instructor run')
  const after = await (await instructor.request.get(`${BASE}/api/code/attempts/${attemptId}/record`)).json()
  for (const k of ['events', 'runs', 'submission', 'files', 'attempt']) assert.deepEqual(after[k], before[k], `record ${k} unchanged`)
  // Leaving the page takes the runner with it.
  await teacher.getByRole('link', { name: 'Attempts' }).click()
  await teacher.waitForURL(/\/instructor\/code\/[^/]+$/)
  await teacher.getByRole('table').waitFor()
  // The record page unmounts a moment after the URL changes on a slow machine; the frame goes with it.
  await teacher.waitForFunction(() => document.querySelectorAll('iframe').length === 0, null, { timeout: 5000 })
    .catch(() => assert.fail('runner frame removed after leaving the record'))
  log('instructor ran all 4 tests (2 hidden) in a sandboxed frame in their own browser: 3 passed, the failing hidden one shows expected and printed, nothing was stored')

  /* ── 13b. code pasted into the program's input, then written to files by the program ── */
  step = 'program writes pasted input'
  const LAUNDER = 'import sys\ndata = sys.stdin.read()\nopen("helper.py", "w").write(data)\nopen("padded.py", "w").write("#" * 200 + "\\n" + data)\nopen("notes.txt", "w").write(data)\n'
  const lRes = await instructor.request.post(`${BASE}/api/code/assignments`, { data: {
    title: 'Files from input', language: 'python', entry: 'main.py', starter: { 'main.py': LAUNDER }, published: true,
  } })
  assert.equal(lRes.status(), 200)
  const lAssignment = (await lRes.json()).assignment
  const lCtx = await browser.newContext({ viewport: { width: 1366, height: 820 } })
  for (const origin of [BASE, OTHER]) await lCtx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin })
  const lp = await lCtx.newPage()
  watch(lp)
  await lp.goto(`${BASE}/c/${lAssignment.entryToken}`)
  await lp.getByLabel('Your full name').fill('Case A')
  await lp.getByRole('button', { name: 'Open the workspace' }).click()
  await lp.waitForURL(/\/ide\/\?attempt=/)
  const lAttempt = new URL(lp.url()).searchParams.get('attempt')
  await waitReady(lp)
  await lp.getByRole('dialog').getByRole('button', { name: 'Start' }).click()
  /** Puts `text` on the clipboard from another site, as text copied outside the workspace. */
  const copyOutside = async (text) => {
    const src = await lCtx.newPage()
    await src.goto(`${OTHER}/api/health`)
    await src.evaluate((t) => { document.body.innerHTML = '<textarea id="src"></textarea>'; const el = document.getElementById('src'); el.value = t; el.focus(); el.select() }, text)
    await src.keyboard.press(`${MOD}+c`)
    await src.close()
    await lp.bringToFront()
  }
  const SOLUTION = 'def solve(xs):\n    seen = set()\n    return [x for x in xs if not (x in seen or seen.add(x))]\n'
  const runWithPaste = async (how) => {
    await lp.getByRole('button', { name: 'Run', exact: true }).click()
    await lp.locator('.dt-run-status', { hasText: 'Waiting for input in the terminal' }).waitFor({ timeout: 90_000 })
    await lp.waitForFunction(() => !!document.activeElement?.closest('.terminal'))
    // The terminal's own paste key: Ctrl+V on Linux is a control character for the program, not a paste.
    if (how === 'keys') await lp.keyboard.press(process.platform === 'linux' ? 'Control+Shift+v' : `${MOD}+v`)
    else {
      await lp.keyboard.press('F1')
      await lp.locator('.quick-input-widget input').fill('>Terminal: Paste into Active Terminal')
      await lp.locator('.quick-input-list .monaco-list-row', { hasText: /Paste into Active Terminal/ }).first().waitFor()
      await lp.keyboard.press('Enter')
      // Focus goes back to the terminal, or to the terminal's question about pasting several lines.
      await lp.waitForFunction(() => !!document.activeElement?.closest('.terminal') || !!document.querySelector('.monaco-dialog-box'))
    }
    // The terminal asks before pasting several lines; the student says Paste (after a pause, as people do).
    const ask = lp.getByRole('button', { name: 'Paste', exact: true })
    if (await ask.waitFor({ timeout: 5_000 }).then(() => true, () => false)) {
      await lp.waitForTimeout(4_000)
      await ask.click()
    }
    await lp.waitForTimeout(400)
    await lp.waitForFunction(() => !!document.activeElement?.closest('.terminal'))
    await lp.keyboard.press('Control+d')
    await lp.locator('.dt-run-status', { hasText: /^Finished/ }).waitFor({ timeout: 60_000 })
    await waitSaved(lp)
  }
  await copyOutside(SOLUTION)
  await runWithPaste('keys')
  /** The record once `n` runs have ended and their files are in it: the status line changes before the last write is saved. */
  const recordAfterRuns = async (n) => {
    let rec
    for (let i = 0; i < 60; i++) {
      rec = await (await lp.request.get(`${BASE}/api/code/attempts/${lAttempt}/record`)).json()
      if (rec.events.filter((e) => e.type === 'run.end').length >= n && rec.events.some((e) => e.type === 'edit' && e.file === 'helper.py')) return rec
      await lp.waitForTimeout(500)
    }
    return rec
  }
  const lRec1 = await recordAfterRuns(1)
  const writesTo = (file) => lRec1.events.filter((e) => e.type === 'edit' && e.file === file)
  assert(writesTo('helper.py').some((e) => e.cause.kind === 'paste.external' && e.cause.detail === 'program input' && e.changes.some((c) => c.t.includes('seen = set()'))), `the program wrote the pasted code: recorded as a paste through its input (helper.py writes: ${JSON.stringify(writesTo('helper.py').map((e) => [e.cause, e.changes.map((c) => c.t.length)]))}; input notes: ${JSON.stringify(lRec1.events.filter((e) => e.type === 'meta' && e.info.kind === 'program-input').map((e) => e.info))}; pastes: ${JSON.stringify(lRec1.events.filter((e) => e.type === 'paste').map((e) => [e.origin ?? e.cause, e.where ?? e.file]))}; runs: ${JSON.stringify(lRec1.events.filter((e) => e.type === 'run' || e.type === 'run.end').map((e) => [e.type, e.status, e.stdinChars]))})`)
  const padded = writesTo('padded.py').map((e) => `${e.cause.kind}${e.cause.detail ? `/${e.cause.detail}` : ''}`)
  assert(padded.includes('system/run') && padded.includes('paste.external/program input'), `padding with the program's own lines keeps the pasted lines pasted (${padded})`)
  assert(writesTo('padded.py').filter((e) => e.cause.kind === 'paste.external').every((e) => !e.changes.some((c) => c.t.includes('####'))), 'the program\'s own line is not labelled pasted')
  const inputNotes = lRec1.events.filter((e) => e.type === 'meta' && e.info.kind === 'program-input')
  assert.equal(inputNotes.length, 1)
  // The terminal's own keybinding runs its paste command; a browser paste event is the other route. Either is a paste.
  assert(['paste', 'command'].includes(inputNotes[0].info.via), `noted as a paste (${inputNotes[0].info.via})`)
  assert.equal(inputNotes[0].info.origin, 'external')
  // The same through the palette command, with notes.txt open in an editor (it takes the write by reloading).
  await lp.locator('.explorer-folders-view').getByText('notes.txt', { exact: true }).click()
  await lp.locator('.view-line', { hasText: 'seen' }).first().waitFor()
  await copyOutside(SOLUTION.replace('solve', 'unique'))
  await runWithPaste('palette')
  const lRec2 = await recordAfterRuns(2)
  const notes2 = lRec2.events.filter((e) => e.type === 'meta' && e.info.kind === 'program-input')
  assert.equal(notes2.length, 2)
  assert.equal(notes2[1].info.via, 'command', 'the terminal paste command is noted as a paste')
  // With notes.txt open, the record holds what the editor shows. Either the editor took the program's write
  // (by reloading the file), and then the new text carries the paste label, or it did not, and the record
  // keeps the text the student sees: never the pasted text under another label.
  await lp.waitForTimeout(2_000)
  const lRec2b = await (await lp.request.get(`${BASE}/api/code/attempts/${lAttempt}/record`)).json()
  const shown = (await lp.locator('.editor-instance .view-line').allTextContents()).join('\n').replace(/\u00a0/g, ' ')
  const notesEdits = lRec2b.events.filter((e) => e.type === 'edit' && e.file === 'notes.txt')
  const tookWrite = lRec2b.files['notes.txt'].includes('unique')
  assert.equal(shown.includes('unique'), tookWrite, 'the record holds what the open editor shows')
  if (tookWrite) assert(notesEdits.slice(1).every((e) => e.cause.kind === 'paste.external' || e.cause.kind === 'paste.internal'), `the reload keeps the paste label ${JSON.stringify(notesEdits.map((e) => e.cause))}`)
  log(`notes.txt open in an editor: ${tookWrite ? 'the editor reloaded the program\'s write, labelled as the paste' : 'the editor kept its text, and so did the record'}`)
  // The roster cannot say nothing came from outside.
  await teacher.goto(`${BASE}/instructor/code/${lAssignment.id}`)
  const caseRow = teacher.getByRole('table').getByRole('row').filter({ hasText: 'Case A' })
  await caseRow.waitFor()
  await teacher.waitForFunction(() => /into the program’s input/.test(document.querySelector('table')?.textContent ?? ''), null, { timeout: 30_000 }).catch(() => {})
  const caseText = await caseRow.textContent()
  assert.match(caseText, /pastes? into the program’s input/, `roster row: ${caseText}`)
  assert(!/Case A\S*\s*In progress.{0,40}none/.test(caseText), 'the paste column does not say none')
  await shot('11b-roster-program-input', teacher)
  await teacher.goto(`${BASE}/instructor/code/${assignment.id}`)
  await teacher.getByRole('table').waitFor()
  await lCtx.close()
  log('code pasted into a running program, written to files by it: recorded as a paste through its input (by key and by the palette, into a closed and an open file); padding stays the program\'s; the roster counts the pastes')

  /* ── 14. the same typed name from another browser: a second attempt, shown as such ── */
  step = 'same name again'
  // The entry page for a name this browser already carries: shown, not edited (a different
  // typed name would start a new identity); and for a signed-in account, read-only.
  const adaEntry = await student.newPage()
  watch(adaEntry)
  await adaEntry.goto(`${BASE}/c/${timedToken}`)
  await adaEntry.getByRole('button', { name: 'Start as Ada Lovelace' }).waitFor()
  assert.equal(await adaEntry.getByLabel('Your full name').count(), 0, 'no name field when the name is known')
  await adaEntry.getByRole('button', { name: 'Not Ada Lovelace? Start as someone else' }).waitFor()
  await shot('10b-entry-known-name', adaEntry)
  await adaEntry.close()
  const ownEntry = await instructor.newPage()
  watch(ownEntry)
  await ownEntry.goto(`${BASE}/c/${token}`)
  await ownEntry.getByText(/^You are signed in as .+\. The attempt is recorded under this name\.$/).waitFor()
  assert.equal(await ownEntry.getByText(/Start as someone else/).count(), 0, 'an account is not offered "someone else"')
  assert.equal(await ownEntry.getByLabel('Your full name').count(), 0)
  assert.match(await ownEntry.locator('main').textContent(), /Finish shout\(text\)/, 'the owner sees the instructions')
  await shot('10c-entry-account', ownEntry)
  await ownEntry.close()
  log('entry page: a known name is offered as "Start as …" with "Not … ?"; a signed-in account sees its name read-only')

  // A system set to dark: the entry page follows it, as the workspace does. Phone width.
  const again = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: 'dark' })
  for (const origin of [BASE, OTHER]) await again.grantPermissions(['clipboard-read', 'clipboard-write'], { origin })
  const againPage = await again.newPage()
  watch(againPage)
  await againPage.goto(`${BASE}/c/${token}`)
  await againPage.getByLabel('Your full name').waitFor()
  assert(await againPage.evaluate(() => document.documentElement.classList.contains('dark')), 'entry page dark on a dark system')
  assert(await againPage.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), 'no sideways scrolling at 390 px')
  await shot('10a-entry-dark-390', againPage)
  await againPage.getByLabel('Your full name').fill('Ada Lovelace')
  await againPage.getByRole('button', { name: 'Open the workspace' }).click()
  await againPage.waitForURL(/\/ide\/\?attempt=[0-9a-f-]{36}$/)
  await againPage.setViewportSize({ width: 1280, height: 760 })
  await waitReady(againPage)
  await againPage.getByRole('dialog').getByRole('button', { name: 'Start' }).click()
  await waitSaved(againPage)

  // The same outside text pasted twice: two outside pastes, each asked about.
  const twice = 'outside_twice = [1, 2, 3]'
  const src = await again.newPage()
  await src.goto(`${OTHER}/api/health`)
  await src.evaluate((text) => {
    document.body.innerHTML = '<textarea id="src"></textarea>'
    const t = document.getElementById('src')
    t.value = text
    t.focus()
    t.select()
  }, twice)
  await src.keyboard.press(`${MOD}+c`)
  await src.close()
  await againPage.bringToFront()
  const ask = againPage.getByRole('region', { name: 'Note about a paste' })
  for (let k = 0; k < 2; k++) {
    await againPage.locator('.view-line', { hasText: 'print("Hello, "' }).click()
    await againPage.keyboard.press('End')
    await againPage.keyboard.press('Enter')
    await againPage.keyboard.press(`${MOD}+v`)
    await ask.waitFor()
    assert.match(await ask.textContent(), new RegExp(`You pasted ${twice.replace(/\s/g, '').length} characters \\(not counting spaces\\) from outside the workspace`), `paste ${k + 1} is asked about`)
    await ask.getByRole('button', { name: 'Close' }).first().click()
    await ask.waitFor({ state: 'detached' })
  }
  await waitSaved(againPage)
  // Text copied from the list of the student's own pastes is not from the instructions: no note
  // saying so is written for it, and the student is asked about it like any outside paste.
  await againPage.getByRole('button', { name: /^Pastes/ }).click()
  const pasteList = againPage.getByRole('dialog', { name: 'Pastes from outside' })
  await pasteList.locator('.dt-paste-text').first().evaluate((el) => {
    const range = document.createRange()
    range.selectNodeContents(el)
    getSelection().removeAllRanges()
    getSelection().addRange(range)
  })
  await againPage.keyboard.press(`${MOD}+c`)
  await againPage.keyboard.press('Escape')
  await pasteList.waitFor({ state: 'detached' })
  await againPage.locator('.view-line', { hasText: 'print("Hello, "' }).click()
  await againPage.keyboard.press('End')
  await againPage.keyboard.press('Enter')
  await againPage.keyboard.press(`${MOD}+v`)
  await ask.waitFor()
  assert.match(await ask.textContent(), /from outside the workspace/, 'a copy from the Pastes list is asked about, not noted as from the instructions')
  await ask.getByRole('button', { name: 'Close' }).first().click()
  await ask.waitFor({ state: 'detached' })
  await waitSaved(againPage)
  const listed = await (await againPage.request.get(`${BASE}/api/code/attempts/${new URL(againPage.url()).searchParams.get('attempt')}/record`)).json()
  assert(!listed.events.some((e) => e.type === 'note' && e.fact === 'instructions'), 'no instructions note for a copy from the Pastes list')

  // Copies made with the mouse in the instructions dialog. A triple-click on the last line of the
  // instructions, or on the last test's expected output, selects up to the next heading: still a
  // copy from the instructions, noted by the workspace. A selection that runs on into the heading,
  // and the dialog's help text, are not: they are asked about like any outside paste.
  const copyInInstructions = async (what, select, check) => {
    await againPage.getByRole('button', { name: 'Instructions' }).click()
    const dlg = againPage.getByRole('dialog', { name: 'Shout a greeting' })
    await dlg.waitFor()
    await select(dlg)
    const sel = await againPage.evaluate(() => {
      const s = getSelection()
      const node = s.focusNode instanceof Element ? s.focusNode : s.focusNode?.parentElement
      return { text: s.toString(), focusInRegion: !!node?.closest('.dt-instructions, .dt-tests') }
    })
    check(sel, what)
    await againPage.keyboard.press(`${MOD}+c`)
    await againPage.keyboard.press('Escape')
    await dlg.waitFor({ state: 'detached' })
    await againPage.locator('.view-line', { hasText: 'print("Hello, "' }).click()
    await againPage.keyboard.press('End')
    await againPage.keyboard.press('Enter')
    await againPage.keyboard.press(`${MOD}+v`)
  }
  const endsPastRegion = (text) => (sel, what) => {
    assert.equal(sel.text.trim(), text, `${what}: selected text`)
    assert(!sel.focusInRegion, `${what}: the selection ends outside the instructions (at the next heading)`)
  }
  for (const [what, select, text] of [
    ['triple-click on the last line of the instructions', (dlg) => dlg.locator('.dt-instructions').evaluate((el) => el.getBoundingClientRect().height).then((hgt) => dlg.locator('.dt-instructions').click({ position: { x: 20, y: hgt - 6 }, clickCount: 3 })), 'Run the program and type a name to try it.'],
    ['triple-click on the last test\'s expected output', (dlg) => dlg.locator('.dt-tests > li').last().locator('pre').last().click({ clickCount: 3 }), 'Name: Hello, BO!'],
  ]) {
    await copyInInstructions(what, select, endsPastRegion(text))
    await expectEditor(againPage, text)
    await againPage.waitForTimeout(500)
    assert.equal(await ask.count(), 0, `${what}: noted by the workspace, not asked about`)
    await waitSaved(againPage)
  }
  for (const [what, select, check] of [
    ['a selection from the instructions into the next heading', (dlg) => dlg.locator('.dt-instructions').evaluate((el) => {
      const text = el.firstChild
      const heading = [...el.closest('[role=dialog]').querySelectorAll('h3')].find((h) => h.textContent === 'Running your code').firstChild
      const range = document.createRange()
      range.setStart(text, text.textContent.indexOf('Run the program'))
      range.setEnd(heading, 'Running'.length)
      getSelection().removeAllRanges()
      getSelection().addRange(range)
    }), (sel, w) => assert.match(sel.text, /Run the program and type a name to try it\.\s+Running$/i, `${w}: the selection runs into the heading (${JSON.stringify(sel.text)})`)],
    ['a triple-click on the help text', (dlg) => dlg.locator('p', { hasText: 'F5 runs your program' }).click({ clickCount: 3 }), (sel, w) => assert.match(sel.text, /^F5 runs your program/, `${w}: selected text`)],
  ]) {
    await copyInInstructions(what, select, check)
    await ask.waitFor()
    assert.match(await ask.textContent(), /from outside the workspace/, `${what}: asked about, not noted as from the instructions`)
    await ask.getByRole('button', { name: 'Close' }).first().click()
    await ask.waitFor({ state: 'detached' })
    await waitSaved(againPage)
  }
  const copied = await (await againPage.request.get(`${BASE}/api/code/attempts/${new URL(againPage.url()).searchParams.get('attempt')}/record`)).json()
  assert.equal(copied.events.filter((e) => e.type === 'note' && e.fact === 'instructions').length, 2, 'one instructions note for each triple-click copy, none for the others')
  log('triple-clicked copies from the instructions and tests are noted as from the instructions; a selection into a heading and the help text are not')

  // The server refuses a change that would take the files past 5 MB: the student is told what happened and what to do.
  // The line is clicked before the refusal is set up: anything the page sends from then on (a
  // focus change included) is refused, and the cover it raises would take the click.
  await againPage.locator('.view-line', { hasText: twice }).first().click()
  await againPage.route('**/api/code/attempts/*/events', (route) => route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'workspace too large for the runner', code: 'invalid', seq: 1, lastSeq: 1 }) }))
  await againPage.keyboard.type('x', { delay: 10 })
  const stopped = againPage.getByRole('alertdialog')
  await stopped.getByText('Saving stopped').waitFor()
  assert.match(await stopped.textContent(), /Your files together became larger than the workspace can hold \(5 MB in all\), so the server did not accept that change or anything after it\..*Download a copy of your files first, then reload/s)
  await shot('10d-saving-stopped-size', againPage)
  // Someone else at this computer opens the link: whose attempt is in progress is unmistakable, and
  // "not me" is as plain as continuing.
  const nextPerson = await again.newPage()
  watch(nextPerson)
  await nextPerson.setViewportSize({ width: 390, height: 844 })
  await nextPerson.goto(`${BASE}/c/${token}`)
  const inProgress = nextPerson.getByRole('region', { name: 'An attempt in progress in this browser' })
  await inProgress.waitFor()
  assert.match(await inProgress.textContent(), /This browser has an attempt in progress by Ada Lovelace\..*Continuing opens Ada Lovelace’s files, and everything done in them is recorded as Ada Lovelace’s work\./s)
  const go = inProgress.getByRole('button', { name: 'Continue as Ada Lovelace' })
  const notMe = inProgress.getByRole('button', { name: 'I am not Ada Lovelace' })
  const [goBox, notBox] = [await go.boundingBox(), await notMe.boundingBox()]
  assert(goBox && notBox && Math.abs(goBox.height - notBox.height) < 1 && Math.abs(goBox.width - notBox.width) < 2, 'continuing and "not me" are the same size')
  await shot('10e-entry-in-progress-390', nextPerson)
  await notMe.click()
  const confirm = nextPerson.getByRole('region', { name: 'Start as someone else?' })
  assert.match(await confirm.textContent(), /Ada Lovelace’s work stays saved for the instructor, but it cannot be continued from this browser afterwards\./)
  await confirm.getByRole('button', { name: 'Start as someone else' }).click()
  await nextPerson.getByLabel('Your full name').waitFor()
  await nextPerson.close()
  await again.close()
  log('a second browser under the same name: the same outside text pasted twice was asked about twice, and a third time from the Pastes list with no note from the workspace; a size refusal stops saving with the reason and what to do')
  await teacher.reload()
  await teacher.getByRole('table').waitFor()
  assert.match(await teacher.locator('main').textContent(), /Names on attempts started from the student link are what was typed there, not checked against anything/)
  const adas = teacher.getByRole('table').getByRole('row').filter({ hasText: 'Ada Lovelace' })
  assert.equal(await adas.count(), 2, 'two attempts under one typed name')
  assert.match(await adas.nth(0).textContent(), /1 of 2 attempts under this name · started/)
  assert.match(await adas.nth(1).textContent(), /2 of 2 attempts under this name · started.*In progress/)
  // The submitted one's test count is attributed to the browser that reported it.
  assert.match(await adas.nth(0).textContent(), /last tests 2\/2 passed · reported/)
  await shot('10-roster-same-name', teacher)
  log('the same name typed in a second browser started a second attempt; the roster shows both, in start order, and says names are typed')

  /* ── 15. from Canvas: a launch inside the course's frame reaches an attempt under the LMS name ── */
  step = 'course launch'
  const run = Date.now().toString(36)
  const course = { context_id: `e2e-ctx-${run}`, resource_link_id: `e2e-rl-${run}`, custom_canvas_assignment_id: String(8_000_000_000 + Math.floor(Math.random() * 1e9)), resource_link_title: 'Loops lab', custom_drafttrace_kind: 'code' }
  // The instructor opens the Canvas assignment (top level here) and lands on its setup.
  const lmsTeacherCtx = await browser.newContext({ viewport: { width: 1280, height: 860 } })
  const lmsTeacher = await lmsTeacherCtx.newPage()
  watch(lmsTeacher)
  await lmsTeacher.goto(`${OTHER}/api/health`)
  await postLaunch(lmsTeacher, { ...course, user_id: `e2e-teacher-${run}`, roles: 'Instructor', lis_person_name_full: 'Tess Teacher' }, '_self')
  await lmsTeacher.waitForURL(/\/instructor\/code\/[0-9a-f-]{36}\/setup$/)
  const lmsAssignmentId = lmsTeacher.url().split('/').at(-2)
  // The page offers both choices; the dialog opens on "Set up the coding assignment".
  await lmsTeacher.getByRole('button', { name: 'Keep this as a writing assignment' }).waitFor()
  await lmsTeacher.getByRole('button', { name: 'Set up the coding assignment' }).click()
  const setupDialog = lmsTeacher.getByRole('dialog', { name: 'Set up the coding assignment' })
  await setupDialog.waitFor()
  assert.equal(await setupDialog.getByLabel('Title', { exact: true }).inputValue(), 'Loops lab', 'the Canvas title is the starting title')
  assert.equal(await setupDialog.getByRole('checkbox', { name: 'Students start only from Canvas' }).isChecked(), true, 'course launches only by default')
  await shot('15a-setup', lmsTeacher)
  await setupDialog.getByRole('button', { name: 'Set up' }).click()
  await lmsTeacher.waitForURL(new RegExp(`/instructor/code/${lmsAssignmentId}$`))
  await lmsTeacher.getByText('No students have started this assignment yet.').waitFor()
  const lmsRoster = () => lmsTeacher.evaluate(async (id) => (await fetch(`/api/code/assignments/${id}/attempts`)).json(), lmsAssignmentId)
  const lmsToken = (await lmsRoster()).assignment.entryToken
  log('the instructor\'s launch of a Canvas link meant for code opened its setup; set up, it lands on the roster')

  // A student opens it from the course: inside the LMS's frame, on another site.
  const lmsStudentCtx = await browser.newContext({ viewport: { width: 1280, height: 860 } })
  const lmsHost = await lmsStudentCtx.newPage()
  watch(lmsHost)
  await lmsHost.goto(`${OTHER}/api/health`)
  await lmsHost.evaluate(() => {
    document.body.innerHTML = '<h1>Course page</h1><iframe name="tool" title="DraftTrace" style="width:900px;height:560px;border:1px solid #999"></iframe>'
  })
  await postLaunch(lmsHost, { ...course, user_id: `e2e-student-${run}`, roles: 'Learner', lis_person_name_full: 'Lin Student' }, 'tool')
  const tool = lmsHost.frameLocator('iframe[name="tool"]')
  const openTab = tool.getByRole('button', { name: 'Open in a new tab' })
  await openTab.waitFor()
  assert.match(await tool.locator('main').textContent(), /This assignment opens in its own browser tab\. Nothing has started yet, and no time is running\./)
  assert.equal((await lmsRoster()).attempts.length, 0, 'the launch started nothing')
  await shot('15b-in-the-lms-frame', lmsHost)
  // Whatever the frame was given, the new tab must get its identity from the ticket alone.
  await lmsStudentCtx.clearCookies()
  // Chrome drops clicks on a frame from another site that has only just appeared or moved
  // (a guard against click-jacking), so a click made within a moment of the frame loading does
  // nothing at all. A person takes longer than that to read the page; the test waits it out.
  await lmsHost.waitForTimeout(1_200)
  const [lmsTab] = await Promise.all([lmsStudentCtx.waitForEvent('page'), openTab.click()])
  watch(lmsTab)
  await lmsTab.waitForURL(new RegExp(`/c/${lmsToken}$`))
  await lmsTab.getByText('You opened this from Canvas as Lin Student. The attempt is recorded under this name.').waitFor()
  assert.equal(await lmsTab.getByLabel('Your full name').count(), 0, 'no name to type')
  assert.equal(await lmsTab.evaluate(() => window.top === window.self), true, 'a tab of its own')
  await tool.getByText(/^The assignment should now be open in a new tab\./).waitFor()
  await shot('15c-new-tab-entry', lmsTab)
  await lmsTab.getByRole('button', { name: 'Open the workspace' }).click()
  await lmsTab.waitForURL(/\/ide\/\?attempt=[0-9a-f-]{36}$/)
  await waitReady(lmsTab)
  assert.match(await lmsTab.getByRole('banner').textContent(), /Lin Student/)
  await lmsTab.getByRole('dialog').getByRole('button', { name: 'Start' }).click()
  await lmsTab.locator('.view-line', { hasText: 'print' }).first().click()
  await lmsTab.keyboard.press('End')
  await lmsTab.keyboard.type('\n# from Canvas', { delay: 10 })
  await waitSaved(lmsTab)
  await shot('15d-workspace-from-canvas', lmsTab)
  log('a launch inside a cross-site frame opened a tab of its own with the LMS name (cookies cleared in between), and the workspace saved work')

  // Canvas set to open the tool in a new tab: the launch is a top-level page, which hands over at once.
  const topCtx = await browser.newContext({ viewport: { width: 1280, height: 860 } })
  const topPage = await topCtx.newPage()
  watch(topPage)
  await topPage.goto(`${OTHER}/api/health`)
  await postLaunch(topPage, { ...course, user_id: `e2e-student2-${run}`, roles: 'Learner', lis_person_name_full: 'Max Student' }, '_self')
  await topPage.waitForURL(new RegExp(`/c/${lmsToken}$`))
  await topPage.getByText('You opened this from Canvas as Max Student. The attempt is recorded under this name.').waitFor()
  await topCtx.close()
  log('a top-level launch (Canvas "load in a new tab") handed over without a click and reached the entry page under the LMS name')

  // The shared link of a course-launch-only assignment starts nothing.
  const linkCtx = await browser.newContext()
  const linkPage = await linkCtx.newPage()
  watch(linkPage)
  await linkPage.goto(`${BASE}/c/${lmsToken}`)
  await linkPage.getByText('Open this assignment from your course in Canvas. This link does not start an attempt.').waitFor()
  assert.equal(await linkPage.getByLabel('Your full name').count(), 0)
  const viaLink = await linkCtx.request.post(`${BASE}/api/code/entry/${lmsToken}/start`, { data: { name: 'Someone Else' } })
  assert.equal(viaLink.status(), 403)
  assert.equal((await viaLink.json()).code, 'lms_only')
  await linkCtx.close()
  // The roster says where the name came from.
  const rosterNow = await lmsRoster()
  assert.deepEqual(rosterNow.attempts.map((r) => [r.studentName, r.identity]), [['Lin Student', 'lms']])
  await lmsTeacher.reload()
  await lmsTeacher.getByText('Every attempt here is under the name Canvas sent when it was opened from the course, not a typed name.').waitFor()
  await shot('15e-roster-from-canvas', lmsTeacher)
  await lmsStudentCtx.close()
  await lmsTeacherCtx.close()
  log('the shared link of a course-launch-only assignment starts nothing; the roster marks the attempt as from Canvas')

  /* ── 16. staff delete an attempt while its workspace is open: it stops, says so, clears this browser's copy, and nothing comes back ── */
  step = 'deleted while open'
  const pool = new pg.Pool({ connectionString: env.DATABASE_URL, max: 1 })
  try {
    const delRes = await instructor.request.post(`${BASE}/api/code/assignments`, { data: {
      title: 'Deleted while open', language: 'python', entry: 'main.py', starter: { 'main.py': 'print("start")\n' }, published: true,
    } })
    assert.equal(delRes.status(), 200)
    const delToken = (await delRes.json()).assignment.entryToken
    const delCtx = await browser.newContext({ viewport: { width: 1280, height: 760 } })
    const delPage = await delCtx.newPage()
    delPage.setDefaultTimeout(30_000)
    watch(delPage)
    await delPage.goto(`${BASE}/c/${delToken}`)
    await delPage.getByLabel('Your full name').fill('Dee Leted')
    await delPage.getByRole('button', { name: 'Open the workspace' }).click()
    await delPage.waitForURL(/\/ide\/\?attempt=[0-9a-f-]{36}$/)
    const delId = new URL(delPage.url()).searchParams.get('attempt')
    await waitReady(delPage)
    await delPage.getByRole('dialog', { name: 'Deleted while open' }).getByRole('button', { name: 'Start' }).click()
    await delPage.locator('.view-line', { hasText: 'print' }).click()
    await delPage.keyboard.press('End')
    await delPage.keyboard.type('\n# saved before', { delay: 15 })
    await waitSaved(delPage)
    // What the notice says stays in this browser is all that does: the attempt store and its spill, nothing else.
    const stores = await delPage.evaluate(async () => ({
      idb: (await indexedDB.databases()).map((d) => d.name).sort(),
      ls: Object.keys(localStorage).sort(),
      ss: Object.keys(sessionStorage).sort(),
    }))
    assert.deepEqual(stores.idb, ['drafttrace-code'], `IndexedDB databases: ${JSON.stringify(stores.idb)}`)
    // The editor library's own two keys hold colours, zoom and panel sizes (the notice says so), never work or a name.
    const EDITOR_KEYS = ['DefaultOverridesCacheExists', 'monaco-parts-splash']
    assert(stores.ls.every((k) => k.startsWith('drafttrace-code-') || EDITOR_KEYS.includes(k)), `localStorage keys: ${JSON.stringify(stores.ls)}`)
    const editorValues = await delPage.evaluate((keys) => keys.map((k) => localStorage.getItem(k) ?? '').join('\n'), EDITOR_KEYS)
    assert(!/Dee Leted|saved before|print\(/.test(editorValues), 'the editor\'s own storage holds no work and no name')
    assert.deepEqual(stores.ss, [], `sessionStorage keys: ${JSON.stringify(stores.ss)}`)
    // An open workspace says so about once a minute, and that alone keeps the attempt from being
    // deleted, though nothing is typed (its last batch is made to look 16 minutes old).
    const beat = await delPage.waitForRequest((r) => r.url().endsWith(`/api/code/attempts/${delId}/open`) && r.method() === 'POST', { timeout: 75_000 })
    assert.equal((await beat.response())?.status(), 200)
    await pool.query(`update code_attempts set last_seen_at = now() - interval '16 minutes' where id = $1`, [delId])
    const refused = await instructor.request.delete(`${BASE}/api/instructor/code-attempts/${delId}`)
    assert.equal(refused.status(), 409)
    assert.equal((await refused.json()).code, 'session_active')
    // Work this browser holds that never reached the server.
    await delCtx.setOffline(true)
    await delPage.keyboard.type('\n# never sent', { delay: 15 })
    await delPage.locator('.dt-save', { hasText: /Offline/ }).waitFor({ timeout: 30_000 })
    const held = await localCopy(delPage, delId)
    assert(held.events > 0, `this browser keeps the unsent change (${JSON.stringify(held)})`)
    // A laptop asleep for 16 minutes looks closed: now it can be deleted.
    await pool.query(`update code_attempts set last_seen_at = now() - interval '16 minutes', open_seen_at = now() - interval '16 minutes' where id = $1`, [delId])
    const gone = await instructor.request.delete(`${BASE}/api/instructor/code-attempts/${delId}`)
    assert.equal(gone.status(), 200, await gone.text())
    assert.deepEqual(await gone.json(), { ok: true, sessions: 0, attempts: 1, users: 1 })
    const asked = []
    delPage.on('request', (r) => { if (r.url().includes(`/api/code/attempts/${delId}`)) asked.push(r.url()) })
    await delCtx.setOffline(false)
    await delPage.getByText('This attempt was deleted', { exact: true }).waitFor({ timeout: 60_000 })
    const cover = await delPage.locator('.dt-cover, [role="dialog"], main').first().textContent().catch(() => '')
    assert.match(await delPage.locator('body').textContent(), /Your instructor or the site administrator deleted this attempt and everything recorded in it/)
    assert.equal(await delPage.getByRole('button', { name: 'Download a copy of your files' }).count(), 1, `the files in the window can be saved (${cover?.slice(0, 80)})`)
    // What this browser kept of it is cleared, and nothing more is asked about it.
    await waitFor(async () => { const c = await localCopy(delPage, delId); return c.events === 0 && c.meta === null && c.spill === null }, 'the local copy is cleared')
    const askedThen = asked.length
    await delPage.waitForTimeout(8_000)
    assert.equal(asked.length, askedThen, `no request about the deleted attempt after it stopped (${asked.slice(askedThen).join(', ')})`)
    assert.equal((await pool.query('select count(*)::int n from code_attempts where id = $1', [delId])).rows[0].n, 0, 'the attempt did not come back')
    // A reload says the same (the identity went with its only attempt: not "signed out").
    await delPage.reload()
    await delPage.getByText('This attempt was deleted', { exact: true }).waitFor({ timeout: 60_000 })
    assert(!/You are signed out/.test(await delPage.locator('body').textContent()), 'not taken for a sign-out')
    // Starting again is a new attempt on the starter files; the unsent change is not delivered into it.
    await delPage.goto(`${BASE}/c/${delToken}`)
    await delPage.getByLabel('Your full name').fill('Dee Leted')
    await delPage.getByRole('button', { name: 'Open the workspace' }).click()
    await delPage.waitForURL(/\/ide\/\?attempt=[0-9a-f-]{36}$/)
    const freshId = new URL(delPage.url()).searchParams.get('attempt')
    assert.notEqual(freshId, delId)
    await waitReady(delPage)
    await delPage.getByRole('dialog', { name: 'Deleted while open' }).getByRole('button', { name: 'Start' }).click()
    await expectEditor(delPage, 'print("start")')
    const editorText = await delPage.locator('.monaco-editor').first().textContent()
    assert(!editorText.includes('never sent') && !editorText.includes('saved before'), 'the new attempt opens on the starter files only')
    const fresh = await (await delCtx.request.get(`${BASE}/api/code/attempts/${freshId}/record`)).json()
    assert(!JSON.stringify(fresh.events).includes('never sent'), 'the old unsent change is not in the new attempt')
    await delCtx.close()
    log('an attempt deleted while open stops its workspace, clears this browser, and a new start is empty')
  } finally {
    await pool.end()
  }

  /* ── 17. the runner cannot load (offline before the first run, or its files missing): nothing ran, and the record says only that ── */
  step = 'runner cannot load'
  const offRes = await instructor.request.post(`${BASE}/api/code/assignments`, { data: {
    title: 'Runner offline', language: 'python', entry: 'main.py', starter: { 'main.py': 'print(input())\n' },
    tests: [{ name: 'Echo', stdin: 'hi\n', expected: 'hi\n' }], published: true,
  } })
  assert.equal(offRes.status(), 200)
  const offAssignment = (await offRes.json()).assignment
  const offCtx = await browser.newContext({ viewport: { width: 1366, height: 820 } })
  const offPage = await offCtx.newPage()
  offPage.setDefaultTimeout(30_000)
  watch(offPage)
  // The walkthrough's case: the runner page and its manifest load, then the connection goes, so the
  // language runtime's files (the worker and Pyodide, fetched by this page for the runner) do not.
  const runtimeFiles = (url) => /\/code-runner\/(worker-|pyodide\/)/.test(new URL(url).pathname)
  await offPage.route(runtimeFiles, (route) => route.abort('internetdisconnected'))
  await offPage.goto(`${BASE}/c/${offAssignment.entryToken}`)
  await offPage.getByLabel('Your full name').fill('Ray Offline')
  await offPage.getByRole('button', { name: 'Open the workspace' }).click()
  await offPage.waitForURL(/\/ide\/\?attempt=[0-9a-f-]{36}$/)
  const offAttempt = new URL(offPage.url()).searchParams.get('attempt')
  await waitReady(offPage)
  await offPage.getByRole('dialog', { name: 'Runner offline' }).getByRole('button', { name: 'Start' }).click()
  const t17 = Date.now()
  await offPage.getByRole('button', { name: 'Run tests' }).click()
  const runnerNotice = offPage.locator('.dt-notice', { hasText: 'the code runner could not load' })
  await runnerNotice.waitFor({ timeout: 20_000 })
  assert(Date.now() - t17 < 15_000, `told promptly (${Date.now() - t17} ms)`)
  assert.match(await runnerNotice.textContent(), /Your code did not run: the code runner could not load\. Check your internet connection and try again\./)
  await offPage.locator('.dt-run-status', { hasText: 'Tests did not run' }).waitFor()
  assert(!/0 of 1 passed/.test(await offPage.locator('.dt-bar').textContent()), 'no "0 of 1 passed" for tests that never ran')
  await offPage.getByRole('button', { name: 'Run', exact: true }).click()
  await offPage.locator('.dt-run-status', { hasText: 'Did not run' }).waitFor()
  // The recorder sends after a pause in work: wait until both run ends are at the server.
  let offRec = null
  await waitFor(async () => {
    offRec = await (await offCtx.request.get(`${BASE}/api/code/attempts/${offAttempt}/record`)).json()
    return offRec.events.filter((e) => e.type === 'run.end').length >= 2
  }, 'both run ends reach the server', 30_000)
  const offEnds = offRec.events.filter((e) => e.type === 'run.end')
  assert.deepEqual(offEnds.map((e) => e.status), ['not-started', 'not-started'], 'both runs are recorded as not started, not as a crash')
  assert(offEnds.every((e) => e.passed === undefined && e.failed === undefined), 'no test counts for tests that did not run')
  const offRoster = await (await instructor.request.get(`${BASE}/api/code/assignments/${offAssignment.id}/attempts`)).json()
  const offRow = JSON.stringify(offRoster)
  assert(!/"testsPassed":0/.test(offRow), 'the roster has no "0 passed" for this attempt')
  // The record page: no crash, no test result, and the run count says they could not start.
  const offView = await instructor.newPage()
  await offView.goto(`${BASE}/instructor/code/${offAssignment.id}/attempts/${offAttempt}`)
  const offSummary = offView.getByRole('region', { name: 'Summary' })
  await offSummary.waitFor()
  const runsFact = await offSummary.locator('dl > div').filter({ has: offView.locator('dt', { hasText: /^Runs$/ }) }).textContent()
  assert.match(runsFact, /2 could not start/)
  assert.match(await offSummary.locator('dl > div').filter({ has: offView.locator('dt', { hasText: 'Last test run' }) }).textContent(), /No test run/)
  await offView.getByRole('tab', { name: /Runs/ }).click()
  const offPanel = await offView.getByRole('tabpanel').textContent()
  assert.match(offPanel, /No run started\. 2 runs could not start in the browser, so nothing ran\./)
  assert(!/crashed|stopped working|out of memory/.test(offPanel), 'no crash is reported')
  await offView.close()
  // Back online: the next Run tests loads the runner and runs, without a reload.
  await offPage.unroute(runtimeFiles)
  await offPage.getByRole('button', { name: 'Run tests' }).click()
  await offPage.locator('.dt-run-status', { hasText: 'Tests: 1 of 1 passed.' }).waitFor({ timeout: 90_000 })
  assert.equal(await runnerNotice.count(), 0, 'the notice goes once a run starts')
  log('the runner could not load: the student is told so, the record says the runs could not start, no test counts; it runs again once back online')

  /* ── 18. a submitted attempt opened again in a new page: "View your record" works at once ── */
  step = 'submitted attempt reopened'
  const reopened = await student.newPage()
  watch(reopened)
  await reopened.goto(`${BASE}/ide/?attempt=${attemptId}`)
  const reCover = reopened.getByRole('alertdialog')
  await reCover.getByText('This attempt is submitted').waitFor()
  assert.equal(await reopened.locator('.ide-loading').count(), 0, 'no "Opening your files…" left under the cover')
  const t18 = Date.now()
  await reCover.getByRole('button', { name: 'View your record' }).click()
  await reopened.waitForURL(new RegExp(`/c/${token}/record/${attemptId}$`), { timeout: 5_000 })
  assert(Date.now() - t18 < 4_000, `the record opened at once (${Date.now() - t18} ms)`)
  await reopened.close()
  log('a submitted attempt opened in a new page: View your record opens it at once')

  /* ── 19. phone width: said plainly, and Submit is never cut off ── */
  step = 'phone width'
  const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
  const phoneEntry = await phoneCtx.newPage()
  watch(phoneEntry)
  await phoneEntry.goto(`${BASE}/c/${timedToken}`)
  await phoneEntry.getByRole('note').filter({ hasText: 'Open this on a laptop or desktop' }).waitFor()
  await phoneEntry.close()
  const phone = await offCtx.newPage()
  await phone.setViewportSize({ width: 390, height: 844 })
  watch(phone)
  await phone.goto(`${BASE}/ide/?attempt=${offAttempt}`)
  await waitReady(phone)
  await phone.locator('.dt-notice', { hasText: 'This workspace needs a laptop or desktop screen' }).waitFor()
  const submitBox = await phone.getByRole('button', { name: 'Submit' }).boundingBox()
  assert(submitBox && submitBox.x >= 0 && submitBox.x + submitBox.width <= 390, `Submit is fully on screen (${JSON.stringify(submitBox)})`)
  const titleWhole = () => phone.locator('.dt-title').evaluate((el) => ({ fits: el.scrollWidth <= el.clientWidth + 1, text: el.textContent, width: el.clientWidth }))
  const titleNow = await titleWhole()
  assert(titleNow.fits && titleNow.text === 'Runner offline', `the title is shown whole (${JSON.stringify(titleNow)})`)
  assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'nothing runs off the side')
  await shot('19-phone', phone)
  await phone.getByRole('button', { name: 'Submit' }).click()
  await phone.getByRole('dialog', { name: 'Submit your work?' }).getByRole('button', { name: 'Submit' }).click()
  await phone.getByRole('alertdialog').getByText('Submitted', { exact: true }).waitFor()
  const afterTitle = await titleWhole()
  assert(afterTitle.fits, `after submitting, the title is still shown whole (${JSON.stringify(afterTitle)})`)
  const coverButtons = await phone.getByRole('alertdialog').getByRole('button').all()
  for (const b of coverButtons) {
    const box = await b.boundingBox()
    assert(box && box.x >= 0 && box.x + box.width <= 390, 'the Submitted screen’s buttons fit')
  }
  await phoneCtx.close()
  await offCtx.close()
  log('at phone width the entry page and the workspace say a larger screen is needed; Submit and the title stay whole')

  /* ── 20. a server with coding-data deletion off (the default) ── */
  step = 'deletion off'
  const OFF_PORT = PORT + 1
  const OFF_BASE = `http://localhost:${OFF_PORT}`
  const offEnv = { ...env, PORT: String(OFF_PORT), NODE_ENV: 'development', DISABLE_SWEEPER: '1' }
  delete offEnv.CODE_DELETION_ENABLED
  const offLog = []
  const offServer = spawn(join(ROOT, 'node_modules/.bin/tsx'), [join(ROOT, 'server/index.ts')], { cwd: ROOT, env: offEnv, stdio: ['ignore', 'pipe', 'pipe'] })
  offServer.stdout.on('data', (d) => offLog.push(String(d)))
  offServer.stderr.on('data', (d) => offLog.push(String(d)))
  try {
    for (let i = 0; ; i++) {
      if (offServer.exitCode !== null) throw new Error(`second server exited:\n${offLog.join('').slice(-1500)}`)
      try { if ((await fetch(`${OFF_BASE}/api/health`)).ok) break } catch { /* not yet */ }
      if (i > 120) throw new Error('second server did not start')
      await new Promise((r) => setTimeout(r, 500))
    }
    // The entry page shows the "kept" text and starts with its version.
    const keptCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } })
    const kept = await keptCtx.newPage()
    watch(kept)
    await kept.goto(`${OFF_BASE}/c/${offAssignment.entryToken}`)
    const keptNotice = kept.getByTestId('code-data-notice')
    await keptNotice.waitFor()
    assert.match(await keptNotice.textContent(), /It is kept with the assignment\. On this site, DraftTrace gives your instructor and the site administrator no way to delete coding records/)
    assert(!/Until your instructor or the site administrator deletes it/.test(await keptNotice.textContent()), 'no deletion text')
    await kept.getByLabel('Your full name').fill('Kay Kept')
    const keptStart = kept.waitForRequest((r) => r.url().endsWith('/start') && r.method() === 'POST')
    await kept.getByRole('button', { name: 'Open the workspace' }).click()
    assert.equal(JSON.parse((await keptStart).postData() ?? '{}').noticeVersion, 4, 'the start request names the kept text\'s version (4)')
    await kept.waitForURL(/\/ide\/\?attempt=/)
    await keptCtx.close()
    // Staff see no delete control, and the server refuses.
    const offStaff = await instructor.newPage()
    await offStaff.goto(`${OFF_BASE}/instructor/code/${offAssignment.id}/attempts/${offAttempt}`)
    await offStaff.getByRole('region', { name: 'Summary' }).waitFor()
    await offStaff.getByText('Data and privacy').waitFor()
    assert.equal(await offStaff.getByRole('button', { name: /Delete this attempt/ }).count(), 0, 'no delete control on the record')
    // The control asks the server for the setting first: wait for that answer.
    const settingsAnswered = offStaff.waitForResponse((r) => r.url().endsWith('/api/code/settings'), { timeout: 30_000 })
    await offStaff.goto(`${OFF_BASE}/instructor`)
    const offListRow = offStaff.locator('li').filter({ hasText: 'Runner offline' }).first()
    await offListRow.waitFor()
    assert.deepEqual(await (await settingsAnswered).json(), { dataDeletion: false })
    await offStaff.waitForTimeout(300)
    assert.equal(await offListRow.getByRole('button', { name: /Delete student data/ }).count(), 0, 'no delete control on the coding assignment in the list')
    const refusedOne = await instructor.request.delete(`${OFF_BASE}/api/instructor/code-attempts/${offAttempt}`)
    assert.equal(refusedOne.status(), 409)
    assert.equal((await refusedOne.json()).code, 'code_deletion_off')
    const refusedAll = await instructor.request.delete(`${OFF_BASE}/api/instructor/assignments/${offAssignment.id}/data`)
    assert.equal(refusedAll.status(), 409)
    assert.equal((await (await instructor.request.get(`${OFF_BASE}/api/code/attempts/${offAttempt}/record`)).json()).attempt.id, offAttempt, 'the attempt is still there')
    // With the setting on (the first server), the list does show it.
    await offStaff.goto(`${BASE}/instructor`)
    await offStaff.locator('li').filter({ hasText: 'Runner offline' }).first().getByRole('button', { name: /Delete student data/ }).waitFor()
    await offStaff.close()
    log('with coding-data deletion off: the notice says records are kept, Start sends that version, no delete control, and the server refuses')
  } finally {
    try { offServer.kill('SIGTERM') } catch { /* gone */ }
  }

  // The explorer rethrows the file service's refusal of "my notes!.py" (step 6b) as an
  // uncaught error after showing it; that one is expected. Anything else is a failure.
  assert.deepEqual(pageErrors.filter((m) => !/^Unable to write file '\/workspace\/my notes!\.py' .*That name cannot be used here/.test(m)), [], 'no page errors')
  console.log('\nAll steps passed.')
} catch (error) {
  failed = true
  console.error(`\nFAILED at: ${step}\n${error.stack ?? error}`)
  for (const [k, p] of browser.contexts().flatMap((c) => c.pages()).entries()) {
    const file = join(tmpdir(), `code-workspace-failure-${k}.png`)
    await p.screenshot({ path: file }).catch(() => {})
    console.error(`screenshot: ${file} (${p.url()})`)
  }
  console.error(`server log (tail):\n${serverLog.join('').slice(-1500)}`)
} finally {
  await browser.close()
  stopServer()
}
process.exit(failed ? 1 : 0)

/* ───────────── helpers ───────────── */

/** An LTI 1.1 launch, signed as Canvas would with this run's key, posted from `p` (on OTHER) into `target`. */
async function postLaunch(p, params, target) {
  const enc = (x) => encodeURIComponent(x).replace(/[!*'()]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
  const fields = {
    lti_message_type: 'basic-lti-launch-request', lti_version: 'LTI-1p0', oauth_consumer_key: LTI.key,
    oauth_nonce: randomBytes(16).toString('hex'), oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_signature_method: 'HMAC-SHA1', oauth_version: '1.0', tool_consumer_info_product_family_code: 'canvas', ...params,
  }
  const norm = Object.keys(fields).sort().map((k) => `${enc(k)}=${enc(fields[k])}`).join('&')
  fields.oauth_signature = createHmac('sha1', `${enc(LTI.secret)}&`).update(`POST&${enc(LTI.url)}&${enc(norm)}`).digest('base64')
  await p.evaluate(({ action, fields, target }) => {
    const f = document.createElement('form')
    f.method = 'post'
    f.action = action
    f.target = target
    for (const [k, v] of Object.entries(fields)) {
      const i = document.createElement('input')
      i.type = 'hidden'
      i.name = k
      i.value = v
      f.append(i)
    }
    document.body.append(f)
    f.submit()
  }, { action: LTI.url, fields, target })
}

/** What this browser holds of an attempt: unsent events in IndexedDB, its writer token there, and the localStorage spill. */
async function localCopy(p, attemptId) {
  return p.evaluate(async (id) => {
    const db = await new Promise((resolve, reject) => { const r = indexedDB.open('drafttrace-code', 1); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error) })
    const tx = db.transaction(['events', 'meta'], 'readonly')
    const ask = (req) => new Promise((resolve) => { req.onsuccess = () => resolve(req.result); req.onerror = () => resolve(null) })
    const events = (await ask(tx.objectStore('events').getAll(IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER])))) ?? []
    const meta = (await ask(tx.objectStore('meta').get(id))) ?? null
    db.close()
    return { events: events.length, meta, spill: localStorage.getItem(`drafttrace-code-unsent:${id}`) }
  }, attemptId)
}
async function waitFor(check, what, timeout = 15_000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    if (await check()) return
    await new Promise((r) => setTimeout(r, 250))
  }
  throw new Error(`timed out waiting: ${what}`)
}

async function waitReady(p) {
  await p.waitForFunction(() => document.documentElement.dataset.ideReady === 'true', null, { timeout: 120_000 })
}
async function waitSaved(p, timeout = 30_000) {
  await p.locator('.dt-save', { hasText: /^Saved$/ }).waitFor({ timeout })
}
/** The visible editor text (one line per .view-line) contains `text`. */
async function expectEditor(p, text) {
  const seen = () => p.evaluate(() => ({
    tab: document.querySelector('.tab.active')?.textContent ?? null,
    save: document.querySelector('.dt-save')?.textContent ?? null,
    lines: [...document.querySelectorAll('.monaco-editor .view-line')].map((l) => l.textContent).slice(0, 40),
  })).catch(() => null)
  await p.waitForFunction((want) => [...document.querySelectorAll('.monaco-editor .view-line')].map((l) => l.textContent.replace(/ /g, ' ')).join('\n').includes(want), text, { timeout: 15_000 })
    .catch(async (err) => { throw new Error(`${err.message}\nwanted ${JSON.stringify(text)}; the editor showed ${JSON.stringify(await seen())}`) })
}
