/** Real Chrome keyboard experiment against a loopback tunnel to an isolated candidate.
 * Plans are fixed before runs; no detector feedback changes input. Not a human study.
 */
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { typeLiteralKey, answerTexts } from '../sim/supplied-answers'
const [configPath] = process.argv.slice(2)
const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'))
assert.equal(cfg.api, 'http://127.0.0.1:18189', 'Only isolated loopback candidate allowed')
const plans = JSON.parse(fs.readFileSync(cfg.plans, 'utf8'))
fs.mkdirSync(cfg.output, { recursive: true })
const browser = await chromium.launch({ channel: 'chrome', headless: true })
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const reports: any[] = []
let next = 0
try {
  await Promise.all(Array.from({ length: Math.min(12, plans.length) }, async () => {
    while (next < plans.length) {
      const plan = plans[next++], context = await browser.newContext(), page = await context.newPage()
      const report: any = { id: plan.id, condition: plan.condition, seed: plan.seed, nominalWpm: plan.wpm,
        plannedMs: plan.keys.at(-1).t, startedAt: new Date().toISOString(), keysTyped: 0,
        backspaces: 0, failedEventPosts: 0, errors: [], pass: false }
      const file = path.join(cfg.output, plan.id + '.json')
      const save = () => fs.writeFileSync(file, JSON.stringify(report, null, 2))
      page.on('pageerror', e => report.errors.push(e.message.slice(0, 200)))
      page.on('response', res => { if (res.request().method() === 'POST' && /\/events$/.test(res.url()) && !res.ok()) report.failedEventPosts++ })
      page.on('requestfailed', req => { if (req.method() === 'POST' && /\/events$/.test(req.url())) report.failedEventPosts++ })
      try {
        const response = page.waitForResponse(r => /\/start$/.test(r.url()) && r.request().method() === 'POST')
        await page.goto(`${cfg.api}/q/${cfg.entryToken}`)
        await page.locator('#quiz-name').fill(`SYNTHETIC ${plan.id}`)
        await page.getByRole('button', { name: 'Begin', exact: true }).click()
        const start = await response; assert.equal(start.status(), 200)
        const data = await start.json(); assert.equal(data.session.assignmentId, cfg.assignmentId)
        report.sessionId = data.session.id; save()
        await page.locator('.ProseMirror[contenteditable="true"]').waitFor()
        await sleep(5000)
        await page.locator('.ProseMirror > blockquote').first().locator('xpath=following-sibling::p[1]').click()
        await page.keyboard.press('Home')
        let previous = 0, expected = ''
        for (const key of plan.keys) {
          await sleep(key.t - previous); previous = key.t
          const typed = await typeLiteralKey(page, 0, key, expected); expected = typed.expected
          report.keysTyped++; if (key.kind === 'backspace') report.backspaces++
          if (report.keysTyped % 200 === 0) save()
        }
        assert.equal(expected, plan.text)
        await sleep(2500)
        const local = await page.evaluate(sid => JSON.parse(localStorage.getItem(`quiz-doc-${sid}`) ?? 'null'), report.sessionId)
        assert.deepEqual(answerTexts(local), [plan.text])
        await page.getByRole('button', { name: 'Submit', exact: true }).first().click()
        await page.getByRole('dialog').getByRole('button', { name: 'Submit', exact: true }).click()
        await page.getByText('Your answers are in.', { exact: true }).waitFor({ timeout: 60000 })
        const replay = await context.request.get(`${cfg.api}/api/sessions/${report.sessionId}/doc`)
        assert.equal(replay.status(), 200)
        const doc = await replay.json(); assert.deepEqual(answerTexts(doc.content), [plan.text])
        assert.deepEqual(doc.content, local)
        assert.equal(report.failedEventPosts, 0); assert.deepEqual(report.errors, [])
        report.pass = true; report.exactAnswers = true
      } catch (e) {
        report.errors.push(e instanceof Error ? e.message.split('\n')[0].slice(0, 200) : 'Run failed')
        await page.screenshot({ path: path.join(cfg.output, plan.id + '-failure.png') }).catch(() => {})
      } finally {
        report.finishedAt = new Date().toISOString(); save(); reports.push(report); await context.close()
        console.log(JSON.stringify({ id: report.id, pass: report.pass, keys: report.keysTyped, errors: report.errors }))
      }
    }
  }))
} finally { await browser.close() }
fs.writeFileSync(path.join(cfg.output, 'summary.json'), JSON.stringify({ total: reports.length, passed: reports.filter(r => r.pass).length, reports }, null, 2))
if (reports.some(r => !r.pass)) process.exitCode = 1
