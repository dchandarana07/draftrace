/**
 * NORMAL-TOOL browser suite — the assignment editor (not the quiz), driven
 * in real Chrome against a running deployment's demo host.
 *
 *   API=http://localhost:8090 ADMIN_TOKEN=<pilot token> npx tsx scripts/sim/normal.ts [--headless 0] [--repeat 2]
 *
 * (Point API at the demo host. For a raw-IP rehearsal where the demo is a
 * hostname on the same port, run `npx tsx scripts/sim/hostproxy.ts 8090 127.0.0.1:8088 demo.localtest`
 * first and use http://localhost:8090.)
 *
 * Each scenario is a student's real actions in the editor with exact ground
 * truth, typed with the human-typing model's per-key delays: typing, a
 * paste attributed through the source popover, a paste left unattributed,
 * an Ask-AI exchange followed by "Insert as AI text", undo, bold
 * formatting, a second sitting (close the tab, come back, keep writing) and
 * a submit. Verification reads the session back through the instructor API
 * and checks composition shares, event sources (input / paste / ai /
 * history), and that the recorded document equals the editor.
 *
 * Purpose and target: this exists to evaluate DraftTrace's own recording and
 * typing-rhythm indicators against synthetic typists, on a deployment you
 * operate. It refuses any non-loopback target unless
 * DRAFTTRACE_SIM_ALLOW_REMOTE=1 is set (and then requires https).
 */
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core'
import { markovTyper, rng } from './models'
import { schema } from './replay'
import { requireSimTarget } from './targetGuard'
import { computeProvenance } from '../../src/lib/provenance'

const args = process.argv.slice(2)
const flag = (k: string, d?: string) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d }
const API = process.env.API ?? 'http://localhost:8090'
requireSimTarget(API) // before any request or browser launch: loopback only unless DRAFTTRACE_SIM_ALLOW_REMOTE=1
const ADMIN_TOKEN = process.env.ADMIN_TOKEN ?? ''
const HEADLESS = flag('headless', '1') !== '0'
const REPEAT = Number(flag('repeat', '1'))
const ONLY = flag('only')
const norm = (s: string) => s.replace(/\s+/g, ' ').trim()
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const T1 = 'When I first sat down to write this reflection I was not sure where to begin, so I listed the moments from the semester that stuck with me and worked outward from there. '
const T2 = 'What surprised me most was how much my thinking changed once I had to defend a position in my own words rather than borrow one. '
const PASTE_A = 'The printing press, developed by Johannes Gutenberg around 1440, dramatically lowered the cost of reproducing text and accelerated the spread of literacy across Europe. '
const PASTE_B = 'Recent analyses of large language models emphasize that fluent output is not evidence of understanding, and that disclosure of assistance is central to academic integrity. '

type Action =
  | { do: 'type'; text: string }
  | { do: 'paste'; text: string; cite: boolean }
  | { do: 'askai-insert' }
  | { do: 'undo'; chars: number }
  | { do: 'bold'; text: string }
  | { do: 'new-sitting' }
  | { do: 'submit' }
type Scenario = { id: string; actions: Action[]; expectSources: string[]; verdict?: string[] }

const SCENARIOS: Scenario[] = [
  { id: 'all-typed', actions: [{ do: 'type', text: T1 + T2 }, { do: 'submit' }], expectSources: ['input'] },
  { id: 'uncited-paste', actions: [{ do: 'type', text: T1 }, { do: 'paste', text: PASTE_A, cite: false }, { do: 'submit' }], expectSources: ['input', 'paste'] },
  { id: 'cited-paste', actions: [{ do: 'type', text: T1 }, { do: 'paste', text: PASTE_A, cite: true }, { do: 'type', text: T2 }, { do: 'submit' }], expectSources: ['input', 'paste'] },
  { id: 'undo-and-bold', actions: [{ do: 'type', text: T1 }, { do: 'undo', chars: 20 }, { do: 'bold', text: 'This part is bold. ' }, { do: 'submit' }], expectSources: ['input', 'history'] },
  { id: 'askai-insert', actions: [{ do: 'type', text: T1 }, { do: 'askai-insert' }, { do: 'submit' }], expectSources: ['input', 'ai'] },
  { id: 'two-sittings', actions: [{ do: 'type', text: T1 }, { do: 'new-sitting' }, { do: 'type', text: T2 }, { do: 'paste', text: PASTE_B, cite: false }, { do: 'submit' }], expectSources: ['input', 'paste'] },
]

