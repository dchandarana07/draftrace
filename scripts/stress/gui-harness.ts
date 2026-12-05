/**
 * GUI-driving agentic test harness (the non-circular end-to-end check).
 *
 * Every other harness (run.ts, e2e-live.ts) builds ProseMirror steps in Node and
 * POSTs them — so the test and the engine share the same step substrate, which
 * the paper honestly flags as a circularity. This harness instead drives the
 * REAL browser app: a headless Chrome loads the student editor, types real
 * keystrokes, fires real paste ClipboardEvents, and attributes cited pastes
 * through the actual SourcePopover UI. The ProseMirror transactions are produced
 * by the live editor and recorded by the live useSessionRecorder — not by us.
 *
 * We then read the session back through the instructor API and check that the
 * recovered per-origin composition matches what the agent actually did (ground
 * truth accumulated as the agent drives). A mismatch here — unlike in the
 * substrate-sharing harnesses — implicates the real client path: keystroke
 * capture, PasteCapture, the recorder's classification, batching, the
 * paste<->source join, ingest, and retrieval.
 *
 *   npx tsx scripts/stress/gui-harness.ts
 *   BASE=http://localhost:5173  (SPA + /api proxy; default)
 *   HEADED=1  to watch the browser drive itself
 *
 * Requires the local stack up (vite 5173 + api 3001) and system Chrome.
 *
 * Purpose and target: this is a load / end-to-end test of DraftTrace's
 * recording pipeline with synthetic students, for a deployment you operate.
 * It refuses any non-loopback target unless DRAFTTRACE_SIM_ALLOW_REMOTE=1 is
 * set (and then requires https).
 */
import { chromium, type Browser, type Page } from 'playwright-core'
import { schema } from './lib/student'
import { computeProvenance } from '../../src/lib/provenance'
import { buildInstructorReport } from '../../src/lib/instructorReport'
import { deriveVerdict, type Verdict } from '../../src/lib/verdict'
import type { Origin } from './lib/student'
import { requireSimTarget } from '../sim/targetGuard'

const BASE = process.env.BASE ?? 'http://localhost:5173'
requireSimTarget(BASE) // before any request or browser launch: loopback only unless DRAFTTRACE_SIM_ALLOW_REMOTE=1
const HEADED = process.env.HEADED === '1'
const ENGINE_KEYS: Origin[] = ['typed', 'ai', 'cited', 'uncited']
const CAT_KEY: Record<Origin, string> = {
  typed: 'typed', ai: 'internal_ai', cited: 'external_attributed', uncited: 'external_unattributed',
}

// ── scenarios: a student's real editor actions, with exact ground truth ───────
type Action =
  | { do: 'type'; text: string }
  | { do: 'paste'; text: string; cite: boolean }
  | { do: 'askai'; prompt: string }

type Scenario = { id: string; note: string; actions: Action[]; expect: Verdict[]; tol?: number }

// Text blocks. Cited/uncited pastes must exceed MIN_PASTE_CHARS_FOR_TOAST (40)
// to raise the attribution affordance, matching a real substantial paste.
const T1 =
  'When I first sat down to write this reflection I was not sure where to begin, so I started by listing the moments from the semester that actually stuck with me and worked outward from there. '
const T2 =
  'What surprised me most was how much my thinking changed once I had to defend a position in my own words rather than borrow one. '
const PASTE_A =
  'The printing press, developed by Johannes Gutenberg around 1440, dramatically lowered the cost of reproducing text and accelerated the spread of literacy across Europe. '
const PASTE_B =
  'Recent analyses of large language models emphasize that fluent output is not evidence of understanding, and that disclosure of assistance is central to academic integrity. '

const SCENARIOS: Scenario[] = [
  {
    id: 'all-typed',
    note: 'pure keystrokes -> should read as fully typed (blue)',
    actions: [{ do: 'type', text: T1 + T2 }],
    expect: ['fully_human'],
  },
  {
    id: 'typed-plus-uncited-paste',
    note: 'paste without a source -> red, verdict escalates',
    actions: [
      { do: 'type', text: T1 },
      { do: 'paste', text: PASTE_A, cite: false },
    ],
    expect: ['borderline', 'likely_copied'],
  },
  {
    id: 'typed-plus-cited-paste',
    note: 'paste WITH a source attributed through the popover -> orange, not red',
    actions: [
      { do: 'type', text: T1 },
      { do: 'paste', text: PASTE_A, cite: true },
    ],
    expect: ['fully_human'],
  },
  {
    id: 'mixed-cited-and-uncited',
    note: 'one cited + one uncited paste in the same doc -> distinct colors',
    actions: [
      { do: 'type', text: T1 },
      { do: 'paste', text: PASTE_A, cite: true },
      { do: 'type', text: T2 },
      { do: 'paste', text: PASTE_B, cite: false },
    ],
    expect: ['borderline', 'likely_copied'],
  },
]

