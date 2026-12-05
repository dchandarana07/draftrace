/**
 * The same student actions in Chrome, Firefox and WebKit, compared by the label
 * each one ends up with in the record.
 *
 * Every action goes through the real workbench (test build, `dist-test/`) and its
 * capture; the capture stream is then turned into coding events by the same
 * CaptureAdapter the student workspace uses, so what is compared is the `cause`
 * the server would store. The expected labels are the same for every browser:
 * a browser may give capture different evidence (EditContext `textupdate` in
 * Chrome, `beforeinput` elsewhere), never a different label. Where a browser
 * cannot do something at all (no edit), that is reported, not failed, as long
 * as nothing is mislabelled.
 *
 *   npm run build:test                                   (ide/dist-test)
 *   ../node_modules/.bin/tsx test/capture.cross-browser.mjs
 *
 * Environment:
 *   XB_BROWSERS=chromium,firefox,webkit   which to run (default all three; chromium = installed Chrome)
 *   PLAYWRIGHT_CORE=/abs/path/to/playwright-core/index.mjs
 *        a different playwright-core (and so different Firefox/WebKit builds). The repo's
 *        1.61.1 Firefox build does not start on macOS 27; 1.65.1's does.
 *   XB_HEADED=1                           show the browsers
 *
 * Writes test/output/cross-browser.json (label table per browser). A browser that cannot be started
 * is reported as not run, on a line of its own, and the others still run. Exits non-zero on any
 * failure of a browser that ran, or when no browser could be started.
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { startServer } from '../scripts/serve.mjs'
import { CaptureAdapter } from '../../src/lib/code/fromCapture.ts'
import { OriginTracker } from '../../src/lib/code/origin.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const OUT = join(HERE, 'output')
const pw = process.env.PLAYWRIGHT_CORE ? await import(pathToFileURL(process.env.PLAYWRIGHT_CORE).href) : await import('playwright-core')
const BROWSERS = (process.env.XB_BROWSERS ?? 'chromium,firefox,webkit').split(',').map((s) => s.trim()).filter(Boolean)
const MAC = process.platform === 'darwin'
const MOD = MAC ? 'Meta' : 'Control'
const SEED = {
  'main.py': 'def area(w, h):\n    pass\n\n\nprint(area(2, 3))\n',
  'notes.txt': 'Plain notes.\n',
  'nested.js': 'function f(x) {\n  if (x) {\n    y()',
}

const server = await startServer({ dist: join(HERE, '..', 'dist-test') })
const otherOrigin = server.url.replace('127.0.0.1', 'localhost')
const table = {}
const failures = []
/** Browsers that could not be started, with why: not run, not failed. */
const notRun = []

const causeText = (c) => c.kind + (c.detail ? `(${c.detail})` : '')

