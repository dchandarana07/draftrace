/** Real-browser check of the coding record pages, against the fixture preview.
 * Start Vite first, then:
 *   npx vite --port 5199 --strictPort --open false
 *   CODE_RECORD_BASE=http://localhost:5199 node test/code-record-browser.mjs
 * Covers scrubbing, opening a paste, runs, the long attempt's responsiveness,
 * the roster, and narrow widths; and how the record states what it cannot
 * vouch for: late arrivals, test counts beyond the visible tests, run output
 * not kept, file names the runner refuses, and names typed on the link.
 */
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'

const base = process.env.CODE_RECORD_BASE ?? 'http://localhost:5199'
if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(base).hostname)) throw new Error('Only a loopback server is allowed.')
const browser = await chromium.launch({ ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }), headless: true })
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, timezoneId: 'America/Phoenix' })
const page = await context.newPage()
page.setDefaultTimeout(15_000)
const errors = []
page.on('pageerror', (e) => errors.push(e.message))
const open = async (v, extra = '') => {
  await page.goto(`${base}/code-preview.html?v=${v}${extra}`)
  await page.getByRole('slider', { name: 'Position in the record' }).waitFor()
  // The app's own dev overlay (unrelated modules) must not cover the page.
  await page.evaluate(() => document.querySelectorAll('vite-error-overlay').forEach((e) => e.remove()))
}
const slider = () => page.getByRole('slider', { name: 'Position in the record' })
const value = async () => Number(await slider().getAttribute('aria-valuenow'))
const code = (file) => page.getByRole('region', { name: new RegExp(`^${file.replace('.', '\\.')} at event`) }).locator('pre')

