/** Production-mode MAIN app rehearsal. Fixed loopback endpoints, synthetic guests only. */
import { chromium } from 'playwright-core'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
process.env.DATABASE_URL = 'postgres://asuwriter:audit-local-only@127.0.0.1:55439/asuwriter'
const { buildSessionDoc } = await import('../../server/lib/exportDoc')
const { pool } = await import('../../server/db/client')
const API = process.env.DRAFTTRACE_BROWSER_API ?? 'http://127.0.0.1:18190'
assert.ok(['http://127.0.0.1:18190', 'http://127.0.0.1:18191'].includes(API), 'Only the two local audit APIs are permitted')
const browser = await chromium.launch({ channel: 'chrome', headless: true })
const context = await browser.newContext()
const errors: string[] = []
const page = await context.newPage()
page.on('pageerror', e => errors.push(e.message))
const run = randomUUID().slice(0, 8)
const aText = `Audit A ${run}: independent document A contains a complete original paragraph for this regression.`
const bText = `Audit B ${run}: independent document B must never acquire characters from the other document.`
const editable = (p = page) => p.locator('.ProseMirror[contenteditable=true]')
async function ready(p = page) { await editable(p).waitFor({ timeout: 30000 }) }
async function localDocs(p = page): Promise<any[]> {
  return p.evaluate(() => new Promise((resolve, reject) => {
    const request = indexedDB.open('asu-writer')
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const database = request.result
      const read = database.transaction('docs').objectStore('docs').getAll()
      read.onsuccess = () => { database.close(); resolve(read.result) }
      read.onerror = () => { database.close(); reject(read.error) }
    }
  }))
}
async function select(prefix: string, p = page) {
  await p.locator('span.truncate').filter({ hasText: prefix }).click()
  await p.waitForFunction(prefix => document.querySelector('.ProseMirror[contenteditable=true]')?.textContent?.startsWith(prefix), prefix)
  await ready(p)
}
const norm = (s: string) => s.replace(/\s+/g, ' ').trim()
try {
  // Needs the server started with DEMO_ENABLED=1 (the public demo is off by default).
  assert.equal((await context.request.get(`${API}/api/demo/try?nav=client`)).status(), 200)
  // The data notice is per identity on the server: acknowledge it for this guest.
  assert.equal((await context.request.post(`${API}/api/notice/ack`, { data: { version: 1 } })).status(), 200)
  await page.goto(`${API}/write`); await ready()
  await editable().click(); await page.keyboard.type(aText)
  // Switch immediately, without waiting for the autosave debounce.
  await page.getByRole('button', { name: 'New document', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.ProseMirror[contenteditable=true]')?.textContent === '')
  await ready()
  await editable().click(); await page.keyboard.type(bText)
  await select(`Audit A ${run}`)
  assert.equal(norm(await editable().innerText()), aText)
  await editable().click(); await page.keyboard.press('ControlOrMeta+End'); await page.keyboard.type(' A-only continuation.')
  assert.equal(norm(await editable().innerText()), aText + ' A-only continuation.', 'Continuation must enter A before switching')
  const aFinal = aText + ' A-only continuation.'
  await select(`Audit B ${run}`)
  assert.equal(norm(await editable().innerText()), bText)
  await page.waitForTimeout(1000)
  const docs = await localDocs()
  const a = docs.find(d => d.title.startsWith(`Audit A ${run}`))
  const b = docs.find(d => d.title.startsWith(`Audit B ${run}`))
  assert.ok(a?.sessionId && b?.sessionId && a.sessionId !== b.sessionId, JSON.stringify(docs.map(d => ({id:d.id,title:d.title,sessionId:d.sessionId}))))
  assert.ok(JSON.stringify(a.content).includes('A-only continuation'), 'A continuation missing from local autosave')
  assert.ok(!JSON.stringify(a.content).includes(`Audit B ${run}`))
  assert.ok(!JSON.stringify(b.content).includes(`Audit A ${run}`))
  console.log('PASS main app rapid A/B/A switch: local content isolated')

  // Two tabs must not become concurrent writers. Selecting another document
  // releases the first tab's ownership only after durable recording finishes.
  const second = await context.newPage(); second.on('pageerror', e => errors.push(e.message))
  await second.goto(`${API}/write`)
  await second.locator('span.truncate').filter({ hasText: `Audit B ${run}` }).click()
  await second.getByText(/This document is open in another tab/).waitFor({ timeout: 30000 })
  assert.equal(await editable(second).count(), 0)
  await select(`Audit A ${run}`)
  await ready(second)
  assert.equal(norm(await editable(second).innerText()), bText)
  console.log('PASS main app one browser writer and recovered handover')
  // Hold ONLY event acknowledgements while leaving Submit reachable. This
  // catches premature sealing even when the API/network itself is healthy.
  let releaseEvents!: () => void
  const gate = new Promise<void>(resolve => { releaseEvents = resolve })
  let held = false, submitRequests = 0
  await second.route(`**/api/sessions/${b.sessionId}/events`, async route => {
    const response = await route.fetch()
    held = true
    await gate
    await route.fulfill({ response })
  })
  second.on('request', request => {
    if (request.method() === 'POST' && request.url().endsWith(`/api/sessions/${b.sessionId}/submit`)) submitRequests++
  })
  await editable(second).click(); await second.keyboard.press('ControlOrMeta+End')
  await second.keyboard.type(' B-only delayed acknowledgement.')
  const bFinal = bText + ' B-only delayed acknowledgement.'
  const waitUntil = Date.now() + 10000
  while (!held && Date.now() < waitUntil) await second.waitForTimeout(50)
  assert.ok(held, 'Event response must actually be held')
  await second.getByRole('button', { name: 'Submit', exact: true }).click()
  await second.getByRole('button', { name: 'Submit without answering', exact: true }).click()
  try {
    await second.waitForTimeout(1000)
    assert.equal(submitRequests, 0, 'Submit was sent before the event acknowledgement')
    const unsealed = await pool.query('select count(*)::int as n from submissions where session_id=$1', [b.sessionId])
    assert.equal(unsealed.rows[0].n, 0)
  } finally { releaseEvents() }
  await second.getByText('Your work has been submitted.', { exact: true }).waitFor({ timeout: 30000 })
  assert.equal(submitRequests, 1)
  const bReplay = await buildSessionDoc(b.sessionId)
  assert.equal(bReplay.stepsSkipped, 0)
  assert.equal(norm(bReplay.plainText), bFinal)
  assert.ok(!bReplay.plainText.includes(`Audit A ${run}`))
  console.log('PASS reachable Submit waits for event acknowledgements; B replay exact and isolated')
  await second.close()

  // A pending upload must prevent sealing. Keep API observation available
  // through the independent loopback DB while the browser is offline.
  await context.setOffline(true)
  await editable().click(); await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type(' Offline final sentence remains recorded.')
  const expected = aFinal + ' Offline final sentence remains recorded.'
  await page.getByRole('button', { name: 'Submit', exact: true }).click()
  await page.getByRole('button', { name: 'Submit without answering', exact: true }).click()
  await page.getByRole('heading', { name: 'Submission failed', exact: true }).waitFor({ timeout: 45000 })
  const before = await pool.query('select count(*)::int as n from submissions where session_id=$1', [a.sessionId])
  assert.equal(before.rows[0].n, 0)
  // The error footer's text button. Match visible text, not the accessible
  // name: the header's icon-only X has no text, so this stays unambiguous
  // whatever that X is labelled ("Close" made the name locator match two).
  await page.locator('button', { hasText: /^\s*Close\s*$/ }).click()
  await context.setOffline(false)
  await page.getByRole('button', { name: 'Submit', exact: true }).click()
  await page.getByRole('button', { name: 'Submit without answering', exact: true }).click()
  await page.getByText('Your work has been submitted.', { exact: true }).waitFor({ timeout: 30000 })
  const sealed = await pool.query('select content,plain_text from submissions where session_id=$1', [a.sessionId])
  assert.equal(sealed.rowCount, 1)
  assert.equal(norm(sealed.rows[0].plain_text), expected)
  const replay = await buildSessionDoc(a.sessionId)
  assert.equal(replay.stepsSkipped, 0)
  assert.equal(norm(replay.plainText), expected)
  assert.equal(await editable().count(), 0)
  console.log('PASS main app offline submission refused, reconnect drains, sealed replay matches')
  await page.getByRole('button', { name: 'Done', exact: true }).click()
  await page.locator('span.truncate').filter({ hasText: `Audit B ${run}` }).click()
  await page.waitForFunction(text => document.querySelector('.ProseMirror')?.textContent?.startsWith(text), `Audit B ${run}`)
  await page.locator('span.truncate').filter({ hasText: `Audit A ${run}` }).click()
  await page.getByText(/Submitted/).first().waitFor()
  await page.waitForTimeout(500)
  assert.equal(await editable().count(), 0)
  assert.equal(norm(await page.locator('.ProseMirror').innerText()), expected)
  const unchanged = await pool.query('select content,plain_text from submissions where session_id=$1', [a.sessionId])
  assert.deepEqual(unchanged.rows, sealed.rows)
  console.log('PASS main app sealed reopen is exact and unchanged')
  // The guest -> own-report path is retired (demo lockdown): it must stay closed.
  const retired = await context.request.get(`${API}/api/demo/inspect/${a.sessionId}`)
  assert.equal(retired.status(), 410)
  console.log('PASS guest own-report path is closed')
  const versus = await context.request.get(`${API}/api/instructor/sessions/${a.sessionId}/versus`)
  assert.ok([401, 403].includes(versus.status()), 'A guest must not read instructor data for their own session')
  console.log('PASS guest cannot read instructor comparison')
  assert.deepEqual(errors, [])
  console.log('PASS no uncaught main-app browser errors')
} finally { await context.close(); await browser.close(); await pool.end() }
