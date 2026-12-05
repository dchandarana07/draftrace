/** Quick screenshot helper: npx tsx scripts/dev-shot.ts <url> <out.png> [width] [height] [full] [clickText] */
import { chromium } from 'playwright-core'
const [url, out, w = '1440', h = '900', full = '', clickText = ''] = process.argv.slice(2)
async function main() {
  const b = await chromium.launch({ channel: 'chrome', headless: true })
  const ctx = await b.newContext({ viewport: { width: +w, height: +h } })
  await ctx.addInitScript(() => { try { localStorage.setItem('asu_onboarding_student_v1', '1'); localStorage.setItem('asu_onboarding_instructor_v1', '1') } catch {} })
  const p = await ctx.newPage()
  await p.goto(url, { waitUntil: 'networkidle', timeout: 45000 }).catch(() => p.goto(url, { waitUntil: 'domcontentloaded' }))
  if (clickText) {
    const btn = p.getByRole('button', { name: clickText })
    if (await btn.isVisible().catch(() => false)) { await btn.click(); await p.waitForTimeout(600) }
  }
  await p.waitForTimeout(3200)
  await p.screenshot({ path: out, fullPage: full === 'full' })
  console.log('saved', out)
  await b.close()
}
main()
