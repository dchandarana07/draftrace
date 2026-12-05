/**
 * Instructor walkthrough in a real browser (Playwright): sign in with the
 * admin token, create a quiz from the UI, read the entry link back, open the
 * class list and one report, download a DOCX. Screenshots go to --out.
 *
 *   DRAFTTRACE_SIM_ALLOW_REMOTE=1 API=https://host ADMIN_TOKEN=... npx tsx scripts/sim/instructor.ts [--out shots-instr] [--channel chrome]
 *
 * Purpose and target: a UI walkthrough used alongside the simulators that
 * evaluate DraftTrace's recording and typing-rhythm indicators, on a
 * deployment you operate. It refuses any non-loopback target unless
 * DRAFTTRACE_SIM_ALLOW_REMOTE=1 is set (and then requires https).
 */
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import { requireSimTarget } from './targetGuard'

const API = (process.env.API ?? 'http://localhost:8080').replace(/\/$/, '')
requireSimTarget(API) // before any request or browser launch: loopback only unless DRAFTTRACE_SIM_ALLOW_REMOTE=1
const TOKEN = process.env.ADMIN_TOKEN ?? ''
const args = process.argv.slice(2)
const flag = (k: string, d?: string) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d }
const OUT = flag('out', 'shots-instr')!
const CHANNEL = flag('channel')
mkdirSync(OUT, { recursive: true })
if (!TOKEN) { console.error('ADMIN_TOKEN required'); process.exit(2) }

const shot = async (page: import('playwright').Page, name: string) => { await page.screenshot({ path: `${OUT}/${name}.png`, fullPage: true }); console.log(`  shot ${name}`) }
const fail: string[] = []
const check = (ok: boolean, what: string) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${what}`); if (!ok) fail.push(what) }

async function main() {
  const browser = await chromium.launch({ headless: true, channel: CHANNEL as 'chrome' | undefined })
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => console.log('  pageerror:', String(e).slice(0, 160)))

  // 1. sign in
  await page.goto(`${API}/api/auth/admin-login`)
  await page.fill('input[name=token]', TOKEN)
  await Promise.all([page.waitForURL(/\/instructor/, { timeout: 20_000 }), page.click('button')])
  check(page.url().includes('/instructor'), `signed in → ${page.url()}`)
  await page.waitForTimeout(1500)
  await shot(page, '01-instructor-home')
  // First-run onboarding tour (4 steps) overlays the page; a real instructor
  // clicks through or closes it. Close it, and note that it appeared.
  const tourClose = page.locator('div.fixed.inset-0 button[title="Close"], div.fixed.inset-0 button:has(svg)').first()
  if (await tourClose.count()) { console.log('  onboarding tour shown — closing'); await tourClose.click(); await page.waitForTimeout(500) }
  check((await page.locator('div.fixed.inset-0').count()) === 0, 'onboarding tour dismissed')

  // 2. create a quiz from the UI
  const newQuiz = page.getByRole('button', { name: /new quiz/i })
  check(await newQuiz.count() > 0, 'New quiz button present')
  await newQuiz.first().click()
  await page.waitForTimeout(600)
  await shot(page, '02-new-quiz-dialog')
  const title = `UI-created quiz ${new Date().toISOString().slice(0, 16)}`
  await page.fill('input[placeholder*="Quiz 1"]', title)
  const q1 = page.locator('textarea[placeholder="Question 1"]')
  check(await q1.count() > 0, 'question 1 field present')
  await q1.fill('Q1 (UI): explain what makes a prompt effective.')
  if (await page.locator('textarea[placeholder="Question 2"]').count() === 0) await page.getByRole('button', { name: /add question/i }).click()
  await page.locator('textarea[placeholder="Question 2"]').fill('Q2 (UI): what would you change about your prompt?')
  const timeLimit = page.locator('input[type=number]').first()
  await timeLimit.fill('15')
  const publish = page.locator('label:has-text("ublish") input[type=checkbox]')
  if (await publish.count() && !(await publish.isChecked())) await publish.check()
  await shot(page, '03-new-quiz-filled')
  const createBtn = page.getByRole('button', { name: /^create/i }).last()
  check(await createBtn.count() > 0, 'Create button present')
  await createBtn.click()
  await page.waitForTimeout(2500)
  await shot(page, '04-after-create')
  const body = await page.textContent('body')
  const link = (body ?? '').match(/https?:\/\/[^\s"']+\/q\/[A-Za-z0-9_-]{8,}/)?.[0]
    ?? (await page.locator('a[href*="/q/"], input[value*="/q/"], code:has-text("/q/")').first().evaluate((el) => (el as HTMLInputElement).value ?? el.textContent ?? '').catch(() => ''))
  check(!!link && link.includes('/q/'), `entry link visible after create: ${link}`)
  check((body ?? '').includes(title), 'new quiz appears in the list')

  // 3. the entry link works for a student (waiting room / name screen)
  if (link) {
    const s = await ctx.newPage()
    await s.goto(link)
    await s.waitForTimeout(1500)
    await shot(s, '05-student-entry')
    const t = (await s.textContent('body')) ?? ''
    check(/name|begin|quiz/i.test(t), 'student entry page renders')
    await s.close()
  }

  // 4. open the class list of the rehearsal quiz + one report
  await page.goto(`${API}/instructor`)
  await page.waitForTimeout(1200)
  const rehearsal = page.getByText(/Rehearsal quiz \(AWS\)/).first()
  if (await rehearsal.count()) {
    await rehearsal.click(); await page.waitForTimeout(2000)
    await shot(page, '06-class-list')
    const row = page.locator('a[href*="/instructor/sessions/"]').first()
    check(await row.count() > 0, 'class list has session rows')
    if (await row.count()) {
      await row.click(); await page.waitForTimeout(2500)
      await shot(page, '07-session-report')
      const rep = (await page.textContent('body')) ?? ''
      check(/typed|paste|ai|replay|timeline|words/i.test(rep), 'report page shows attribution content')
      // 5. DOCX download from the report page, if a download control exists
      const dl = page.getByRole('button', { name: /docx|download/i }).first()
      if (await dl.count()) {
        const [d] = await Promise.all([page.waitForEvent('download', { timeout: 20_000 }).catch(() => null), dl.click()])
        check(!!d, `download produced: ${d?.suggestedFilename()}`)
      } else console.log('  (no download control on the report page — skipped)')
    }
  } else console.log('  (rehearsal quiz not found in list — skipped)')

  await browser.close()
  console.log(fail.length ? `\nFAIL: ${fail.join('; ')}` : '\nPASS — instructor walkthrough')
  process.exit(fail.length ? 1 : 0)

}
main().catch((e) => { console.error(e); process.exit(1) })