// ── node-side instructor client (read-back), same pattern as e2e-live ─────────
function makeClient(api: string) {
  const jar = new Map<string, string>()
  const cookie = () => [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
  async function call(path: string, opts: { method?: string; body?: string; raw?: boolean } = {}) {
    const res = await fetch(api + path, {
      method: opts.method ?? 'GET',
      redirect: 'manual',
      headers: { 'content-type': 'application/json', ...(jar.size ? { cookie: cookie() } : {}) },
      body: opts.body,
    })
    for (const c of res.headers.getSetCookie?.() ?? []) {
      const pair = c.split(';')[0]
      const i = pair.indexOf('=')
      if (i > 0) jar.set(pair.slice(0, i), pair.slice(i + 1))
    }
    if (opts.raw) return res
    const txt = await res.text()
    try { return JSON.parse(txt) } catch { return txt }
  }
  return { call }
}

// ── browser actions ───────────────────────────────────────────────────────────
async function focusEnd(page: Page) {
  // Re-focus the editor and place the caret at the very end. Needed because the
  // source-attribution modal steals focus; a real student clicks back in before
  // resuming. ProseMirror syncs its selection from the DOM selection on focus.
  await page.evaluate(() => {
    const el = document.querySelector('.ProseMirror') as HTMLElement
    el.focus()
    const range = document.createRange()
    range.selectNodeContents(el)
    range.collapse(false)
    const sel = window.getSelection()!
    sel.removeAllRanges()
    sel.addRange(range)
  })
  await page.waitForTimeout(60)
}

async function firePaste(page: Page, text: string) {
  // Dispatch a real paste ClipboardEvent so PasteCapture.handlePaste runs and
  // ProseMirror inserts via its own paste path (uiEvent:'paste' meta), exactly
  // like a human Cmd+V. We do NOT insert the text ourselves.
  await page.evaluate((t) => {
    const el = document.querySelector('.ProseMirror') as HTMLElement
    el.focus()
    const dt = new DataTransfer()
    dt.setData('text/plain', t)
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
  }, text)
  await page.waitForTimeout(150)
}

async function attributeSource(page: Page) {
  // PasteToast -> "Add source" -> SourcePopover: pick a usage, fill the URL, save.
  await page.getByRole('button', { name: 'Add source' }).click({ timeout: 5000 })
  const dialog = page.getByRole('dialog')
  await dialog.waitFor({ state: 'visible', timeout: 5000 })
  // The popover resets all fields in a useEffect ~50ms after opening and then
  // focuses the title input. Wait for that focus so our input isn't clobbered.
  await dialog.locator('input[type="text"]').first().waitFor({ state: 'visible' })
  await page.waitForTimeout(250)
  await dialog.locator('select').selectOption('quoted')
  await dialog.getByPlaceholder('Required').fill('https://example.edu/source')
  const save = page.getByRole('button', { name: 'Attribute source' })
  await save.click()
  try {
    await dialog.waitFor({ state: 'hidden', timeout: 4000 })
  } catch {
    // Save was blocked (validation). Retry once after re-filling.
    await dialog.locator('select').selectOption('quoted')
    await dialog.getByPlaceholder('Required').fill('https://example.edu/source')
    await save.click()
    await dialog.waitFor({ state: 'hidden', timeout: 5000 })
  }
}

async function dismissToast(page: Page) {
  // Uncited: explicitly skip the affordance (leaves the paste recorded, no source).
  // Scope to the toast (role=status) so we never hit the onboarding Skip.
  const skip = page.getByRole('status').getByRole('button', { name: 'Skip' })
  if (await skip.isVisible().catch(() => false)) await skip.click().catch(() => {})
}

async function dismissOnboarding(page: Page) {
  // Fresh guest context shows the student walkthrough (steps -> "Start writing").
  // Click through it so the z-60 modal stops covering the editor.
  for (let i = 0; i < 8; i++) {
    const start = page.getByRole('button', { name: 'Start writing' })
    if (await start.isVisible().catch(() => false)) { await start.click(); break }
    const next = page.getByRole('button', { name: 'Next' })
    if (await next.isVisible().catch(() => false)) { await next.click(); await page.waitForTimeout(120); continue }
    break
  }
  await page.waitForTimeout(200)
}

type Truth = Record<Origin, number>

async function driveScenario(page: Page, sc: Scenario): Promise<{ sessionId: string; truth: Truth }> {
  // Fresh guest session per scenario: /api/demo/try mints a guest and the SPA
  // drops them into the editor.
  // Mint the guest and acknowledge the data notice for it (stored per identity
  // on the server; a browser flag no longer skips it), then open the editor.
  // Needs the server started with DEMO_ENABLED=1 (the public demo is off by default).
  const tried = await page.context().request.get(`${BASE}/api/demo/try?nav=client`)
  if (!tried.ok()) {
    console.error(`/api/demo/try answered ${tried.status()}: ${tried.status() === 404 ? 'the public demo is off on this server. Start the server with DEMO_ENABLED=1 (npm run dev does not set it).' : 'no demo guest was created.'}`)
    process.exit(1)
  }
  await page.context().request.post(`${BASE}/api/notice/ack`, { data: { version: 1 } })
  await page.goto(`${BASE}/write`, { waitUntil: 'domcontentloaded' })
  await page.locator('.ProseMirror').waitFor({ state: 'visible', timeout: 20000 })
  const sessionId = (await page.locator('[data-session-id]').first()
    .getAttribute('data-session-id', { timeout: 20000 }))!
  await dismissOnboarding(page) // fallback in case the flag didn't take
  await page.locator('.ProseMirror').click()

  const truth: Truth = { typed: 0, ai: 0, cited: 0, uncited: 0 }
  for (const a of sc.actions) {
    await focusEnd(page) // a student always resumes at the end of their draft
    if (a.do === 'type') {
      await page.keyboard.type(a.text, { delay: 12 })
      truth.typed += a.text.length
    } else {
      await firePaste(page, a.text)
      if (a.cite) { await attributeSource(page); truth.cited += a.text.length }
      else { await dismissToast(page); truth.uncited += a.text.length }
    }
  }
  // Let the recorder's 2s flush tick fire (events are batched, not per-keystroke).
  await page.waitForTimeout(2600)
  return { sessionId, truth }
}

// ── read-back + diff ──────────────────────────────────────────────────────────
async function evaluate(ins: ReturnType<typeof makeClient>, sessionId: string, truth: Truth, sc: Scenario) {
  const detail = await ins.call(`/api/instructor/sessions/${sessionId}`)
  const events = detail.events ?? []
  const sources = detail.sources ?? []
  const prov = computeProvenance(schema, [], events)
  const report = buildInstructorReport(prov, sources)

  const total = ENGINE_KEYS.reduce((s, k) => s + truth[k], 0)
  const shareTruth = (o: Origin) => (total > 0 ? truth[o] / total : 0)
  const shareEngine = (o: Origin) => report.categories.find((c: any) => c.key === CAT_KEY[o])?.pct ?? 0
  const perOrigin = Object.fromEntries(
    ENGINE_KEYS.map((o) => [o, { truth: +shareTruth(o).toFixed(3), engine: +shareEngine(o).toFixed(3) }]),
  )
  const tv = 0.5 * ENGINE_KEYS.reduce((s, o) => s + Math.abs(shareEngine(o) - shareTruth(o)), 0)
  const maxErr = Math.max(...ENGINE_KEYS.map((o) => Math.abs(shareEngine(o) - shareTruth(o))))
  const verdict = deriveVerdict(report).verdict
  const verdictOK = sc.expect.includes(verdict)
  // Allow a small tolerance: whitespace/segment boundaries can shift a char or two.
  const compositionOK = maxErr <= 0.03
  return {
    id: sc.id, sessionId, events: events.length, sources: sources.length,
    perOrigin, tv: +tv.toFixed(4), maxErr: +maxErr.toFixed(4),
    verdict, verdictOK, compositionOK, pass: verdictOK && compositionOK,
  }
}

async function main() {
  const api = BASE
  // one instructor client for all read-backs
  const ins = makeClient(api)
  await ins.call(`/api/auth/dev-login?handle=gui-instr&role=instructor`, { raw: true })

  let browser: Browser | null = null
  const rows: any[] = []
  try {
    browser = await chromium.launch({ channel: 'chrome', headless: !HEADED })
    for (const sc of SCENARIOS) {
      const ctx = await browser.newContext()
      const page = await ctx.newPage()
      page.on('pageerror', (e) => console.warn(`  [pageerror ${sc.id}]`, e.message))
      try {
        const { sessionId, truth } = await driveScenario(page, sc)
        const row = await evaluate(ins, sessionId, truth, sc)
        rows.push(row)
        const mark = row.pass ? 'PASS' : 'FAIL'
        console.log(`[${mark}] ${sc.id.padEnd(28)} verdict=${row.verdict.padEnd(13)} maxErr=${row.maxErr} events=${row.events} sources=${row.sources}`)
        if (!row.pass) console.log(`        origins ${JSON.stringify(row.perOrigin)}`)
      } catch (e) {
        rows.push({ id: sc.id, error: String(e).slice(0, 160) })
        console.log(`[ERR ] ${sc.id}: ${String(e).slice(0, 160)}`)
      } finally {
        await ctx.close()
      }
    }
  } finally {
    await browser?.close()
  }

  const ok = rows.filter((r) => r.pass).length
  const errs = rows.filter((r) => r.error).length
  console.log(`\n=== GUI HARNESS: ${ok}/${rows.length} passed (${errs} errored) ===`)
  const fs = await import('node:fs')
  fs.mkdirSync('benchmark/gui', { recursive: true })
  fs.writeFileSync('benchmark/gui/results.json', JSON.stringify({ base: BASE, rows }, null, 2))
  console.log('wrote benchmark/gui/results.json')
  if (ok !== rows.length) process.exitCode = 1
}

main()