try {
  /* ── Scrubbing ── */
  await open('pastes')
  const n = Number(await slider().getAttribute('aria-valuemax'))
  assert(n > 100, 'fixture has events')
  assert.equal(await value(), n, 'opens on the final files')
  assert.match(await code('main.js').textContent(), /for \(const r of averages\(rows\)\)/)
  await slider().focus()
  await page.keyboard.press('Home')
  assert.equal(await value(), 0)
  const starter = await code('main.js').textContent()
  assert(!starter.includes('splitCsvLine'), 'position 0 shows the starter')
  assert.match(await page.getByText('The starter files, before the first event.').textContent(), /starter/)
  await page.keyboard.press('ArrowRight')
  assert.equal(await value(), 1)
  // Drag across the track: the position follows the pointer and the code follows the position.
  const box = await slider().boundingBox()
  await page.mouse.move(box.x + 2, box.y + 20)
  await page.mouse.down()
  const seen = new Set()
  for (let k = 1; k <= 10; k++) {
    await page.mouse.move(box.x + (box.width * k) / 10 - 2, box.y + 20, { steps: 2 })
    seen.add(await value())
  }
  await page.mouse.up()
  assert(seen.size >= 6, `dragging moves through the record (${[...seen].join(',')})`)
  assert(await value() > n * 0.9, 'dragged to the end')
  await page.mouse.click(box.x + box.width * 0.35, box.y + 20)
  const mid = await value()
  assert(mid > 0 && mid < n, `clicked into the middle (${mid})`)
  const midText = await code('main.js').textContent()
  assert.notEqual(midText, starter)
  console.log(`Scrubbed: ${seen.size} positions while dragging, clicked to ${mid} of ${n}`)

  /* ── Opening a paste ── */
  await page.getByRole('tab', { name: /Insertions/ }).click()
  await page.getByRole('button', { name: /Pasted from outside.*?\d+ characters, 19 lines/ }).click()
  const detail = page.getByRole('region', { name: 'Insertion detail' })
  await detail.waitFor()
  assert.match(await detail.textContent(), /Adapted from the MDN page on parsing CSV/)
  assert.match(await detail.getByRole('region', { name: 'Inserted text' }).locator('pre').textContent(), /^function splitCsvLine\(line\) \{/)
  assert.match(await detail.textContent(), /All \d+ characters still in the final files/)
  const atPaste = await value()
  assert(atPaste > 0 && atPaste < n / 2, 'the playhead moved to just after the paste')
  assert.match(await code('main.js').textContent(), /function splitCsvLine/)
  assert(!(await code('main.js').textContent()).includes('averages'), 'and not later')
  assert.match(await page.locator('main').textContent(), /Pasted \d+ characters from outside the workspace/)
  // Underlined in the code view.
  assert((await page.locator('.cr-code .is-picked').count()) > 0)
  await detail.getByRole('button', { name: /^main\.js:6–24$/ }).click()
  assert.equal(await value(), n, '"where it is now" shows the final files')
  await detail.getByRole('button', { name: 'All insertions' }).click()
  // The AI paste: partly rewritten, with its note.
  await page.getByRole('button', { name: /Pasted from outside.*?\d+ characters, 10 lines/ }).click()
  assert.match(await detail.textContent(), /\d+ of \d+ characters still in the final files/)
  assert.match(await detail.textContent(), /An AI tool/)
  // Clicking pasted text in the code opens its insertion.
  await detail.getByRole('button', { name: 'All insertions' }).click()
  await slider().focus()
  await page.keyboard.press('End')
  await page.waitForTimeout(250) // let syntax colouring settle so the spans are not replaced mid-click
  await page.locator('.cr-code [data-seq]').first().click()
  await detail.waitFor()
  console.log('Opened pastes from the list and from the code; survival and notes shown')

  /* ── Runs ── */
  await page.getByRole('tab', { name: /Runs/ }).click()
  await page.getByRole('button', { name: /Tests: 2 of 2 passed/ }).click()
  assert.match(await page.getByRole('tabpanel').textContent(), /quoted names/)
  await page.getByRole('button', { name: /The assignment’s tests \(3\)/ }).click()
  assert.match(await page.getByRole('tabpanel').textContent(), /blank scores.*hidden from students/s)
  assert(await value() >= n - 2, 'moved to the moment the run finished')
  console.log('Opened a run with test results')

  /* ── Play ── */
  await slider().focus()
  await page.keyboard.press('Home')
  await page.getByRole('button', { name: 'Play' }).click()
  await page.waitForFunction(() => Number(document.querySelector('[role=slider]').getAttribute('aria-valuenow')) > 20)
  await page.getByRole('button', { name: 'Pause' }).click()
  // A frame already in flight when Pause is clicked may still land; read after it has.
  await page.waitForTimeout(200)
  const paused = await value()
  await page.waitForTimeout(300)
  assert.equal(await value(), paused, 'pause holds the position')
  console.log(`Played to ${paused} and paused`)

  /* ── Long attempt: build and scrub cost ── */
  const t0 = Date.now()
  await open('long', '&n=80')
  const loadMs = Date.now() - t0
  const ln = Number(await slider().getAttribute('aria-valuemax'))
  assert(ln > 20_000, `long fixture has ${ln} events`)
  await slider().focus()
  const steps = []
  for (const key of ['Home', 'End', 'PageDown', 'PageDown', 'PageUp', 'Home', 'End']) {
    const s = Date.now()
    await page.keyboard.press(key)
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
    steps.push(Date.now() - s)
  }
  const lb = await slider().boundingBox()
  const s0 = Date.now()
  await page.mouse.move(lb.x + 1, lb.y + 20)
  await page.mouse.down()
  for (let k = 1; k <= 30; k++) await page.mouse.move(lb.x + (lb.width * k) / 30 - 1, lb.y + 20)
  await page.mouse.up()
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
  const dragMs = (Date.now() - s0) / 30
  console.log(`Long attempt: ${ln} events, page ready in ${loadMs} ms; jumps ${steps.join('/')} ms; drag ${dragMs.toFixed(0)} ms per move`)
  assert(Math.max(...steps) < 400, 'a jump anywhere stays under 400 ms')
  assert(dragMs < 120, 'dragging stays responsive')

  /* ── Roster ── */
  await page.goto(`${base}/code-preview.html?v=roster`)
  await page.getByRole('table').waitFor()
  assert.equal(await page.getByRole('row').count(), 33)
  const firstName = await page.getByRole('row').nth(1).getByRole('link').textContent()
  assert.equal(firstName, 'Aaliyah Brooks', 'name order by default')
  const inProgress = Number((await page.getByRole('button', { name: /In progress/ }).textContent()).match(/\d+/)[0])
  await page.getByRole('button', { name: /In progress/ }).click()
  assert.equal(await page.getByRole('row').count(), inProgress + 1)
  await page.getByRole('button', { name: /^All/ }).click()
  // Names typed on the link: said once, and attempts under one name are marked on each row, in start order.
  const table = page.getByRole('table')
  assert.match(await page.locator('main').textContent(), /Names on attempts started from the student link are what was typed there, not checked against anything/)
  const mei = table.getByRole('row').filter({ hasText: 'Mei Lin' })
  assert.equal(await mei.count(), 3)
  for (let k = 0; k < 3; k++) assert.match(await mei.nth(k).textContent(), new RegExp(`${k + 1} of 3 attempts under this name · started`))
  assert.match(await mei.nth(2).textContent(), /summary being worked out · \d+ events so far/)
  // A name from an account says so; typed names carry no such mark.
  assert.match(await table.getByRole('row').filter({ hasText: 'Priya Natarajan' }).textContent(), /name from a signed-in account/)
  assert.equal(await table.getByText('name from a signed-in account').count(), 1)
  assert.match(await mei.nth(0).textContent(), /summary covers \d+ of \d+ events, as of/)
  // Runs: "none" as on the record; test counts attributed and bounded.
  assert.match(await table.getByRole('row').filter({ hasText: 'Sam Whitfield' }).textContent(), /chnonenonenone20 s/)
  assert.match(await table.getByRole('row').filter({ hasText: 'Aaliyah Brooks' }).textContent(), /last tests 2\/2 passed · reported/)
  assert.match(await table.getByRole('row').filter({ has: page.locator('td:first-child > a').filter({ hasText: /^Ravi Menon$/ }) }).textContent(), /reported 12\/12 tests; 2 shown to students/)
  assert(!(await table.textContent()).includes('12/12 ·'), 'a forged count is never shown as a result')
  assert.match(await table.getByRole('row').filter({ has: page.locator('td:first-child > a').filter({ hasText: /^Ana Costa$/ }) }).textContent(), /\d+ events received after the time limit and the close/)
  assert(!(await page.locator('main').textContent()).includes('after submission'), 'no "summarised when submitted" wording')
  await page.getByRole('button', { name: /^All/ }).click()
  await page.getByRole('link', { name: 'Daniel Reyes' }).click()
  await slider().waitFor()
  assert.match(await page.locator('h1').textContent(), /Grade averages from CSV/)
  console.log('Roster: name order, filter, typed names and shared names, bounded tests, late arrivals, open an attempt')

  /* ── What the record cannot vouch for ── */
  await open('late')
  const things = page.getByRole('region', { name: 'Things to know about this record' })
  assert.match(await things.textContent(), /\d+ events, from event \d+ on, reached the server after the attempt’s time limit ended \(.*?\) and after the assignment closed \(.*?\): (the first .*? after it, the last .*? after it|all .*? after it), by the server’s clock\. (All|\d+) of them changed the files\..*? They may have been written before then and sent late/)
  assert.equal((await things.textContent()).match(/reached the server after/g).length, 1, 'stated once')
  await open('late-student')
  assert.match(await page.getByRole('region', { name: 'Things to know about this record' }).textContent(), /after your time limit ended/)
  await open('claims')
  const lastTests = page.getByRole('region', { name: 'Summary' }).locator('dl > div').filter({ has: page.locator('dt', { hasText: 'Last test run' }) })
  assert.match(await lastTests.textContent(), /Reported 12 of 12 passedMore tests than the assignment shows students now \(2 tests\), so the count is shown as reported, not as a result\. Sent by the student’s browser at/)
  assert.match(await page.getByRole('region', { name: 'Things to know about this record' }).textContent(), /One test run reported more tests than the assignment shows students now \(2\).*The output of 2 runs was not kept/s)
  await page.getByRole('tab', { name: /Runs/ }).click()
  const runPanel = page.getByRole('tabpanel')
  assert.match(await runPanel.textContent(), /The output of 2 runs was not kept/)
  await runPanel.getByRole('button', { name: /Tests: reported 12 of 12 passed/ }).click()
  assert.match(await runPanel.textContent(), /The student’s browser reported 12 of 12 tests passed\. More tests than the assignment shows students now/)
  assert.match(await runPanel.textContent(), /Tests, as the student’s browser reported them/)
  assert.match(await runPanel.textContent(), /extra case 1passed· no test of this name in the assignment now/)
  await runPanel.getByRole('button', { name: /^2.*Ran without an error/ }).click()
  assert.match(await runPanel.textContent(), /The output of this run was not kept: this attempt reached its storage limit for program output\./)
  assert(!(await runPanel.textContent()).includes('The program printed nothing'), 'output not kept is not "printed nothing"')
  // Every record: one plain statement of what a label is, and of the trade-off.
  const limitsText = await page.locator('#record-limits').textContent()
  assert.match(limitsText, /Every label is what the student’s browser sent\..*Someone who alters that page, or what it sends, can produce any label/s)
  assert.match(limitsText, /Nothing is inferred from speed or size\..*retyping from another screen, or software that types for the student, is recorded as typing.*own earlier code looks the same as anyone else’s/s)
  assert.match(limitsText, /the record is consistent with itself\. That is all this check shows/)
  assert(!limitsText.includes('Labels are what the editor reported'))
  // File names the runner refuses: left out by name before anything runs.
  await open('odd-files')
  await page.getByRole('tab', { name: /Runs/ }).click()
  assert.match(await page.getByRole('region', { name: 'Run the tests now in your browser' }).textContent(), /Left out of the run: notes \(old\)!\.txt \(the code runner does not accept this file name\)\. The program runs without it\./)
  console.log('Late arrivals, test claims beyond the visible tests, output not kept, refused file names: each stated')

  /* ── Notes the workspace wrote, apart from the student's ── */
  await open('notes')
  const pastedFact = page.getByRole('region', { name: 'Summary' }).locator('dl > div').filter({ has: page.locator('dt', { hasText: 'Pasted from outside' }) })
  assert.match(await pastedFact.textContent(), /3 with a note from the student · 1 noted only by the workspace/)
  assert.match(await page.getByRole('region', { name: 'Things to know about this record' }).textContent(), /One note begins “Noted by the workspace” but does not say who wrote it/)
  await page.getByRole('tab', { name: /Insertions/ }).click()
  const pasteRows = page.getByRole('tabpanel').getByRole('button', { name: /Pasted from outside/ })
  assert.equal(await pasteRows.count(), 4)
  // Workspace only: drawn as the workspace's, and the paste still has no note from the student.
  await pasteRows.nth(0).click()
  const noteDetail = page.getByRole('region', { name: 'Insertion detail' })
  assert.match(await noteDetail.textContent(), /Student’s note\s*None was added\./)
  const wsNote = noteDetail.locator('[data-note-by="workspace"]')
  assert.equal(await wsNote.count(), 1)
  assert.match(await wsNote.textContent(), /^Noted by the workspace, not by the studentCopied from the assignment instructions shown in this workspace\.$/)
  await noteDetail.getByRole('button', { name: 'All insertions' }).click()
  // The same words typed by the student are the student's note, word for word.
  await pasteRows.nth(1).click()
  assert.equal(await noteDetail.locator('[data-note-by="workspace"]').count(), 0)
  assert.match(await noteDetail.locator('[data-note-by="student"]').textContent(), /^OtherNoted by the workspace: copied from the assignment instructions/)
  await noteDetail.getByRole('button', { name: 'All insertions' }).click()
  await pasteRows.nth(3).click()
  assert.equal(await noteDetail.locator('[data-note-by="workspace"]').count(), 1)
  assert.match(await noteDetail.textContent(), /Student’s note\s*Course materialThe header comment from the week 1 handout\./)
  // The tab counts the student's notes; the workspace's are listed apart.
  await page.getByRole('tab', { name: /Notes 3/ }).click()
  assert.equal(await page.getByRole('list', { name: 'The student’s notes' }).getByRole('listitem').count(), 3)
  assert.equal(await page.getByRole('list', { name: 'Notes written by the workspace' }).locator('[data-note-by="workspace"]').count(), 2)
  await open('notes-student')
  await page.getByRole('tab', { name: /Insertions/ }).click()
  await page.getByRole('tabpanel').getByRole('button', { name: /Pasted from outside/ }).first().click()
  assert.match(await page.getByRole('region', { name: 'Insertion detail' }).textContent(), /Noted by the workspace, not by you/)
  console.log('Workspace notes drawn apart and counted apart; a student note in the same words stays the student’s')

  /* ── Running the tests now: instructor only ── */
  await open('pastes')
  await page.getByRole('tab', { name: /Runs/ }).click()
  const runNow = page.getByRole('region', { name: 'Run the tests now in your browser' })
  assert.match(await runNow.textContent(), /Runs all 3 tests \(1 hidden from students\) on the submitted files.*not saved and is not part of the record/s)
  await runNow.getByRole('button', { name: 'Run 3 tests' }).waitFor()
  assert.match(await page.getByRole('tabpanel').textContent(), /During the attempt/)
  // Nothing loads the runner until the instructor asks.
  assert.equal(await page.locator('iframe[title="Code runner"]').count(), 0)
  await page.getByRole('tab', { name: /Insertions/ }).click()
  assert(!(await runNow.isVisible()), 'only on the Runs tab')
  for (const v of ['student', 'notes-student']) {
    await open(v)
    await page.getByRole('tab', { name: /Runs/ }).click()
    assert.equal(await page.getByRole('region', { name: 'Run the tests now in your browser' }).count(), 0, `${v}: no test run for the student`)
    assert(!(await page.locator('body').textContent()).includes('Run the tests now'), `${v}: not in the page`)
  }
  console.log('Instructor sees "Run the tests now", with the hidden count; the student view has no such control')

  /* ── Test runs that did not run every test ── */
  await open('stopped')
  await page.getByRole('tab', { name: /Runs/ }).click()
  const stoppedPanel = page.getByRole('tabpanel')
  assert.equal(await stoppedPanel.getByRole('button', { name: /Tests stopped: 1 of 2 run, 1 passed/ }).count(), 1, 'a run stopped after one of two tests says so')
  assert.equal(await stoppedPanel.getByRole('button', { name: /Tests stopped: 1 run, 1 passed/ }).count(), 1, 'an old stopped run is not called complete')
  assert.equal(await stoppedPanel.getByRole('button', { name: /Tests: 2 of 2 passed/ }).count(), 1, 'the full run reads as one')
  assert(!(await stoppedPanel.textContent()).match(/1 of 1 passed/), 'no stopped run reads as a full pass')
  const lastStopped = page.getByRole('region', { name: 'Summary' }).locator('dl > div').filter({ has: page.locator('dt', { hasText: 'Last test run' }) })
  assert.match(await lastStopped.textContent(), /1 of 2 run, 1 passedStopped before every test ran, at /)
  console.log('Stopped test runs: how many of how many ran, never a full pass')

  /* ── Text a program wrote ── */
  await open('program')
  await page.getByRole('tab', { name: /Insertions/ }).click()
  const insPanel = page.getByRole('tabpanel')
  assert.equal(await insPanel.getByRole('button', { name: /^Written by the student’s program during a run/ }).count(), 2, 'program-written text is listed and says whose it is')
  assert.equal(await insPanel.getByRole('button', { name: /Written by the workspace/ }).count(), 0, 'and is not called the workspace’s')
  assert.match(await insPanel.getByRole('button', { name: /^Pasted from outside.*helper\.py/ }).textContent(), /Pasted into the program’s input in the terminal, then written into this file by the program/)
  const pastedProgram = page.getByRole('region', { name: 'Summary' }).locator('dl > div').filter({ has: page.locator('dt', { hasText: 'Pasted from outside' }) })
  assert.match(await pastedProgram.textContent(), /and 2 pastes into the program’s input while it ran/)
  assert.match(await page.getByRole('region', { name: 'Summary' }).textContent(), /Written by the student’s program during a run\d+/)
  await page.getByRole('tab', { name: /Runs/ }).click()
  await page.getByRole('tabpanel').getByRole('button').nth(1).click()
  assert.match(await page.getByRole('tabpanel').textContent(), /\d+ characters from outside the workspace were pasted into the program’s input\./)
  await open('program-student')
  await page.getByRole('tab', { name: /Insertions/ }).click()
  assert.equal(await page.getByRole('tabpanel').getByRole('button', { name: /^Written by your program during a run/ }).count(), 2)
  console.log('Program-written text: the program’s, or a paste moved through its input; input pastes listed with the run')

  /* ── Late arrivals, seal times, typed names, the same browser ── */
  await open('late')
  const header = page.locator('header')
  assert.match(await header.textContent(), /Sealed at time limit.*time limit ended .*?, sealed .*?/s)
  assert.match(await header.textContent(), /name typed on the assignment link/)
  const lateNote = await page.getByRole('region', { name: 'Things to know about this record' }).textContent()
  assert.match(lateNote, /(the first \S+( \S+)? after it, the last \S+( \S+)? after it|all \S+( \S+)? after it)/)
  const shared = page.getByRole('region', { name: 'Who this attempt is under' })
  assert.match(await shared.textContent(), /Started in the same browser as 1 other attempt at this assignment: Ravi Menon \(started .*?\)\. A shared computer does this too; it does not mean the same person\./)
  assert.equal(await shared.getByRole('link', { name: 'Ravi Menon' }).getAttribute('href'), '?v=claims')
  await open('late-student')
  assert.equal(await page.getByRole('region', { name: 'Who this attempt is under' }).count(), 0, 'the student does not see other students’ names')
  await open('close')
  assert.match(await page.locator('header').textContent(), /Sealed at close.*assignment closed .*?, sealed /s)
  assert(!(await page.locator('header').textContent()).includes('time limit'), 'an untimed attempt sealed at the close does not mention a time limit')
  const closeNote = await page.getByRole('region', { name: 'Things to know about this record' }).textContent()
  assert.match(closeNote, /reached the server after the assignment closed .*all under a second after it/)
  assert.match(closeNote, /sends work a moment after it is done.*can reach the server seconds after it/)
  console.log('Seal names the limit that applied; late arrivals say how long after; typed names and the same browser stated')

  /* ── What the server checked about the record ── */
  await open('checks')
  const checkNotes = await page.getByRole('region', { name: 'Things to know about this record' }).textContent()
  assert.match(checkNotes, /3 more events from the student’s browser were refused: they reached the server after the attempt was sealed.*not in this record or in the files/)
  assert.match(checkNotes, /One edit has a shape this workspace never records under the label it carries, such as several characters from one key press \(first: event \d+\)/)
  assert.match(checkNotes, /One note marked as written by the workspace does not hold when the server checks it/)
  assert.match(await page.getByRole('region', { name: 'Summary' }).textContent(), /and 1 paste whose text the record could not follow into the files/)
  await page.getByRole('tab', { name: /Notes/ }).click()
  const checked = page.locator('[data-note-check]')
  assert.deepEqual(await checked.evaluateAll((els) => els.map((e) => e.getAttribute('data-note-check'))), ['false', 'null'])
  assert.match(await checked.nth(0).textContent(), /does not hold/)
  console.log('Server checks: refused work, unrecorded shapes, workspace notes checked one by one')

  /* ── Roster: every explanation reachable, by pointer, keyboard and touch ── */
  for (const w of [1440, 1024]) {
    await page.setViewportSize({ width: w, height: 1000 })
    await page.goto(`${base}/code-preview.html?v=roster`)
    await page.getByRole('table').waitFor()
    assert(await page.getByRole('columnheader', { name: 'Unknown cause' }).isVisible(), `Unknown cause column shown at ${w}px`)
    const covered = await page.evaluate(() => [...document.querySelectorAll('table [title], table button')].filter((el) => el.getClientRects().length).map((el) => {
      el.scrollIntoView({ block: 'center', inline: 'center' })
      const b = el.getBoundingClientRect()
      const hit = document.elementFromPoint(b.x + Math.min(b.width / 2, 4), b.y + b.height / 2)
      return hit === el || el.contains(hit) ? null : `${el.tagName} ${(el.getAttribute('title') ?? el.getAttribute('aria-label') ?? '').slice(0, 50)}`
    }).filter(Boolean))
    assert.deepEqual(covered, [], `at ${w}px nothing with an explanation is covered by the row link`)
  }
  const rTable = page.getByRole('table')
  const anaRow = rTable.getByRole('row').filter({ has: page.locator('td:first-child > a').filter({ hasText: /^Ana Costa$/ }) })
  assert.match(await anaRow.textContent(), /started in the same browser as Ravi Menon/)
  assert.match(await anaRow.textContent(), /Sealed at time limit/)
  assert.match(await anaRow.textContent(), /\d+ events received after the time limit and the close, the first \S+( \S+)? after/)
  const lateTip = anaRow.getByRole('button', { name: 'About events received late' })
  await lateTip.focus()
  assert(await anaRow.getByRole('tooltip').filter({ hasText: /By the server’s clock/ }).isVisible(), 'the late hedge opens from the keyboard')
  assert.match(await rTable.getByRole('row').filter({ hasText: 'Tomás Rivera' }).textContent(), /Sealed at close/)
  assert.match(await rTable.getByRole('row').filter({ hasText: 'Noor Haddad' }).textContent(), /last tests: 1 of 2 run, 1 passed · reported/)
  assert.match(await rTable.getByRole('row').filter({ hasText: 'Leo Brandt' }).textContent(), /2 pastes into the program’s input/)
  const wenRow = rTable.getByRole('row').filter({ has: page.locator('td:first-child > a').filter({ hasText: /^Wen Zhao$/ }) })
  assert.match(await wenRow.textContent(), /3 events refused after the limit/)
  assert.match(await wenRow.textContent(), /1 edit of a shape the workspace does not record/)
  assert.match(await wenRow.textContent(), /1 paste from outside not traced into the files/)
  assert.match(await wenRow.textContent(), /1 workspace note not holding when the server checked/)
  const barTitle = await rTable.locator('[role=img][title]').first().getAttribute('title')
  assert.match(barTitle, /as the student’s browser reported/)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(`${base}/code-preview.html?v=roster`)
  await page.locator('main ul').first().waitFor()
  assert.equal(await page.evaluate(() => document.querySelectorAll('a button, a a').length), 0, 'no control nested in a link on the cards')
  const card = page.locator('main li').filter({ has: page.locator('div > div > a').filter({ hasText: /^Ana Costa$/ }) })
  await card.getByRole('button', { name: 'About events received late' }).click()
  assert(await card.getByRole('tooltip').filter({ hasText: /By the server’s clock/ }).isVisible(), 'the hedge opens by tap on the narrow cards')
  await page.setViewportSize({ width: 1440, height: 1000 })
  console.log('Roster: explanations reachable at 1440, 1024 and 390 px; same browser, seal and late wording')

  /* ── Student view and narrow widths ── */
  await open('student')
  assert.match(await page.locator('h1').textContent(), /Your record/)
  assert.match(await page.locator('main').textContent(), /This is the record your instructor sees/)
  await page.getByRole('tab', { name: /Runs/ }).click()
  await page.getByRole('button', { name: /The assignment’s tests \(2\)/ }).click()
  assert(!(await page.locator('main').textContent()).includes('blank scores'), 'hidden test not shown to the student')
  for (const [v, w] of [['pastes', 390], ['multi', 390], ['roster', 390], ['multi', 820], ['claims', 390], ['late-student', 390], ['late', 390], ['program', 390], ['stopped', 390], ['roster', 1024]]) {
    await page.setViewportSize({ width: w, height: 844 })
    await page.goto(`${base}/code-preview.html?v=${v}`)
    await page.locator('main').waitFor()
    await page.evaluate(() => document.querySelectorAll('vite-error-overlay').forEach((e) => e.remove()))
    const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    assert(over <= 0, `${v} at ${w}px scrolls sideways by ${over}px`)
  }
  console.log('Student view wording; no sideways scrolling at 390 and 820 px')

  assert.deepEqual(errors, [], 'no page errors')
  console.log('All checks passed')
} finally {
  await browser.close()
}