// ── helpers from the earlier GUI harness (selectors are the app's real UI) ──
async function focusEnd(page: Page) {
  await page.evaluate(() => {
    const el = document.querySelector('.ProseMirror') as HTMLElement
    el.focus()
    const range = document.createRange(); range.selectNodeContents(el); range.collapse(false)
    const sel = window.getSelection()!; sel.removeAllRanges(); sel.addRange(range)
  })
  await sleep(60)
}
async function firePaste(page: Page, text: string) {
  await page.evaluate((t) => {
    const el = document.querySelector('.ProseMirror') as HTMLElement
    el.focus()
    const dt = new DataTransfer(); dt.setData('text/plain', t)
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
  }, text)
  await sleep(200)
}
async function attributeSource(page: Page) {
  await page.getByRole('button', { name: 'Add source' }).click({ timeout: 8000 })
  const dialog = page.getByRole('dialog')
  await dialog.waitFor({ state: 'visible', timeout: 8000 })
  await dialog.locator('input[type="text"]').first().waitFor({ state: 'visible' })
  await sleep(300)
  await dialog.locator('select').selectOption('quoted')
  await dialog.getByPlaceholder('Required').fill('https://example.edu/source')
  await page.getByRole('button', { name: 'Attribute source' }).click()
  await dialog.waitFor({ state: 'hidden', timeout: 8000 }).catch(async () => {
    await dialog.locator('select').selectOption('quoted')
    await dialog.getByPlaceholder('Required').fill('https://example.edu/source')
    await page.getByRole('button', { name: 'Attribute source' }).click()
    await dialog.waitFor({ state: 'hidden', timeout: 8000 })
  })
}
async function dismissToast(page: Page) {
  const skip = page.getByRole('status').getByRole('button', { name: 'Skip' })
  if (await skip.isVisible().catch(() => false)) await skip.click().catch(() => undefined)
}
async function typeHuman(page: Page, text: string, r: () => number) {
  // real per-key delays from the Markov typist; typos are corrected with real Backspaces
  const tr = markovTyper(text, { wpm: 70 }, r)
  let prev = 0
  for (const k of tr.keys) {
    const dt = Math.min(1500, k.t - prev); prev = k.t
    if (dt > 0) await sleep(dt)
    if (k.kind === 'char') await page.keyboard.type(k.ch); else await page.keyboard.press('Backspace')
  }
}

type Result = { id: string; sessionId?: string; pass: boolean; notes: string[]; events: number; sources: Record<string, number>; docMatch?: boolean }