async function runBrowser(name) {
  const type = pw[name]
  let browser
  try {
    browser = await type.launch({ ...(name === 'chromium' ? { channel: 'chrome' } : {}), headless: process.env.XB_HEADED !== '1' })
  } catch (e) {
    notRun.push(`${name}: ${e.message.split('\n')[0]}`)
    console.log(`  NOT RUN ${name}: the browser could not be started (${e.message.split('\n')[0]})`)
    return
  }
  const context = await browser.newContext({ viewport: { width: 1360, height: 900 } })
  if (name === 'chromium') await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(server.url).origin })
  const page = await context.newPage()
  page.setDefaultTimeout(15_000)
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(e.message))
  await page.addInitScript((seed) => { window.drafttraceIdeConfig = { files: seed, open: 'main.py', theme: 'light', debugHooks: true } }, SEED)
  await page.goto(server.url)
  await page.waitForFunction(() => document.documentElement.dataset.ideReady === 'true', null, { timeout: 120_000 })
  const env = await page.evaluate(() => ({
    ua: navigator.userAgent,
    editContext: typeof EditContext === 'function',
    segmenter: typeof Intl.Segmenter === 'function',
    locks: !!navigator.locks,
    broadcast: typeof BroadcastChannel === 'function',
    indexedDB: typeof indexedDB === 'object' && indexedDB !== null,
    beforeinput: 'onbeforeinput' in document.documentElement,
  }))
  console.log(`\n# ${name}: ${env.ua}\n  ${JSON.stringify({ ...env, ua: undefined })}`)

  const adapter = new CaptureAdapter(SEED, name.slice(0, 2))
  /** Everything the adapter produced, numbered as the server would. */
  const recorded = []
  const origins = (path) => {
    const t = new OriginTracker(SEED)
    for (const e of recorded) t.apply(e)
    return t.runsOf(path).map((r) => r.kind)
  }
  let consumed = 0
  const rows = []
  const editor = () => page.locator('.editor-instance .monaco-editor .view-lines').first()
  const docEnd = () => page.keyboard.press(MAC ? 'Meta+ArrowDown' : 'Control+End')
  const docStart = () => page.keyboard.press(MAC ? 'Meta+ArrowUp' : 'Control+Home')
  const lineEnd = () => page.keyboard.press(MAC ? 'Meta+ArrowRight' : 'End')
  const selectLine = () => page.keyboard.press(MAC ? 'Shift+Meta+ArrowRight' : 'Shift+End')
  const focusEditor = async () => { await editor().click({ position: { x: 5, y: 5 } }) }
  const settle = async () => {
    let last = -1
    for (let i = 0; i < 40; i++) {
      const n = await page.evaluate(() => window.drafttraceIde.events.length)
      if (n === last) return
      last = n
      await page.waitForTimeout(150)
    }
  }
  async function putExternalText(text) {
    const other = await context.newPage()
    await other.goto(otherOrigin + 'no-such-page').catch(() => {})
    await other.setContent('<textarea id="t"></textarea>')
    await other.locator('#t').fill(text)
    await other.locator('#t').selectText()
    await other.keyboard.press(`${MOD}+c`)
    await other.close()
    await page.bringToFront()
  }
  async function menu(label, position) {
    await editor().click({ button: 'right', ...(position ? { position } : {}) })
    const item = page.locator('.monaco-menu .action-label', { hasText: new RegExp(`^${label}$`) }).first()
    await item.waitFor()
    await page.waitForTimeout(400)
    await item.click()
  }

  /**
   * One student action. `expect(causes, raw)` returns null when right, or why not.
   * `optional`: a browser that produces no edit at all for this action is reported, not failed.
   */
  async function act(label, action, expect, { optional = false } = {}) {
    let threw = null
    try { await action() } catch (e) { threw = e.message.split('\n')[0] }
    await settle()
    const all = await page.evaluate(() => window.drafttraceIde.events)
    const raw = all.slice(consumed)
    consumed = all.length
    const out = raw.flatMap((e) => adapter.push(e))
    for (const o of out) recorded.push({ ...o, seq: recorded.length + 1 })
    const edits = out.filter((o) => o.type === 'edit')
    const causes = edits.map((o) => ({ cause: causeText(o.cause), text: o.changes.map((c) => c.t).join('') }))
    const evidence = [...new Set(raw.filter((e) => e.type === 'edit').map((e) => e.input ? `${e.input.type}${e.input.sameTask ? '' : ' (async)'}` : 'none'))].join(', ')
    let problem = threw ? `threw: ${threw}` : expect(causes, raw)
    if (problem && process.env.XB_DEBUG) console.log(JSON.stringify(raw.filter((e) => e.type === 'edit' || e.type.startsWith('composition')).map((e) => [e.reason, e.typed, e.composition, e.input, e.changes.map((c) => [c.offset, c.removed, c.text])])))
    let status = problem ? 'FAIL' : 'ok'
    if (problem && optional && causes.length === 0) { status = 'none'; problem = `no edit (${problem})` }
    rows.push({ label, status, causes: causes.map((c) => `${c.cause} ${JSON.stringify(c.text)}`), evidence, ...(problem ? { problem } : {}) })
    console.log(`  ${status === 'ok' ? 'ok  ' : status === 'none' ? 'n/a ' : 'FAIL'} ${label}: ${causes.map((c) => `${c.cause} ${JSON.stringify(c.text.slice(0, 30))}`).join(', ') || '(no edit)'}  [${evidence || '-'}]${problem ? `\n         ${problem}` : ''}`)
    if (status === 'FAIL') failures.push(`${name}: ${label}: ${problem}`)
    return { causes, raw }
  }
  const only = (...kinds) => (causes) => causes.length === 0 ? 'no edit recorded'
    : causes.every((c) => kinds.includes(c.cause.replace(/\(.*$/, ''))) ? null : `expected only ${kinds.join('/')}`
  const exactly = (...want) => (causes) => JSON.stringify(causes.map((c) => c.cause.replace(/\(.*$/, ''))) === JSON.stringify(want) ? null : `expected ${want.join(', ')}`
  const typedAs = (text) => (causes) => {
    const bad = causes.filter((c) => !['type', 'auto'].includes(c.cause.replace(/\(.*$/, '')))
    if (bad.length) return `not typed: ${bad.map((c) => c.cause).join(', ')}`
    // Brackets and quotes interleave with the editor's closing pairs; Enter brings the line's indentation.
    const norm = (s) => s.replace(/[)\]"']/g, '').replace(/\n[ \t]+/g, '\n')
    const typed = causes.filter((c) => c.cause === 'type').map((c) => c.text).join('')
    return norm(typed) === norm(text) ? null : `typed text ${JSON.stringify(typed)} is not ${JSON.stringify(text)}`
  }

  await focusEditor()
  await docStart()
  await page.keyboard.press('ArrowDown')
  await lineEnd()
  // ── typing ──
  await act('Backspace x4 (removes "pass")', async () => { for (let i = 0; i < 4; i++) await page.keyboard.press('Backspace') }, only('delete'))
  await act('type a line key by key (25 ms apart)', () => page.keyboard.type('return w * h', { delay: 25 }), typedAs('return w * h'))
  await act('Enter (keeps the indentation)', () => page.keyboard.press('Enter'), only('type'))
  await act('type with brackets and quotes (auto-closing pairs)', () => page.keyboard.type('x = ("a", [1])', { delay: 25 }), typedAs('x = ("a", [1])'))
  await act('type fast (no delay between keys)', async () => { await page.keyboard.press('Enter'); await page.keyboard.type('total = w + h + 12345 + w * h', { delay: 0 }) }, typedAs('\ntotal = w + h + 12345 + w * h'))
  await act('hold a key (auto-repeat)', async () => { await page.keyboard.down('k'); await page.keyboard.down('k'); await page.keyboard.down('k'); await page.keyboard.up('k') }, (c) => typedAs('kkk')(c))
  await act('Tab (indent)', async () => { await page.keyboard.press('Enter'); await page.keyboard.press('Tab') }, only('type', 'auto'))
  await act('Delete (forward)', async () => { await page.keyboard.press('ArrowLeft'); await page.keyboard.press('Delete') }, only('delete'))
  await act('one character without a key press (as an emoji picker or accent menu)', () => page.keyboard.insertText('é'), only('type', 'type.ime'))
  // Several characters from one input event: dictation, a text replacement, an input method
  // committing a phrase, or a script. Chrome's record says "unknown"; so must every browser.
  await act('several characters from one input event (as dictation or a text replacement)', () => page.keyboard.insertText('hello world'),
    (causes) => causes.length && causes.every((c) => c.cause.startsWith('unknown')) ? null : 'must be unknown, never typed')
  if (name === 'chromium') {
    // Input-method compositions, driven through the DevTools protocol (Chrome only). Keys the
    // input method takes (keyCode 229) make a composition typing; none make it a one-shot.
    const cdp = await context.newCDPSession(page)
    const imeKey = async (k) => {
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Process', code: `Key${k.toUpperCase()}`, windowsVirtualKeyCode: 229, nativeVirtualKeyCode: 229 })
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code: `Key${k.toUpperCase()}`, windowsVirtualKeyCode: 229 })
    }
    const compose = (text) => cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length })
    const typedIme = (causes) => causes.length && causes.every((c) => c.cause === 'type' || c.cause === 'type.ime') && causes.some((c) => c.cause === 'type.ime') ? null : 'expected typing through the input method'
    await act('input method: keys typed into a composition, then committed', async () => {
      await imeKey('n'); await compose('に'); await imeKey('h'); await compose('にほ'); await imeKey(' '); await compose('日本')
      await cdp.send('Input.insertText', { text: '日本' })
    }, typedIme)
    // More characters than keys the input method took: an accepted suggestion, not key presses.
    await act('input method: one key, then a longer candidate picked without keys', async () => {
      await imeKey('k'); await compose('か'); await cdp.send('Input.insertText', { text: '漢字です' })
    }, (causes) => causes.some((c) => c.cause === 'completion(input method)' && c.text.includes('漢字です')) && !causes.some((c) => c.text.includes('漢字') && c.cause.startsWith('type'))
      ? null : 'expected the candidate as completion(input method), never typing')
    await act('a composition no key was pressed in (as dictation in Firefox and Safari)', async () => {
      await compose('spoken words'); await cdp.send('Input.insertText', { text: 'spoken words' })
    }, (causes) => causes.length && causes.every((c) => c.cause.startsWith('unknown')) ? null : 'must be unknown, never typed')
    await cdp.detach()
  }
  // ── the editor's own changes around a key press, and undo ──
  await page.evaluate(() => window.drafttraceIde.open('nested.js'))
  await page.waitForFunction(() => document.querySelector('.tab.active')?.getAttribute('aria-label')?.startsWith('nested.js'))
  await focusEditor()
  await docEnd()
  await act('Enter after a nested call (keeps the indentation)', () => page.keyboard.press('Enter'), only('type'))
  await act('type "}" on that line (the editor re-indents it)', () => page.keyboard.type('}'),
    (causes) => only('type', 'auto')(causes) ?? (causes.filter((c) => c.cause === 'type').map((c) => c.text).join('') === '}' ? null : 'the key is not the typed text'))
  await act('Enter twice (the blank line\'s unused indentation is dropped)', async () => { await page.keyboard.press('Enter'); await page.keyboard.press('Enter') }, only('type'))
  await act('type a word, Backspace it key by key, then undo', async () => {
    await page.keyboard.type('hello world', { delay: 25 })
    for (let i = 0; i < 5; i++) await page.keyboard.press('Backspace')
    await page.keyboard.press(`${MOD}+z`)
  }, (causes) => causes.at(-1)?.cause !== 'undo' ? 'expected an undo last'
    : origins('nested.js').includes('unknown') ? 'the word the undo brought back is not labelled as typed' : null)
  await page.evaluate(() => window.drafttraceIde.open('main.py'))
  await page.waitForFunction(() => document.querySelector('.tab.active')?.getAttribute('aria-label')?.startsWith('main.py'))
  // ── clipboard ──
  await putExternalText('outside_text = 1')
  await focusEditor()
  await docEnd()
  await act(`${MOD}+V of text copied on another site`, () => page.keyboard.press(`${MOD}+v`), exactly('paste.external'))
  await docStart()
  await selectLine()
  await act(`${MOD}+C in the editor`, () => page.keyboard.press(`${MOD}+c`), (c, raw) => c.length ? 'a copy changed the file' : raw.some((e) => e.type === 'clipboard.copy' && e.trusted && e.offset === 0) ? null : 'copy not captured with its position')
  await docEnd()
  await act(`${MOD}+V of that copy`, () => page.keyboard.press(`${MOD}+v`), exactly('paste.internal'))
  await docStart()
  await act(`${MOD}+X with nothing selected (cuts the line)`, () => page.keyboard.press(`${MOD}+x`), (c, raw) => {
    const copy = raw.find((e) => e.type === 'clipboard.copy')
    const edit = raw.find((e) => e.type === 'edit')
    if (exactly('cut')(c)) return exactly('cut')(c)
    return copy?.op === 'cut' && edit && copy.seq < edit.seq ? null : 'cut copy not recorded before the edit'
  })
  await docEnd()
  await act(`${MOD}+V of the cut line`, () => page.keyboard.press(`${MOD}+v`), exactly('paste.internal'))
  await act(`${MOD}+Z`, () => page.keyboard.press(`${MOD}+z`), exactly('undo'))
  await act(`Shift+${MOD}+Z`, () => page.keyboard.press(`Shift+${MOD}+z`), exactly('redo'))
  // Context menu: the editor copies with execCommand and pastes through the async clipboard API.
  await docStart()
  await selectLine()
  await act('Copy from the editor\'s context menu', () => menu('Copy', { x: 30, y: 8 }), (c, raw) => c.length ? 'a copy changed the file' : raw.some((e) => e.type === 'clipboard.copy') ? null : 'copy not captured')
  await focusEditor()
  await docEnd()
  await act(`${MOD}+V after a context-menu copy`, () => page.keyboard.press(`${MOD}+v`), exactly('paste.internal'))
  await act('Paste from the editor\'s context menu (text copied in the editor)', () => menu('Paste'), exactly('paste.internal'), { optional: true })
  await focusEditor()
  await putExternalText('context_menu_outside')
  await focusEditor()
  await docEnd()
  await act('Paste from the editor\'s context menu (text copied on another site)', () => menu('Paste'), exactly('paste.external'), { optional: true })
  // Find and replace: text pasted into the Replace box reaches the file through Replace All.
  await putExternalText('REPLACED_FROM_OUTSIDE')
  await focusEditor()
  await act('paste into the Replace box, then Replace All', async () => {
    await page.keyboard.press(MAC ? 'Meta+Alt+f' : 'Control+h')
    await page.locator('.find-widget textarea[aria-label="Find"], .find-widget .input[aria-label="Find"]').first().fill('outside_text')
    await page.locator('.find-widget textarea[aria-label="Replace"], .find-widget .input[aria-label="Replace"]').first().focus()
    await page.keyboard.press(`${MOD}+a`)
    await page.keyboard.press(`${MOD}+v`)
    await page.keyboard.press(MAC ? 'Meta+Alt+Enter' : 'Control+Alt+Enter')
    await page.keyboard.press('Escape')
  }, (c) => c.length && c.every((x) => x.cause === 'paste.external(find and replace)') ? null : 'expected paste.external(find and replace)')
  // Drag a selected word to another line.
  await act('drag a selected word within the editor', async () => {
    await focusEditor()
    await docStart()
    const line = await page.locator('.editor-instance .view-line').first().boundingBox()
    await page.mouse.dblclick(line.x + 12, line.y + line.height / 2)
    await page.mouse.move(line.x + 12, line.y + line.height / 2)
    await page.mouse.down()
    await page.mouse.move(line.x + 40, line.y + line.height * 1.5, { steps: 8 })
    await page.mouse.move(line.x + 60, line.y + line.height * 1.5, { steps: 4 })
    await page.mouse.up()
  }, exactly('drop'), { optional: true })

  // The record must replay to exactly what the editor shows.
  await page.evaluate(() => window.drafttraceIde.saveAll())
  await settle()
  const all = await page.evaluate(() => window.drafttraceIde.events)
  for (const e of all.slice(consumed)) adapter.push(e)
  const files = await page.evaluate(() => window.drafttraceIde.readFiles())
  const sorted = (f) => JSON.stringify(Object.keys(f).sort().map((p) => [p, f[p]]))
  const replayOk = sorted(adapter.files) === sorted(files)
  console.log(`  ${replayOk ? 'ok  ' : 'FAIL'} the record's files equal the workspace's files after saving`)
  if (!replayOk) {
    const differ = [...new Set([...Object.keys(files), ...Object.keys(adapter.files)])].filter((p) => files[p] !== adapter.files[p])
    failures.push(`${name}: record files differ from workspace files: ${differ.map((p) => `${p} ${JSON.stringify(adapter.files[p]?.slice(-60))} vs ${JSON.stringify(files[p]?.slice(-60))}`).join('; ')}`)
  }
  if (adapter.problems.length) { failures.push(`${name}: adapter problems ${adapter.problems.join('; ')}`); console.log(`  FAIL adapter problems: ${adapter.problems.join('; ')}`) }
  const integrity = all.filter((e) => e.type === 'capture.integrityError' || e.type === 'capture.degraded')
  if (integrity.length) { failures.push(`${name}: ${integrity.map((e) => e.type).join(', ')}`); console.log(`  FAIL ${JSON.stringify(integrity)}`) }
  if (pageErrors.length) { failures.push(`${name}: page errors ${pageErrors.join(' | ')}`); console.log(`  FAIL page errors: ${pageErrors.join(' | ')}`) }
  table[name] = { env, rows }

  // A browser missing something capture needs gets a plain message, and the workspace never starts.
  for (const [what, strip] of [
    ['Intl.Segmenter', () => { delete Intl.Segmenter }],
    ['Web Locks and BroadcastChannel', () => { Object.defineProperty(Navigator.prototype, 'locks', { get: () => undefined }); delete window.BroadcastChannel }],
  ]) {
    const p = await context.newPage()
    await p.addInitScript(strip)
    await p.goto(server.url)
    const gate = p.locator('.dt-gate[class] [role=alert]')
    let gated = false
    try { await gate.getByText('This browser can’t be used for this assignment').waitFor({ timeout: 10_000 }); gated = true } catch { /* not shown */ }
    await p.waitForTimeout(3000)
    const started = await p.evaluate(() => document.documentElement.dataset.ideReady === 'true' || !!document.querySelector('.monaco-workbench'))
    const said = gated ? await gate.textContent() : ''
    const ok = gated && !started && said.includes('Firefox') && said.includes(what.split(' ')[0])
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} without ${what}: ${gated ? 'the student is told which browsers to use' : 'no message'}; workspace ${started ? 'STARTED' : 'not started'}`)
    if (!ok) failures.push(`${name}: browser gate without ${what}`)
    await p.close()
  }
  await browser.close()
}

try {
  for (const name of BROWSERS) {
    try { await runBrowser(name) } catch (e) { failures.push(`${name}: ${e.message.split('\n')[0]}`); console.log(`  FAIL ${name} could not run: ${e.stack}`) }
  }
} finally {
  await server.close()
}

// Differences from Chrome's labels, action by action.
if (table.chromium) {
  for (const [name, { rows }] of Object.entries(table)) {
    if (name === 'chromium') continue
    const chrome = (label) => table.chromium.rows.find((r) => r.label === label)
    const diffs = rows.filter((r) => JSON.stringify(r.causes.map((c) => c.split(' ')[0])) !== JSON.stringify(chrome(r.label)?.causes.map((c) => c.split(' ')[0])))
    console.log(`\n${name} vs chromium: ${diffs.length ? diffs.map((r) => `\n  ${r.label}: ${r.causes.join(', ') || '(no edit)'}`).join('') : 'same labels for every action'}`)
  }
}
await mkdir(OUT, { recursive: true })
await writeFile(join(OUT, 'cross-browser.json'), JSON.stringify(table, null, 1) + '\n')
const ran = BROWSERS.length - notRun.length
if (notRun.length) console.log(`\nNot run (the browser could not be started): ${notRun.length} of ${BROWSERS.length}\n  ${notRun.join('\n  ')}`)
console.log(failures.length ? `\n${failures.length} failure(s):\n  ${failures.join('\n  ')}` : ran ? `\nAll cross-browser capture checks passed in the ${ran} browser${ran === 1 ? '' : 's'} that ran.` : '\nNo browser could be started, so nothing was checked.')
process.exit(failures.length || !ran ? 1 : 0)
