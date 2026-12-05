/** All original pilot reports against an isolated restored backend and built SPA. */
import fs from 'node:fs'
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
const [evaluationPath, envPath, output] = process.argv.slice(2)
const expected = JSON.parse(fs.readFileSync(evaluationPath, 'utf8'))
const env = Object.fromEntries(fs.readFileSync(envPath, 'utf8').trim().split('\n').map(line => { const i = line.indexOf('='); return [line.slice(0, i), line.slice(i + 1)] }))
const api = 'http://127.0.0.1:18192'
const browser = await chromium.launch({ channel: 'chrome', headless: true })
const context = await browser.newContext()
const login = await context.request.post(`${api}/api/auth/admin-login`, { form: { token: env.ADMIN_LOGIN_TOKEN } })
assert.ok(login.ok(), 'Local instructor authentication failed')
const page = await context.newPage(), errors = [], rows = []
page.on('pageerror', error => errors.push(error.message))
try {
  for (const row of expected.rows) {
    const response = page.waitForResponse(r => r.url().endsWith(`/api/instructor/sessions/${row.sessionId}`))
    await page.goto(`${api}/instructor/sessions/${row.sessionId}`)
    const res = await response; assert.equal(res.status(), 200)
    const detail = await res.json()
    assert.equal(detail.events.length, row.events)
    assert.equal(detail.snapshots.length, row.snapshots)
    // Wait for computed provenance/report hydration, including the animated count.
    await page.waitForFunction(words => document.querySelector('div.absolute.text-center > div.text-3xl')?.textContent?.trim() === words, row.words.toLocaleString())
    await page.locator('.ProseMirror').waitFor()
    const panel = page.locator('section[aria-labelledby="typing-automation-heading"]')
    await panel.getByText(row.status, { exact: true }).waitFor()
    // No pilot report may show a fired headline. This literal must equal
    // TYPING_AUTOMATION_STATUS.fired in src/lib/typingCadence.ts (this .mjs
    // cannot import TypeScript); test/typingCadence.test.ts pins the two together.
    assert.equal(await panel.getByText('Typing timing matched an automation check', { exact: true }).count(), 0)
    if (row.ordinal < 3) {
      await panel.getByRole('button', { name: 'Inspect recording' }).click()
      await page.getByTitle('Jump to start (Home)').click()
      await page.getByTitle('Step forward (→)').click()
      await page.getByTitle('Play (Space)').click()
      await page.getByTitle('Pause (Space)').click()
    }
    rows.push({ ordinal: row.ordinal, status: row.status, events: detail.events.length })
    if (rows.length % 10 === 0) console.log(JSON.stringify({ checked: rows.length }))
  }
  assert.equal(rows.length, 81); assert.deepEqual(errors, [])
  fs.writeFileSync(output, JSON.stringify({ generatedAt: new Date().toISOString(), candidateApi: api,
    reports: rows.length, events: rows.reduce((n, r) => n + r.events, 0), errors,
    flagged: 0, replayControlsChecked: 3, rows }, null, 2) + '\n')
  console.log('PASS: all 81 persisted pilot reports match the full detector audit')
} finally { await browser.close() }