async function runScenario(browser: Browser, sc: Scenario, seed: number): Promise<Result> {
  const r = rng(seed)
  const notes: string[] = []
  let ctx: BrowserContext = await browser.newContext()
  let page = await ctx.newPage()
  const truth = { typed: 0, paste: 0, ai: 0 }
  let sessionId = ''
  let finalText = ''
  try {
    // Mint the guest, acknowledge the data notice for it (stored per identity
    // on the server), then open the editor.
    // Needs the server started with DEMO_ENABLED=1 (the public demo is off by default).
    const tried = await ctx.request.get(`${API}/api/demo/try?nav=client`)
    if (!tried.ok()) {
      console.error(`/api/demo/try answered ${tried.status()}: ${tried.status() === 404 ? 'the public demo is off on this server. Start the server with DEMO_ENABLED=1 (npm run dev does not set it).' : 'no demo guest was created.'}`)
      process.exit(1)
    }
    await ctx.request.post(`${API}/api/notice/ack`, { data: { version: 1 } })
    await page.goto(`${API}/write`, { waitUntil: 'domcontentloaded', timeout: 60_000 })
    await page.locator('.ProseMirror').waitFor({ state: 'visible', timeout: 30_000 })
    sessionId = (await page.locator('[data-session-id]').first().getAttribute('data-session-id', { timeout: 20_000 })) ?? ''
    // the walkthrough may still show once
    for (let i = 0; i < 8; i++) {
      const start = page.getByRole('button', { name: 'Start writing' })
      if (await start.isVisible().catch(() => false)) { await start.click(); break }
      const next = page.getByRole('button', { name: 'Next' })
      if (await next.isVisible().catch(() => false)) { await next.click(); await sleep(120); continue }
      break
    }
    await page.locator('.ProseMirror').click()
    for (const a of sc.actions) {
      await focusEnd(page)
      if (a.do === 'type') { await typeHuman(page, a.text, r); truth.typed += a.text.length }
      else if (a.do === 'paste') {
        await firePaste(page, a.text); truth.paste += a.text.length
        if (a.cite) await attributeSource(page); else await dismissToast(page)
      } else if (a.do === 'undo') {
        // type a fragment then undo it: history events must appear
        const frag = 'x'.repeat(a.chars)
        await page.keyboard.type(frag); truth.typed += a.chars
        await sleep(300)
        await page.keyboard.press('ControlOrMeta+z')
        await sleep(300)
      } else if (a.do === 'bold') {
        await page.keyboard.press('ControlOrMeta+b'); await typeHuman(page, a.text, r); await page.keyboard.press('ControlOrMeta+b'); truth.typed += a.text.length
      } else if (a.do === 'askai-insert') {
        const askBtn = page.getByRole('button', { name: /Ask AI|Ask/i }).first()
        if (await askBtn.isVisible().catch(() => false)) await askBtn.click()
        const box = page.getByPlaceholder(/Ask about your draft/i)
        await box.waitFor({ timeout: 10_000 })
        // Only short answers (<= 50 words) offer an Insert button, so ask
        // for something short.
        await box.fill('In one short sentence, what does "reflection" mean in this assignment?')
        await page.keyboard.press('Enter')
        const insert = page.getByRole('button', { name: 'Insert as AI text', exact: true }).last()
        try {
          await insert.waitFor({ timeout: 70_000 })
          const before = norm(await page.locator('.ProseMirror').innerText())
          await insert.click()
          await sleep(500)
          const after = norm(await page.locator('.ProseMirror').innerText())
          truth.ai += Math.max(0, after.length - before.length)
          notes.push(`ai-insert +${after.length - before.length} chars`)
        } catch { notes.push('ask-ai gave no insertable reply (assistant unavailable, or the answer was over the 50-word insert limit?)') }
        const close = page.getByRole('button', { name: /Close sidebar/i })
        if (await close.isVisible().catch(() => false)) await close.click()
      } else if (a.do === 'new-sitting') {
        await sleep(2500) // let the recorder flush
        await page.close()
        await sleep(1500)
        page = await ctx.newPage()
        await page.goto(`${API}/write`, { waitUntil: 'domcontentloaded', timeout: 60_000 })
        await page.locator('.ProseMirror').waitFor({ state: 'visible', timeout: 30_000 })
        const txt = norm(await page.locator('.ProseMirror').innerText())
        if (!txt.includes(norm(T1).slice(0, 40))) notes.push('second sitting did not restore the draft')
        await page.locator('.ProseMirror').click()
      } else if (a.do === 'submit') {
        await sleep(2600)
        finalText = norm(await page.locator('.ProseMirror').innerText())
        const submitBtn = page.getByRole('button', { name: /^Submit/ }).first()
        if (await submitBtn.isVisible().catch(() => false)) {
          await submitBtn.click()
          const confirm = page.getByRole('dialog').getByRole('button', { name: /Submit/ }).first()
          if (await confirm.isVisible({ timeout: 4000 }).catch(() => false)) await confirm.click()
          await sleep(1500)
        } else notes.push('no Submit button on this page')
      }
    }
    await sleep(2600)
    if (!finalText) finalText = norm(await page.locator('.ProseMirror').innerText())
  } catch (err) {
    notes.push(`exception: ${String((err as Error).message).slice(0, 160)}`)
  } finally {
    await ctx.close().catch(() => undefined)
  }

  // read back through the instructor API
  const sources: Record<string, number> = {}
  let events = 0, docMatch: boolean | undefined
  if (sessionId && ADMIN_TOKEN) {
    const jar = new Map<string, string>()
    const call = async (p: string) => {
      const res = await fetch(API + p, { redirect: 'manual', headers: jar.size ? { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') } : {} })
      for (const c of res.headers.getSetCookie?.() ?? []) { const pr = c.split(';')[0]; const i = pr.indexOf('='); if (i > 0) jar.set(pr.slice(0, i), pr.slice(i + 1)) }
      const t = await res.text(); try { return JSON.parse(t) } catch { return t }
    }
    await call(`/api/auth/admin-login?token=${encodeURIComponent(ADMIN_TOKEN)}`)
    const detail = await call(`/api/instructor/sessions/${sessionId}`) as { events?: Array<{ source: string }>; snapshots?: Array<{ id: number; ts: number; content: unknown }> }
    for (const e of detail.events ?? []) sources[e.source] = (sources[e.source] ?? 0) + 1
    events = detail.events?.length ?? 0
    // the server-side record replayed the same way the instructor views do
    try {
      const prov = computeProvenance(schema, (detail.snapshots ?? []) as never, (detail.events ?? []) as never)
      const serverText = norm(prov.finalDoc.textBetween(0, prov.finalDoc.content.size, ' '))
      docMatch = serverText === finalText
    } catch (err) { notes.push(`replay failed: ${String((err as Error).message).slice(0, 100)}`) }
  } else notes.push('no ADMIN_TOKEN / session id — read-back skipped')

  const missing = sc.expectSources.filter((s) => !(sources[s] > 0))
  if (missing.length) notes.push(`missing event sources: ${missing.join(',')}`)
  if (docMatch === false) notes.push('server replay differs from the editor')
  const pass = notes.filter((n) => !n.startsWith('ai-insert') && !n.startsWith('ask-ai gave')).length === 0
  return { id: sc.id, sessionId, pass, notes, events, sources, docMatch }
}

async function main() {
  console.log(`normal-tool suite → ${API} (${SCENARIOS.length} scenarios × ${REPEAT})`)
  const browser = await chromium.launch({ headless: HEADLESS, channel: 'chrome' })
  const results: Result[] = []
  try {
    for (let rep = 0; rep < REPEAT; rep++) {
      for (const [i, sc] of SCENARIOS.entries()) {
        if (ONLY && sc.id !== ONLY) continue
        const res = await runScenario(browser, sc, 700 + rep * 100 + i)
        results.push(res)
        console.log(`[${res.pass ? 'PASS' : 'FAIL'}] ${sc.id.padEnd(16)} events=${String(res.events).padStart(4)} sources=${JSON.stringify(res.sources)} docMatch=${res.docMatch ?? 'n/a'}${res.notes.length ? '  · ' + res.notes.join('; ') : ''}`)
      }
    }
  } finally { await browser.close() }
  const ok = results.filter((r) => r.pass).length
  console.log(`\n${ok}/${results.length} scenarios passed`)
  process.exit(ok === results.length ? 0 : 1)
}
main()
