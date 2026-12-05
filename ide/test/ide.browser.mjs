/**
 * Real-Chrome test for the code workspace and its provenance capture.
 *
 *   npm test              build both bundles, then run
 *   npm run test:only     run against the existing dist/ and dist-test/
 *
 * Two builds are served under /ide/: `dist-test/` (`vite build --mode test`: the production
 * build plus the test bridge `window.drafttraceIde`) for every capture section, and `dist/`
 * (what students get) for the production checks in section 16, which also verify that the
 * bridge and debug hooks are absent from it.
 *
 * Environment:
 *   CHROME_PATH=/path/to/chrome   use this binary instead of the installed Chrome channel
 *   IDE_TEST_CPU_THROTTLE=4       run the page's main thread 4x slower (CDP), as on a slow laptop
 *   IDE_TEST_CHROME_ARGS="..."    extra Chrome flags, space-separated
 *   IDE_TEST_OS_CLIPBOARD=1       run headed and put the "external" text on the real OS
 *                                 clipboard with pbcopy (macOS). The OS clipboard is saved
 *                                 and restored. Without it, Chrome runs headless, where the
 *                                 clipboard is private to the browser, and the external text
 *                                 is copied from a page on another origin.
 *
 * Writes test/output/observations.md (the raw label table) and test/output/metrics.json.
 * Exits non-zero if any check fails. Checks never stop the run, so one failure does not
 * hide the rest of the table.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib'
import { chromium } from 'playwright-core'
import { startServer } from '../scripts/serve.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const DIST = join(HERE, '..', 'dist')
const DIST_TEST = join(HERE, '..', 'dist-test')
const OUT = join(HERE, 'output')
const OS_CLIPBOARD = process.env.IDE_TEST_OS_CLIPBOARD === '1'
const MAC = process.platform === 'darwin'
const MOD = MAC ? 'Meta' : 'Control'
// The workbench's default keys differ on Linux (what CI runs).
const LINUX = process.platform === 'linux'
const ADD_CURSOR_BELOW = MAC ? 'Meta+Alt+ArrowDown' : LINUX ? 'Shift+Alt+ArrowDown' : 'Control+Alt+ArrowDown'
const COPY_LINE_DOWN = LINUX ? 'Control+Shift+Alt+ArrowDown' : 'Shift+Alt+ArrowDown'

/** DOM events that carry entered text: beforeinput on the element, textupdate on its EditContext. */
const TEXT_INPUT = ['beforeinput', 'textupdate']

/** The adversarial session's seed: deliberately includes CRLF and mixed line endings (real seeds are LF). */
const SEED = {
  'main.py': 'from helper import greet\n\n\ndef main():\n    print(greet("world"))\n',
  'helper.py': 'def greet(name):\n    return "Hello, " + name\n',
  'app.js': 'const items = [1, 2, 3]\n',
  'lib/data.py': 'TOKEN = 1\nprint(TOKEN)\n',
  'windows.txt': 'line one\r\nline two\r\n',
  'mixed.txt': 'a\r\nb\nc\n',
}
/** A plain student session's seed (LF, as the server provides it). */
const STUDENT_SEED = {
  'main.py': '# Assignment 1: averages\n\n\ndef average(values):\n    pass\n\n\nif __name__ == "__main__":\n    print(average([1, 2, 3]))\n',
  'README.txt': 'Write average(values) so that it returns the mean of a list of numbers.\n',
}

// ---------------------------------------------------------------------------
// harness

const results = []
const observations = []
let currentSection = ''
let currentStep = ''
function check(ok, name, detail) {
  results.push({ section: currentSection, name, ok: !!ok, detail })
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${!ok && detail !== undefined ? `\n         ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`)
  return !!ok
}
function checkEqual(actual, expected, name) {
  let ok = true
  try { assert.deepStrictEqual(actual, expected) } catch { ok = false }
  return check(ok, name, ok ? undefined : { actual, expected })
}
async function section(name, fn) {
  currentSection = name
  console.log(`\n## ${name}`)
  try {
    await fn()
  } catch (error) {
    check(false, `${name}: threw`, error.stack?.split('\n').slice(0, 6).join('\n'))
    await mkdir(OUT, { recursive: true })
    await page.screenshot({ path: join(OUT, `failure-${name.split('.')[0]}.png`) }).catch(() => {})
  }
}

const server = await startServer({ dist: DIST_TEST })
const origin = new URL(server.url).origin
const CHROME_ARGS = (process.env.IDE_TEST_CHROME_ARGS ?? '').split(/\s+/).filter(Boolean)
const CPU_THROTTLE = Number(process.env.IDE_TEST_CPU_THROTTLE ?? 0)
const browser = await chromium.launch({
  ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }),
  headless: !OS_CLIPBOARD,
  ...(CHROME_ARGS.length ? { args: CHROME_ARGS } : {}),
})
const context = await browser.newContext({ viewport: { width: 1440, height: 960 } })
await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin })
const page = await context.newPage()
page.setDefaultTimeout(15_000)
const pageErrors = []
const consoleErrors = []
const errorContext = []
page.on('pageerror', e => { pageErrors.push(e.message); errorContext.push(`${e.message} [during: ${currentSection} / ${currentStep}]\n    ${(e.stack ?? '').split('\n').slice(1, 6).join('\n    ')}`) })
page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()) })
await page.addInitScript(seed => { window.drafttraceIdeConfig = { files: seed, open: 'main.py', theme: 'light', debugHooks: true } }, SEED)

// Network accounting for the page target (worker-internal imports are not visible here).
const cdp = await context.newCDPSession(page)
await cdp.send('Network.enable')
// A slow student laptop: the page's main thread runs this many times slower.
if (CPU_THROTTLE > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU_THROTTLE })
let net = null
const requests = new Map()
cdp.on('Network.responseReceived', e => requests.set(e.requestId, { url: e.response.url, status: e.response.status, cached: e.response.fromDiskCache || e.response.fromMemoryCache || e.response.fromPrefetchCache }))
cdp.on('Network.requestServedFromCache', e => { const r = requests.get(e.requestId); if (r) r.cached = true })
cdp.on('Network.loadingFinished', e => { const r = requests.get(e.requestId); if (r && net) { net.requests++; net.bytes += e.encodedDataLength; if (r.cached) net.cached++; if (r.status === 304) net.revalidated++ } })
const startNet = () => { requests.clear(); net = { requests: 0, cached: 0, revalidated: 0, bytes: 0 } }

const events = () => page.evaluate(() => window.drafttraceIde.events)
const count = () => page.evaluate(() => window.drafttraceIde.events.length)
async function settle(quietMs = 350, maxMs = 5000) {
  const start = Date.now()
  let last = await count()
  let quietSince = Date.now()
  while (Date.now() - start < maxMs) {
    await page.waitForTimeout(80)
    const n = await count()
    if (n !== last) { last = n; quietSince = Date.now() } else if (Date.now() - quietSince >= quietMs) return
  }
}
const describeReason = r => [r.source, r.kind, r.detailedSource ?? r.name].filter(Boolean).join(' / ') + (r.extra?.$extensionId ? ` (${r.extra.$extensionId})` : '')
const describeInput = i => i ? `${i.type}${i.detail ? ':' + i.detail : ''}${i.data !== undefined ? ` data=${JSON.stringify(i.data)}` : ''} ${i.sameTask ? 'same-task' : `async ${i.ageMs}ms`}` : 'none'
const short = (s, n = 40) => { const j = JSON.stringify(s); return j.length > n ? j.slice(0, n - 1) + '…"' : j }

/** Runs an action and returns the events it produced; adds a row to the observation table. */
async function observe(label, action, { record = true } = {}) {
  currentStep = label
  const before = await count()
  await action()
  await settle()
  const evs = (await events()).slice(before)
  if (record) {
    const edits = evs.filter(e => e.type === 'edit')
    const other = evs.filter(e => !['edit', 'command', 'config.change'].includes(e.type)).map(e => e.type + (e.type === 'clipboard.paste' ? `(${e.origin}${e.trusted ? '' : ', untrusted'})` : ''))
    observations.push({
      label,
      edits: edits.length,
      reasons: [...new Set(edits.map(e => describeReason(e.reason) + (e.undoRedo ? ` [${e.undoRedo}]` : '') + (e.reasons ? ` [${e.reasons.length} reasons]` : '')))].join('; ') || '—',
      changes: edits.map(e => e.changes.map(c => `${c.offset}+${c.length}→${short(c.text, 30)}`).join(', ')).slice(0, 3).join(' | ') + (edits.length > 3 ? ' …' : ''),
      input: [...new Set(edits.map(e => describeInput(e.input).replace(/async \d+ms/, 'async') + (e.typed ? ` [typed: ${e.typed}]` : '')))].join('; ') || '—',
      paste: edits.filter(e => e.paste).map(e => `${e.paste.origin}${e.paste.pasteSeq ? ' (linked)' : ''}`).join(', ') || '',
      other: other.join(', '),
    })
  }
  return evs
}
const editsOf = evs => evs.filter(e => e.type === 'edit')

const editor = () => page.locator('.editor-instance .monaco-editor .view-lines').first()
const explorer = () => page.locator('.explorer-folders-view')
async function openFile(path) {
  await page.evaluate(p => window.drafttraceIde.open(p), path)
  await page.waitForFunction(p => document.querySelector('.tab.active')?.getAttribute('aria-label')?.startsWith(p), path)
  await editor().click({ position: { x: 5, y: 5 } })
}
const docEnd = () => page.keyboard.press(MAC ? 'Meta+ArrowDown' : 'Control+End')
const docStart = () => page.keyboard.press(MAC ? 'Meta+ArrowUp' : 'Control+Home')
const lineEnd = () => page.keyboard.press(MAC ? 'Meta+ArrowRight' : 'End')
const lineStart = () => page.keyboard.press(MAC ? 'Meta+ArrowLeft' : 'Home')
const type = text => page.keyboard.type(text, { delay: 25 })
const debug = (fn, ...args) => page.evaluate(([fn, args]) => window.drafttraceIde.debug[fn](...args), [fn, args])
const value = () => debug('value')
/**
 * Holds every page timer (setTimeout) until releaseTimers(), then runs the held ones: the extreme of
 * a page that runs timer callbacks late (busy, throttled, or power-saving). Input, rendering and
 * posted messages are not held. Ids stay valid, so clearTimeout still cancels a held timer.
 */
const holdTimers = () => page.evaluate(() => {
  const real = { set: window.setTimeout, clear: window.clearTimeout }
  const held = new Map()
  window.setTimeout = (fn, _ms, ...args) => { const id = real.set.call(window, () => {}, 2 ** 31 - 1); held.set(id, { fn, args }); return id }
  window.clearTimeout = id => { held.delete(id); real.clear.call(window, id) }
  window.__releaseTimers = () => {
    window.setTimeout = real.set
    window.clearTimeout = real.clear
    for (const [id, { fn, args }] of held) { real.clear.call(window, id); real.set.call(window, fn, 0, ...args) }
    held.clear()
  }
})
const releaseTimers = () => page.evaluate(() => window.__releaseTimers?.())

async function putExternalText(text) {
  if (OS_CLIPBOARD) {
    execFileSync('pbcopy', { input: text })
    return
  }
  // A page on a different origin, so the text never passed through the editor page.
  const otherOrigin = server.url.replace('127.0.0.1', 'localhost')
  const other = await context.newPage()
  await other.goto(otherOrigin + 'no-such-page').catch(() => {})
  await other.setContent(`<textarea id="t"></textarea>`)
  await other.locator('#t').fill(text)
  await other.locator('#t').selectText()
  await other.keyboard.press(`${MOD}+c`)
  await other.close()
  await page.bringToFront()
}

/**
 * Independent check of clipboard.copy positions: replays documents from doc.open/edit events
 * and confirms every copy's `ranges` (and `offset`) rebuild exactly the copied text from the
 * document as it was when the copy event appears in the stream.
 */
function verifyCopySources(events) {
  const docs = new Map()
  const problems = []
  let checked = 0, withOffset = 0, multi = 0, wholeLine = 0
  for (const e of events) {
    if (e.type === 'doc.open') docs.set(e.path, { text: e.text, eol: e.eol })
    else if (e.type === 'doc.close') docs.delete(e.path)
    else if (e.type === 'edit' && docs.has(e.path)) {
      let text = docs.get(e.path).text
      for (const c of e.changes) text = text.slice(0, c.offset) + c.text + text.slice(c.offset + c.length)
      docs.set(e.path, { text, eol: e.eol })
    } else if (e.type === 'clipboard.copy' && e.path && docs.has(e.path)) {
      const { text: doc, eol } = docs.get(e.path)
      if (e.sourceMismatch || !e.ranges) { problems.push({ seq: e.seq, problem: 'no source positions', e }); continue }
      const rebuilt = e.ranges.map(r => doc.slice(r.offset, r.offset + r.length) + (r.wholeLine ? eol : '')).join(eol)
      if (rebuilt !== e.text) problems.push({ seq: e.seq, problem: 'ranges do not rebuild the text', rebuilt, text: e.text })
      if (e.offset !== undefined && doc.slice(e.offset, e.offset + e.text.length) !== e.text) problems.push({ seq: e.seq, problem: 'offset does not point at the text' })
      checked++
      if (e.offset !== undefined) withOffset++
      if (e.ranges.length > 1) multi++
      if (e.ranges.some(r => r.wholeLine)) wholeLine++
    }
  }
  return { problems, checked, withOffset, multi, wholeLine }
}

/** The whole recorded session, for the converter in the repo root (regression fixtures). */
async function writeSession(target, name) {
  const session = await target.evaluate(() => ({ seed: window.drafttraceIde.seed, events: window.drafttraceIde.events, files: window.drafttraceIde.readFiles() }))
  await mkdir(OUT, { recursive: true })
  await writeFile(join(OUT, name), JSON.stringify(session, null, 1) + '\n')
  console.log(`  wrote test/output/${name}: ${session.events.length} events, ${Object.keys(session.files).length} files`)
  return session
}

/** Every row the command palette offers (the list is virtualised, so scroll through it). */
async function paletteRows(target = page) {
  await target.keyboard.press('F1')
  await target.locator('.quick-input-widget input').fill('>')
  await target.waitForTimeout(400)
  const seen = new Set()
  for (let i = 0; i < 40; i++) {
    const before = seen.size
    for (const t of await target.locator('.quick-input-list .monaco-list-row').allInnerTexts()) seen.add(t.split('\n')[0])
    await target.keyboard.press('PageDown')
    await target.waitForTimeout(40)
    if (i > 3 && seen.size === before) break
  }
  await target.keyboard.press('Escape')
  return [...seen].sort()
}

/** Palette rows that must never appear: channels for unrecorded text, dead ends, other products. */
const FORBIDDEN_PALETTE = /Developer|Snippet|Save As|Untitled|End of Line|Encoding|Open File|Open Folder|Open Recent|Keyboard Shortcut|Keybinding|Settings|Extension|Chat|Marketplace|New Window|Reload|Compare|Search Editor|Dictation|Open URL|Trusted Domain|Ask @|VS ?Code|Visual Studio|Copilot/i

let savedOsClipboard = null
if (OS_CLIPBOARD) savedOsClipboard = execFileSync('pbpaste')

try {
  // -------------------------------------------------------------------------
  await section('1. Boot from the production build under /ide/', async () => {
    startNet()
    const t0 = Date.now()
    const response = await page.goto(server.url, { waitUntil: 'commit' })
    check(response?.status() === 200 && new URL(page.url()).pathname === '/ide/', 'page served at /ide/ by the static server')
    await page.waitForFunction(() => document.documentElement.dataset.ideReady === 'true', null, { timeout: 60_000 })
    const readyMs = Number(await page.evaluate(() => document.documentElement.dataset.ideReadyMs))
    await page.waitForTimeout(1000)
    globalThis.firstVisit = { ...net, wallMs: Date.now() - t0, readyMs }
    check(await explorer().getByText('main.py', { exact: true }).isVisible(), 'explorer shows main.py')
    check(await explorer().getByText('helper.py', { exact: true }).isVisible(), 'explorer shows helper.py')
    check(await editor().isVisible() && (await editor().innerText()).replace(/\u00a0/g, ' ').includes('from helper import greet'), 'editor shows main.py content')
    checkEqual(pageErrors, [], 'no uncaught page errors during boot')
    check(await page.evaluate(() => window.drafttraceIde.envProd) === true, 'the test build is a production build (import.meta.env.PROD) plus the bridge')
    const evs = await events()
    check(evs[0]?.type === 'session.start' && evs.some(e => e.type === 'doc.open' && e.path === 'main.py' && e.text === SEED['main.py']), 'stream starts with session.start and records main.py opening with the exact seed text')
    // Readers take a new page load as focused and visible; the page says where focus is as it starts.
    const opening = await page.evaluate(() => ({ focused: document.hasFocus(), visible: document.visibilityState === 'visible' }))
    check(evs[1]?.type === 'focus' && evs[1].focused === opening.focused && evs[1].visible === opening.visible, 'right after session.start, the page reports whether it starts focused and visible', evs[1])
    console.log(`  boot: ready ${readyMs} ms after navigation start; ${net.requests} page requests, ${(net.bytes / 1024).toFixed(0)} KiB transferred`)
  })

  // -------------------------------------------------------------------------
  await section('2. Typing', async () => {
    await openFile('main.py')
    await docEnd()
    const base = SEED['main.py'].length
    const evs = await observe('type "abc" (3 keys)', () => type('abc'))
    const edits = editsOf(evs)
    checkEqual(edits.length, 3, 'one edit per keystroke')
    edits.forEach((e, i) => {
      checkEqual(e.reason, { source: 'cursor', kind: 'type', detailedSource: 'keyboard' }, `keystroke ${i + 1} labelled cursor/type/keyboard`)
      checkEqual(e.changes, [{ offset: base + i, length: 0, range: [6, i + 1, 6, i + 1], text: 'abc'[i], removed: '' }], `keystroke ${i + 1} has exact offset, range, removed and inserted text`)
      check(e.input?.sameTask && e.input.type === 'textupdate' && e.input.data === 'abc'[i] && e.typed === 'exact', `keystroke ${i + 1} carries same-task EditContext textupdate with matching data (typed: exact)`, [e.input, e.typed])
    })
    const emoji = await observe('type "😀é" (astral + accented)', () => type('😀é'))
    const emojiEdits = editsOf(emoji)
    check(emojiEdits.length === 2 && emojiEdits[0].changes[0].text === '😀' && emojiEdits[0].changes[0].text.length === 2 && emojiEdits[1].changes[0].offset === base + 5, 'astral character is one edit of 2 UTF-16 units; next offset accounts for both', emojiEdits.map(e => e.changes))
    check(emojiEdits.every((e, i) => e.input?.sameTask && e.input.data === '😀é'.match(/./gu)[i]), 'text inserted without a key event (CDP insertText, like an IME commit or emoji picker) is evidenced by a same-task EditContext textupdate', emojiEdits.map(e => e.input))
    await observe('Backspace', () => page.keyboard.press('Backspace'))
    await observe('Delete (forward)', async () => { await page.keyboard.press('ArrowLeft'); await page.keyboard.press('Delete') })
    const burst = editsOf(await observe('one text input event inserting "hello world" (as dictation or a text replacement would)', () => page.keyboard.insertText('hello world')))
    check(burst.map(e => e.changes[0]?.text).join('') === 'hello world' && burst.every(e => e.reason.kind === 'type' && e.typed === 'text-input' && e.burst === true), `several characters from one input event: the editor applies one edit per character (${burst.length}); each is typed "text-input" (not "exact") and flagged burst`, burst.map(e => [e.typed, e.burst, e.changes[0]?.text]))
    check(editsOf(await events()).filter(e => e.burst).length === burst.length, 'no keystroke-by-keystroke edit is flagged burst')
    await page.keyboard.press(`${MOD}+z`)
    await settle()
  })

  // -------------------------------------------------------------------------
  await section('3. External paste (keyboard shortcut)', async () => {
    const external = 'external_value = 42  # from outside'
    await putExternalText(external)
    await openFile('main.py')
    await docEnd()
    await page.keyboard.press('Enter')
    const evs = await observe(`${MOD}+V of text copied outside the editor${OS_CLIPBOARD ? ' (OS clipboard via pbcopy)' : ' (other-origin tab)'}`, () => page.keyboard.press(`${MOD}+v`))
    const paste = evs.find(e => e.type === 'clipboard.paste')
    const edit = editsOf(evs)[0]
    check(paste && paste.origin === 'external' && paste.trusted && paste.text === external, 'clipboard.paste is trusted, external, with the pasted text', paste)
    check(edit && edit.reason.kind === 'paste' && edit.changes[0].text === external, 'resulting edit labelled cursor/paste with the same text', edit)
    check(edit?.paste?.origin === 'external' && edit.paste.pasteSeq === paste?.seq && paste.seq < edit.seq, 'edit is linked to the paste event that caused it, paste first', edit?.paste)
  })

  // -------------------------------------------------------------------------
  await section('4. Internal copy/cut then paste', async () => {
    await openFile('helper.py')
    await docStart()
    await page.keyboard.press(MAC ? 'Shift+Meta+ArrowRight' : 'Shift+End')
    const copyEvs = await observe(`select "def greet(name):", ${MOD}+C`, () => page.keyboard.press(`${MOD}+c`))
    const copy = copyEvs.find(e => e.type === 'clipboard.copy')
    check(copy && copy.op === 'copy' && copy.text === 'def greet(name):' && copy.trusted && /^[0-9a-f-]{36}$/.test(copy.copyId), 'copy recorded with text and the editor\'s copy handle', copy)
    check(copy?.offset === 0 && copy.ranges?.length === 1 && copy.ranges[0].offset === 0 && copy.ranges[0].length === 16 && !copy.ranges[0].wholeLine && typeof copy.versionId === 'number', 'copy carries where the text came from: offset 0, one range of 16 UTF-16 units', copy)
    await docEnd()
    const pasteEvs = await observe(`${MOD}+V of in-editor copy`, () => page.keyboard.press(`${MOD}+v`))
    const paste = pasteEvs.find(e => e.type === 'clipboard.paste')
    const edit = editsOf(pasteEvs)[0]
    check(paste?.origin === 'internal' && paste.copyId === copy?.copyId, 'paste classified internal by copy handle, linked to the copy', paste)
    check(edit?.reason.kind === 'paste' && edit.paste?.origin === 'internal' && edit.paste.copyId === copy?.copyId && edit.paste.pasteSeq === paste?.seq, 'paste edit carries internal origin and copy id', edit?.paste)

    // Cut with an empty selection cuts the whole line.
    await docStart()
    const cutEvs = await observe(`${MOD}+X with empty selection (cuts line)`, () => page.keyboard.press(`${MOD}+x`))
    const cutEdit = editsOf(cutEvs)[0]
    const cutCopy = cutEvs.find(e => e.type === 'clipboard.copy')
    check(cutEdit?.reason.kind === 'cut' && cutEdit.changes[0].removed === 'def greet(name):\n' && cutCopy?.op === 'cut' && cutCopy.text === 'def greet(name):\n', 'cut is labelled cut, removed text and clipboard text match', { cutEdit: cutEdit?.changes, cutCopy })
    check(cutCopy && cutEdit && cutCopy.seq < cutEdit.seq, 'the cut\'s clipboard.copy comes before the edit that removed the text, so its offsets read against the stream in order', [cutCopy?.seq, cutEdit?.seq])
    check(cutCopy?.offset === 0 && cutCopy.ranges?.length === 1 && cutCopy.ranges[0].wholeLine === true && cutCopy.ranges[0].length === 16, 'whole-line cut (empty selection): offset 0, one wholeLine range of the line without its break', cutCopy)
    await docEnd()
    const cutPaste = await observe(`${MOD}+V of the cut line`, () => page.keyboard.press(`${MOD}+v`))
    check(editsOf(cutPaste)[0]?.paste?.origin === 'internal' && editsOf(cutPaste)[0].paste.copyId === cutCopy?.copyId, 'paste of cut text is internal and linked to the cut')

    // Command palette and context menu paste read the clipboard API: no DOM paste event.
    await page.keyboard.press(`${MOD}+z`); await page.keyboard.press(`${MOD}+z`); await settle()
    const palette = await observe('Paste via command palette (after the cut)', async () => {
      await page.keyboard.press('F1')
      await page.locator('.quick-input-widget input').fill('>Paste')
      await page.locator('.quick-input-list .monaco-list-row', { hasText: /^Paste/ }).first().waitFor()
      await page.keyboard.press('Enter')
    })
    const paletteEdit = editsOf(palette)[0]
    check(!palette.some(e => e.type === 'clipboard.paste'), 'palette paste produces no DOM paste event')
    check(paletteEdit?.reason.kind === 'paste' && paletteEdit.paste?.origin === 'internal-by-text' && paletteEdit.paste.copyId === cutCopy?.copyId && !paletteEdit.paste.pasteSeq, 'palette paste is still labelled paste and matched to the cut by text only', paletteEdit?.paste)
    await putExternalText('context_menu_text')
    await openFile('helper.py')
    await docEnd()
    const ctx = await observe('Paste via editor context menu (external text)', async () => {
      await editor().click({ button: 'right' })
      const item = page.locator('.monaco-menu .action-label', { hasText: /^Paste$/ }).first()
      await item.waitFor()
      await page.waitForTimeout(400) // the menu ignores a mouseup that arrives right after it opens
      await item.click()
    })
    const ctxEdit = editsOf(ctx)[0]
    if (!ctxEdit) console.log('  context menu events:', JSON.stringify(ctx).slice(0, 600))
    check(ctxEdit?.reason.kind === 'paste' && ctxEdit.changes[0].text === 'context_menu_text' && ctxEdit.paste?.origin === 'external', 'context menu paste labelled paste, external', ctxEdit)

    // Where copies came from, for the other copy routes and for multi-cursor copies.
    await openFile('main.py')
    await docStart()
    await page.keyboard.press(MAC ? 'Shift+Meta+ArrowRight' : 'Shift+End') // "from helper import greet"
    const ctxCopy = (await observe('Copy via editor context menu', async () => {
      await editor().click({ button: 'right', position: { x: 30, y: 8 } })
      const item = page.locator('.monaco-menu .action-label', { hasText: /^Copy$/ }).first()
      await item.waitFor()
      await page.waitForTimeout(400)
      await item.click()
    })).find(e => e.type === 'clipboard.copy')
    check(ctxCopy?.trusted && ctxCopy.offset === 0 && ctxCopy.text === 'from helper import greet', 'context-menu copy raises a trusted copy event and carries its offset', ctxCopy)
    await editor().click({ position: { x: 5, y: 5 } })
    await docStart()
    await page.keyboard.press(MAC ? 'Shift+Meta+ArrowRight' : 'Shift+End')
    const palCopy = (await observe('Copy via command palette', async () => {
      await page.keyboard.press('F1')
      await page.locator('.quick-input-widget input').fill('>Copy')
      await page.locator('.quick-input-list .monaco-list-row', { hasText: /^Copy$/ }).first().click()
    })).find(e => e.type === 'clipboard.copy')
    check(palCopy?.offset === 0 && palCopy.text === 'from helper import greet', 'palette copy raises a copy event and carries its offset', palCopy)
    // Two selections of "greet" (select the word, then add the next match): not one contiguous slice.
    await editor().click({ position: { x: 5, y: 5 } })
    await docStart()
    await page.keyboard.press(MAC ? 'Meta+ArrowRight' : 'End')
    await page.keyboard.press(MAC ? 'Alt+Shift+ArrowLeft' : 'Control+Shift+ArrowLeft')
    await page.keyboard.press(`${MOD}+d`)
    const offsets = await debug('selectionOffsets')
    const multiCopy = (await observe('multi-selection copy ("greet" twice)', () => page.keyboard.press(`${MOD}+c`))).find(e => e.type === 'clipboard.copy')
    check(multiCopy?.text === 'greet\ngreet' && multiCopy.offset === undefined && multiCopy.ranges?.length === 2 && multiCopy.ranges.every(r => r.length === 5), 'multi-selection copy: no single offset, one range per selection, joined by the line break', multiCopy)
    checkEqual(multiCopy?.ranges?.map(r => [r.offset, r.offset + r.length]), [...offsets].sort((a, b) => a[0] - b[0]), 'multi-selection ranges equal the editor\'s selections, in document order')
    await page.keyboard.press('Escape')
    // Empty selections on four lines: whole lines, each with the line break appended, joined by another.
    await docStart()
    await page.keyboard.press(ADD_CURSOR_BELOW)
    await page.keyboard.press(ADD_CURSOR_BELOW)
    await page.keyboard.press(ADD_CURSOR_BELOW)
    const linesCopy = (await observe('multi-cursor copy with empty selections (whole lines)', () => page.keyboard.press(`${MOD}+c`))).find(e => e.type === 'clipboard.copy')
    check(linesCopy?.ranges?.length === 4 && linesCopy.ranges.every(r => r.wholeLine), 'multi-cursor whole-line copy: one wholeLine range per line', linesCopy)
    await page.keyboard.press('Escape')

    // Capture rebuilds the copied text itself; compare with the editor's own code, including the
    // CRLF mode the editor uses on Windows (not otherwise exercised on this Mac).
    const mirrors = []
    await docStart()
    await page.keyboard.press(ADD_CURSOR_BELOW)
    mirrors.push(...await debug('copyMirror')) // two empty selections: whole lines
    await page.keyboard.press('Escape')
    await docStart()
    await page.keyboard.press('Shift+ArrowDown'); await page.keyboard.press('Shift+ArrowDown'); await page.keyboard.press('Shift+ArrowRight')
    mirrors.push(...await debug('copyMirror')) // one multi-line selection
    await page.keyboard.press(MAC ? 'Alt+Shift+ArrowLeft' : 'Control+Shift+ArrowLeft')
    checkEqual(mirrors.filter(m => m.editorText !== m.captureText), [], `capture's rebuild of copied text equals the editor's, with and without CRLF conversion (${mirrors.length} cases)`)
    check(mirrors.filter(m => m.crlf).every(m => m.flag === true) && mirrors.filter(m => !m.crlf).every(m => m.flag === false), 'and marks the CRLF case (crlf: true) only when line breaks were converted', mirrors)

    // Cut from the context menu: the editor copies with a "copy" event, then deletes. Still op "cut", copy first.
    await docStart()
    await page.keyboard.press(MAC ? 'Alt+Shift+ArrowRight' : 'Control+Shift+ArrowRight') // "from"
    const ctxCut = await observe('Cut via editor context menu', async () => {
      await editor().click({ button: 'right', position: { x: 12, y: 8 } })
      const item = page.locator('.monaco-menu .action-label', { hasText: /^Cut$/ }).first()
      await item.waitFor()
      await page.waitForTimeout(400)
      await item.click()
    })
    const ctxCutCopy = ctxCut.find(e => e.type === 'clipboard.copy')
    const ctxCutEdit = editsOf(ctxCut)[0]
    check(ctxCutCopy?.op === 'cut' && ctxCutCopy.offset === 0 && ctxCutEdit?.reason.kind === 'cut' && ctxCutCopy.seq < ctxCutEdit.seq, 'context-menu cut is recorded as op "cut", with its offset, before the edit', [ctxCutCopy, ctxCutEdit?.reason])
    check(ctxCut.filter(e => e.seq >= (ctxCutCopy?.seq ?? 0)).every((e, i, a) => i === 0 || e.t >= a[i - 1].t), 'timestamps do not go backwards around a cut', ctxCut.map(e => [e.seq, e.t]))
    await editor().click({ position: { x: 5, y: 5 } })
    await page.keyboard.press(`${MOD}+z`)
    await settle()

    // Text pasted into the Replace box reaches the document through Replace All.
    const outside = 'FROM_OUTSIDE_VIA_REPLACE'
    await putExternalText(outside)
    await openFile('helper.py')
    const viaReplace = await observe('paste outside text into the Replace box, Replace All', async () => {
      await page.keyboard.press(MAC ? 'Meta+Alt+f' : 'Control+h')
      await page.locator('.find-widget textarea[aria-label="Find"], .find-widget .input[aria-label="Find"]').first().fill('name')
      await page.locator('.find-widget textarea[aria-label="Replace"], .find-widget .input[aria-label="Replace"]').first().focus()
      await page.keyboard.press(`${MOD}+a`)
      await page.keyboard.press(`${MOD}+v`)
      await page.keyboard.type('Z') // edit the field after pasting, so it no longer holds the pasted text verbatim
      await page.keyboard.press('ArrowLeft'); await page.keyboard.press('Backspace'); await page.keyboard.press('End')
      await page.keyboard.press(MAC ? 'Meta+Alt+Enter' : 'Control+Alt+Enter')
      await page.keyboard.press('Escape')
    })
    const boxPaste = viaReplace.find(e => e.type === 'clipboard.paste')
    const replaced = editsOf(viaReplace)[0]
    check(boxPaste?.target === 'find-widget' && boxPaste.origin === 'external' && boxPaste.text === outside && !boxPaste.path, 'a paste into the Replace box is recorded: target find-widget, external, with its text', boxPaste)
    const replacedWith = outside.slice(0, -1) + 'Z'
    check(replaced?.reason.detailedSource === 'replaceAll' && replaced.changes.every(c => c.text === replacedWith) && replaced.replace?.text === replacedWith && replaced.inputPaste?.some(p => p.pasteSeq === boxPaste?.seq && p.origin === 'external' && p.target === 'find-widget'), 'the Replace All edit carries the replace string and links it to the external paste, even after the field was edited', replaced)
    await editor().click({ position: { x: 5, y: 5 } })
    await page.keyboard.press(`${MOD}+z`)
    await settle()
    // A paste into the Find box (searching for something) never marks later edits.
    await putExternalText('name')
    await openFile('helper.py')
    const helperBefore = await value()
    const findOnly = await observe('paste a word into the Find box, then duplicate and retype a line containing it', async () => {
      await page.keyboard.press(`${MOD}+f`)
      await page.locator('.find-widget textarea[aria-label="Find"], .find-widget .input[aria-label="Find"]').first().focus()
      await page.keyboard.press(`${MOD}+a`)
      await page.keyboard.press(`${MOD}+v`)
      await page.keyboard.press('Escape')
      await docStart()
      await page.keyboard.press(COPY_LINE_DOWN) // duplicate "def greet(name):"
      await lineEnd()
      await type(' name')
    })
    check(findOnly.some(e => e.type === 'clipboard.paste' && e.target === 'find-widget') && editsOf(findOnly).length >= 2 && editsOf(findOnly).every(e => !e.inputPaste), 'a paste into the Find box is recorded but marks no later edit (inputPaste is for Replace fields and replace edits only)', editsOf(findOnly).map(e => [e.reason, e.inputPaste]))
    await editor().click({ position: { x: 5, y: 5 } })
    for (let i = 0; i < 10 && (await value()) !== helperBefore; i++) await page.keyboard.press(`${MOD}+z`)
    await settle()
  })

  // -------------------------------------------------------------------------
  await section('5. Undo and redo', async () => {
    await openFile('main.py')
    await docEnd()
    await type('zz')
    await settle()
    const undo = editsOf(await observe(`${MOD}+Z`, () => page.keyboard.press(`${MOD}+z`)))
    check(undo.length >= 1 && undo.every(e => e.undoRedo === 'undo'), 'undo edits flagged undo', undo.map(e => [e.reason, e.undoRedo]))
    const redo = editsOf(await observe(`${MOD}+Shift+Z`, () => page.keyboard.press(`${MOD}+Shift+z`)))
    check(redo.length >= 1 && redo.every(e => e.undoRedo === 'redo'), 'redo edits flagged redo', redo.map(e => [e.reason, e.undoRedo]))
    check([...undo, ...redo].every(e => e.reason.source === 'applyEdits'), 'undo/redo reason source is applyEdits (same as a raw model.applyEdits; only the flag tells them apart)')
  })

  // -------------------------------------------------------------------------
  await section('6. Editor-generated text', async () => {
    await openFile('main.py')
    await docEnd()
    await page.keyboard.press('Enter')
    await type('def f(x):')
    await settle()
    const enter = editsOf(await observe('Enter after "def f(x):" (auto-indent)', () => page.keyboard.press('Enter')))
    check(enter.length === 1 && enter[0].reason.kind === 'type' && enter[0].changes[0].text === '\n    ' && enter[0].input?.detail === 'insertParagraph' && enter[0].typed === 'indent', 'Enter inserts newline + indentation, labelled type; only input "insertParagraph" vs 5 chars reveals the indent', enter[0])
    const paren = editsOf(await observe('type "(" (auto-close)', () => type('(')))
    check(paren[0]?.reason.kind === 'type' && paren[0].changes[0].text === '()' && paren[0].input?.data === '(' && paren[0].typed === 'auto-close', 'auto-closed bracket is one type edit inserting "()" while the key data is "("', paren[0])
    const quote = editsOf(await observe('type \'"\' (auto-close quote)', () => type('"')))
    check(quote[0]?.changes[0].text === '""' && quote[0].reason.kind === 'type', 'auto-closed quote inserts two chars, labelled type')
    await type('hi')
    const over = editsOf(await observe('type \'"\' over the auto-inserted quote', () => type('"')))
    check(over[0]?.changes[0].removed === '"' && over[0].changes[0].text === '"', 'overtyping replaces the auto-inserted quote (removed=inserted)', over[0]?.changes)
    await observe('type ")" over the auto-inserted bracket', () => type(')'))
    await lineEnd()
    await page.keyboard.press('Enter')
    const tab = editsOf(await observe('Tab', () => page.keyboard.press('Tab')))
    checkEqual(tab[0]?.reason, { source: 'cursor', kind: 'executeCommands', detailedSource: 'tab' }, 'Tab labelled executeCommands / tab')
    await type('gre')
    await page.locator('.suggest-widget.visible').waitFor({ timeout: 5000 }).catch(() => {})
    const suggest = editsOf(await observe('accept word-based suggestion with Tab ("gre" → "greet")', () => page.keyboard.press('Tab')))
    check(suggest[0]?.reason.source === 'suggest' && suggest[0].changes[0].text === 'greet' && suggest[0].changes[0].removed === 'gre', 'suggestion accept labelled suggest, replaces the typed prefix', suggest[0])
    // Enter with the suggestion list open inserts a line break; it does not accept the suggestion.
    await page.keyboard.press('Enter')
    await type('gre')
    await page.locator('.suggest-widget.visible').waitFor({ timeout: 5000 }).catch(() => {})
    const enterWithList = editsOf(await observe('Enter while the suggestion list is open', () => page.keyboard.press('Enter')))
    check(enterWithList.length === 1 && enterWithList[0].reason.kind === 'type' && /^\n[ \t]*$/.test(enterWithList[0].changes[0].text), 'Enter with suggestions showing types a line break (Tab accepts)', enterWithList.map(e => [e.reason, e.changes]))
    await page.keyboard.press('Escape')
    await page.keyboard.press('ArrowUp')
    await page.keyboard.press(`${MOD}+Shift+k`) // delete the line holding the stray "gre"
    await lineEnd()
    await type('y=2')
    await settle()
    const fmt = editsOf(await observe('Format Document (stand-in formatter)', () => page.keyboard.press(MAC ? 'Shift+Alt+f' : 'Control+Shift+i')))
    check(fmt.length === 1 && fmt[0].reason.source === 'unknown' && fmt[0].reason.name === 'formatEditsCommand', 'format edits labelled unknown / formatEditsCommand', fmt[0]?.reason)
    const comment = editsOf(await observe(`toggle line comment (${MOD}+/)`, () => page.keyboard.press(`${MOD}+/`)))
    checkEqual(comment[0]?.reason, { source: 'cursor', kind: 'executeCommands', detailedSource: 'editor.action.commentLine' }, 'comment toggle labelled with its command id')
    const move = editsOf(await observe('move line up (Alt+Up)', () => page.keyboard.press('Alt+ArrowUp')))
    check(move[0]?.reason.detailedSource === 'editor.action.moveLinesUpAction' && move[0].changes.length === 2, 'move line is one edit with two changes', move[0]?.changes)
    const dup = editsOf(await observe('duplicate line (Shift+Alt+Down)', () => page.keyboard.press(COPY_LINE_DOWN)))
    check(dup[0]?.reason.detailedSource === 'editor.action.copyLinesDownAction', 'duplicate line labelled with its command id')
    await docStart()
    const multi = editsOf(await observe('multi-cursor (3 cursors) type "Q"', async () => {
      await page.keyboard.press(ADD_CURSOR_BELOW)
      await page.keyboard.press(ADD_CURSOR_BELOW)
      await type('Q')
      await page.keyboard.press('Escape')
    }))
    check(multi.length === 1 && multi[0].changes.length === 3 && multi[0].reason.kind === 'type' && multi[0].changes.every(c => c.text === 'Q'), 'multi-cursor typing is ONE edit with one change per cursor', multi[0]?.changes)
    const multiDel = editsOf(await observe('multi-cursor (3 cursors) Delete', async () => {
      await docStart()
      await page.keyboard.press(ADD_CURSOR_BELOW)
      await page.keyboard.press(ADD_CURSOR_BELOW)
      await page.keyboard.press('Delete')
      await page.keyboard.press('Escape')
    }))
    check(multiDel[0]?.changes.length === 3 && multiDel[0].changes.every(c => c.removed === 'Q'), 'multi-cursor delete removes each cursor\'s character', multiDel[0]?.changes)
    const replace = editsOf(await observe('find/replace all "greet" → "welcome"', async () => {
      await page.keyboard.press(MAC ? 'Meta+Alt+f' : 'Control+h')
      await page.locator('.find-widget textarea[aria-label="Find"], .find-widget .input[aria-label="Find"]').first().fill('greet')
      await page.locator('.find-widget textarea[aria-label="Replace"], .find-widget .input[aria-label="Replace"]').first().fill('welcome')
      await page.keyboard.press(MAC ? 'Meta+Alt+Enter' : 'Control+Alt+Enter')
      await page.keyboard.press('Escape')
    }))
    check(replace.length === 1 && replace[0].reason.detailedSource === 'replaceAll' && replace[0].changes.length >= 2, 'replace all is one edit labelled executeCommand / replaceAll, one change per match', replace[0]?.changes)
    const drag = editsOf(await observe('drag-and-drop a selected word to the next line', async () => {
      await editor().click({ position: { x: 5, y: 5 } })
      await docStart()
      const line = await page.locator('.editor-instance .view-line').first().boundingBox()
      await page.mouse.dblclick(line.x + 12, line.y + line.height / 2)
      await page.mouse.move(line.x + 12, line.y + line.height / 2)
      await page.mouse.down()
      await page.mouse.move(line.x + 40, line.y + line.height * 1.5, { steps: 8 })
      await page.mouse.move(line.x + 60, line.y + line.height * 1.5, { steps: 4 })
      await page.mouse.up()
    }))
    check(drag[0]?.reason.detailedSource === 'editor.contrib.dragAndDrop' && drag[0].changes.length === 2, 'drag-and-drop move is one edit (insert + delete) labelled editor.contrib.dragAndDrop', drag[0])
    check(drag[0]?.input?.type === 'pointerup' && drag[0].input.sameTask, 'drag-and-drop edit happens inside the trusted pointerup', drag[0]?.input)

    await openFile('app.js')
    await docEnd()
    await type('forof')
    await settle()
    const snippet = editsOf(await observe('snippet completion "forof" (Ctrl+Space, Tab)', async () => {
      await page.keyboard.press('Control+Space')
      await page.locator('.suggest-widget.visible .monaco-list-row', { hasText: 'forof' }).first().waitFor({ timeout: 5000 })
      await page.keyboard.press('Tab')
    }))
    check(snippet[0]?.reason.source === 'suggest' && snippet[0].reason.extra?.$extensionId === 'vscode.javascript' && snippet[0].changes[0].text.startsWith('for (const'), 'snippet insertion labelled suggest with the contributing extension id', snippet[0])
    const placeholder = editsOf(await observe('type into a snippet placeholder', () => type('n')))
    check(placeholder[0]?.reason.kind === 'type' && placeholder[0].changes[0].removed.length > 0, 'typing over a selected placeholder is a type edit that removes the placeholder text', placeholder[0]?.changes)
    await page.keyboard.press('Escape')

    // More editor-generated text on typing, to see whether the typed-match check holds up.
    await docEnd()
    await page.keyboard.press('Enter')
    await type('function g() {')
    await settle()
    const braceEnter = editsOf(await observe('Enter between auto-closed braces "{|}"', () => page.keyboard.press('Enter')))
    check(braceEnter.length === 1 && braceEnter[0].reason.kind === 'type' && /^\n[ \t]+\n$/.test(braceEnter[0].changes.map(c => c.text).join('')), 'Enter between braces inserts newline + indent + newline in one type edit', braceEnter[0]?.changes)
    check(braceEnter[0]?.typed === 'indent', 'typed-match explains it as indent', braceEnter[0]?.typed)
    await type('let word = 1')
    await page.keyboard.press(MAC ? 'Shift+Alt+ArrowLeft' : 'Shift+Control+ArrowLeft')
    await settle()
    const surround = editsOf(await observe('select a word, type "(" (auto-surround)', () => type('(')))
    check(surround.length >= 1 && surround.every(e => e.reason.kind === 'type'), 'auto-surround is labelled type', surround.map(e => [e.reason, e.changes]))
    check(surround.every(e => e.typed === 'auto-close'), 'typed-match explains auto-surround as auto-close', surround.map(e => e.typed))
    await lineEnd()
    await page.keyboard.press('Enter')
    await settle()
    const outdent = editsOf(await observe('type "}" on an indented empty line (outdent on type)', () => type('}')))
    check(outdent.length >= 1 && outdent.every(e => e.reason.kind === 'type'), 'outdent-on-type is labelled type', outdent.map(e => [e.reason, e.changes]))
    check(outdent.every(e => e.typed === 'exact'), 'typed-match accepts outdent (inserted text is the key; only whitespace removed)', outdent.map(e => [e.typed, e.changes]))
    // JavaScript's own typing rules: a doc comment closes itself, and Enter inside it continues it.
    await page.keyboard.press('Enter')
    const jsdoc = editsOf(await observe('type "/**" in JavaScript (doc comment auto-close)', () => type('/**')))
    const jsdocEnter = editsOf(await observe('Enter inside the doc comment (continues with " * ")', () => page.keyboard.press('Enter')))
    check([...jsdoc, ...jsdocEnter].every(e => e.reason.kind === 'type' && ['exact', 'auto-close', 'indent'].includes(e.typed)), 'the language\'s auto-closing pairs and Enter rules are explained, not "mismatch"', [...jsdoc, ...jsdocEnter].map(e => [e.typed, e.changes.map(c => c.text)]))

    // Nested blocks: a closing bracket typed on an indented line makes the editor rewrite that
    // line's indentation in the same edit. Honest typing, never "mismatch".
    await page.keyboard.press('Escape')
    await docEnd()
    await page.keyboard.press('Enter')
    await type('function k(x) {')
    await page.keyboard.press('Enter')
    await type('if (x) {')
    await page.keyboard.press('Enter')
    await type('y(')
    await page.keyboard.press('Enter')
    await type('1,')
    await page.keyboard.press('Enter')
    await settle()
    const closeParen = editsOf(await observe('type ")" on an indented line inside a nested call (re-indent on type)', () => type(')')))
    await lineEnd()
    await page.keyboard.press('Enter')
    await settle()
    const brace = editsOf(await observe('type "}" on an indented line inside a nested block (re-indent on type)', () => type('}')))
    for (const [what, edits, key] of [['")"', closeParen, ')'], ['"}"', brace, '}']]) {
      // How far the editor re-indents depends on its own state at that moment (on a busy page it
      // has been seen to leave the indentation as it was), so the check is on what capture says
      // about the change the editor made: the key, with only indentation rewritten around it.
      const c = edits[0]?.changes[0]
      const shape = edits.length === 1 && edits[0].changes.length === 1 && edits[0].reason.kind === 'type' && /^[ \t]*$/.test(c.removed) && c.text.endsWith(key) && /^[ \t]*$/.test(c.text.slice(0, -1))
      check(shape && edits[0].input?.sameTask && edits[0].typed === (c.text === key ? 'exact' : 'reindent'),
        `nested ${what}: one type edit, the key with the line's indentation rewritten; typed-match "reindent" (never "mismatch")`, edits.map(e => [e.typed, e.input, e.reason, e.changes]))
      if (shape && !(c.text.length - 1 < c.removed.length)) console.log(`  note: the editor did not reduce the indentation for ${what} this time`, JSON.stringify(c))
    }
    await page.keyboard.press('Enter')
    await settle()
    const blank = editsOf(await observe('Enter on a blank indented line (the editor drops the unused indentation)', () => page.keyboard.press('Enter')))
    if (blank.length === 1 && blank[0].changes.length !== 2) console.log('  note: the editor removed no unused indentation this time', JSON.stringify(blank[0].changes))
    const lineBreak = blank[0]?.changes.find(c => c.text !== '')
    check(blank.length === 1 && blank[0].changes.length <= 2 && /^\n[ \t]*$/.test(lineBreak?.text ?? '') && blank[0].changes.every(c => c === lineBreak || (c.text === '' && /^[ \t]+$/.test(c.removed)))
      && blank[0].input?.sameTask && blank[0].typed === (lineBreak.text === '\n' ? 'exact' : 'indent'),
      'Enter on a blank indented line: one edit, a line break with indentation (and removal of the line\'s unused indentation); typed-match "indent", not "mismatch"', blank.map(e => [e.typed, e.input, e.reason, e.changes]))
    await type('}')
    await settle()
  })

  // -------------------------------------------------------------------------
  await section('6b. Evidence when the page runs late (held timers, slow CPU)', async () => {
    // A busy or throttled page (a slow or power-saving laptop, a compositor running at 30 Hz)
    // runs timer callbacks well after the input that scheduled them, and the editor applies
    // some of its DOM state that way: the find widget's "visible" class waits for a timer. What
    // capture records about an edit must not depend on whether such a timer has run yet. Here
    // every page timer is held until the step is over, which is the extreme of that condition.
    const outside = 'LATE_TIMERS_VIA_REPLACE'
    await putExternalText(outside)
    await openFile('helper.py')
    const helperBefore = await value()
    let widgetShown = null
    await holdTimers()
    let late
    try {
      late = await observe('timers held: paste into the Replace box, Replace All', async () => {
        await page.keyboard.press(MAC ? 'Meta+Alt+f' : 'Control+h')
        await page.locator('.find-widget textarea[aria-label="Find"], .find-widget .input[aria-label="Find"]').first().fill('name')
        await page.locator('.find-widget textarea[aria-label="Replace"], .find-widget .input[aria-label="Replace"]').first().focus()
        await page.keyboard.press(`${MOD}+a`)
        await page.keyboard.press(`${MOD}+v`)
        widgetShown = await page.evaluate(() => document.querySelector('.find-widget')?.classList.contains('visible'))
        await page.keyboard.press(MAC ? 'Meta+Alt+Enter' : 'Control+Alt+Enter')
        await page.keyboard.press('Escape')
      })
    } finally {
      await releaseTimers()
    }
    check(widgetShown === false, 'the condition holds: at the Replace All the find widget has not yet been given its "visible" class', widgetShown)
    const latePaste = late.find(e => e.type === 'clipboard.paste')
    const lateReplace = editsOf(late)[0]
    check(lateReplace?.reason.detailedSource === 'replaceAll' && lateReplace.replace?.text === outside && lateReplace.replace.target === 'find-widget'
      && lateReplace.inputPaste?.some(p => p.pasteSeq === latePaste?.seq && p.origin === 'external'),
    'with timers held, the Replace All edit still carries the replace string and the link to the external paste', lateReplace)
    await editor().click({ position: { x: 5, y: 5 } })
    for (let i = 0; i < 10 && (await value()) !== helperBefore; i++) await page.keyboard.press(`${MOD}+z`)
    await settle()

    // Honest typing on a page whose CPU is six times slower and whose timers are held: every key
    // that entered text is still same-task and explained (never "mismatch" or "no-input"),
    // whatever the editor did with indentation around it.
    await openFile('app.js')
    await docEnd()
    await page.keyboard.press('Enter')
    await settle()
    const start = (await count()) + 1
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 6 })
    await holdTimers()
    try {
      for (const line of ['function slow(x) {', 'if (x) {', 'y(', '1,']) { await type(line); await page.keyboard.press('Enter') }
      await type(')')
      await lineEnd()
      await page.keyboard.press('Enter')
      await type('}')
      await page.keyboard.press('Enter')
      await page.keyboard.press('Enter')
      await type('}')
      await settle()
    } finally {
      await releaseTimers()
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU_THROTTLE > 1 ? CPU_THROTTLE : 1 })
    }
    const typedEdits = (await events()).filter(e => e.seq >= start && e.type === 'edit' && e.reason.source === 'cursor' && e.reason.kind === 'type')
    const honest = ['exact', 'auto-close', 'indent', 'reindent']
    check(typedEdits.length >= 20 && typedEdits.every(e => e.input?.sameTask && honest.includes(e.typed)),
      `slow CPU and held timers: all ${typedEdits.length} typed edits are same-task and explained by the key (${JSON.stringify(Object.fromEntries(honest.map(k => [k, typedEdits.filter(e => e.typed === k).length])))})`,
      typedEdits.filter(e => !(e.input?.sameTask && honest.includes(e.typed))).map(e => [e.typed, e.input, e.changes]))
  })

  // -------------------------------------------------------------------------
  await section('7. Synthetic input from page script', async () => {
    await openFile('main.py')
    await docEnd()
    await page.keyboard.press('Enter')
    await settle()
    await page.waitForTimeout(600) // let the last real input age
    const synthetic = []
    const syntheticStart = (await count()) + 1
    const run = async (label, fn) => { const evs = await observe(label, fn); synthetic.push(...editsOf(evs)); return evs }
    const ex = editsOf(await run('editor.executeEdits("page-script")', () => debug('executeEdits', 'S1', 'page-script')))
    checkEqual(ex[0]?.reason, { source: 'unknown', name: 'page-script' }, 'executeEdits → unknown, with the caller-chosen name')
    const exk = editsOf(await run('editor.executeEdits("keyboard")', () => debug('executeEdits', 'S2', 'keyboard')))
    checkEqual(exk[0]?.reason, { source: 'unknown', name: 'keyboard' }, 'executeEdits cannot claim cursor/type: still unknown')
    const ap = editsOf(await run('model.applyEdits', () => debug('applyEdits', 'S3')))
    check(ap[0]?.reason.source === 'applyEdits' && !ap[0].undoRedo, 'model.applyEdits → applyEdits without undo/redo flag')
    const push = editsOf(await run('model.pushEditOperations', () => debug('pushEditOperations', 'S4')))
    checkEqual(push[0]?.reason, { source: 'unknown', name: 'pushEditOperation' }, 'pushEditOperations → unknown / pushEditOperation')
    const trig = editsOf(await run('editor.trigger("page-script", "type")', () => debug('trigger', 'type', { text: 'S5' })))
    checkEqual(trig[0]?.reason, { source: 'cursor', kind: 'type', detailedSource: 'page-script' }, 'editor.trigger type → cursor/type with the caller-chosen source')
    const cmd = editsOf(await run('commandService.executeCommand("type")', () => page.evaluate(() => window.drafttraceIde.runCommand('type', { text: 'S6' }))))
    check(cmd.length >= 1 && cmd.every(e => e.reason.source === 'cursor' && e.reason.kind === 'type' && e.reason.detailedSource === 'keyboard'), 'executeCommand("type") is labelled EXACTLY like real typing (cursor/type/keyboard)', cmd.map(e => e.reason))
    const exec = await run('document.execCommand("insertText")', () => page.evaluate(() => document.execCommand('insertText', false, 'S7')))
    checkEqual(editsOf(exec).length, 0, 'execCommand insertText has no effect (editor uses EditContext)')
    const keys = await run('untrusted KeyboardEvent keydown "a", Backspace', () => page.evaluate(() => {
      const el = document.activeElement
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', keyCode: 65, bubbles: true, cancelable: true }))
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', code: 'Backspace', keyCode: 8, bubbles: true, cancelable: true }))
    }))
    const keyEdits = editsOf(keys)
    check(keyEdits.length === 1 && keyEdits[0].reason.detailedSource === 'deleteLeft', 'an untrusted Backspace keydown DOES run deleteLeft (keybindings ignore isTrusted); an untrusted "a" types nothing', keyEdits.map(e => e.reason))
    check(keys.filter(e => e.type === 'dom.untrusted').length === 2, 'both untrusted keydowns are recorded as dom.untrusted')
    const ip = await run('untrusted InputEvent beforeinput insertText', () => page.evaluate(() => document.activeElement.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertText', data: 'S8', bubbles: true, cancelable: true }))))
    checkEqual(editsOf(ip).length, 0, 'untrusted beforeinput inserts nothing')
    const fakePaste = await run('untrusted ClipboardEvent paste with DataTransfer', () => page.evaluate(() => {
      const data = new DataTransfer()
      data.setData('text/plain', 'S9')
      document.activeElement.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
    }))
    const fakePasteEvent = fakePaste.find(e => e.type === 'clipboard.paste')
    check(editsOf(fakePaste)[0]?.reason.kind === 'paste' && fakePasteEvent?.trusted === false, 'an untrusted paste event IS applied by the editor, labelled paste; capture marks it trusted:false', fakePasteEvent)
    check(synthetic.length >= 8 && synthetic.every(e => !e.input?.sameTask), 'no synthetic edit has same-task trusted input', synthetic.map(e => [describeReason(e.reason), e.input]))
    // Compare with real typing: every real keystroke edit had same-task trusted input with matching data.
    const real = (await events()).filter(e => e.type === 'edit' && e.seq < syntheticStart && e.reason.kind === 'type' && e.reason.detailedSource === 'keyboard' && e.input && e.input.data !== undefined)
    const typedCounts = real.reduce((acc, e) => ({ ...acc, [e.typed]: (acc[e.typed] ?? 0) + 1 }), {})
    check(real.length > 10 && real.every(e => e.input.sameTask && ['exact', 'auto-close', 'indent', 'reindent', 'text-input'].includes(e.typed)), `all ${real.length} real text-entry edits are same-task and explained by the entered text (${JSON.stringify(typedCounts)})`, real.filter(e => !['exact', 'auto-close', 'indent', 'reindent', 'text-input'].includes(e.typed)).map(e => [e.input, e.changes, e.typed]))
    check(synthetic.filter(e => e.reason.kind === 'type').every(e => e.typed === 'no-input'), 'synthetic edits labelled type are marked typed: no-input')

    // A page script rewrites the clipboard text during a real copy: the copy no longer counts as
    // from the workspace, so pasting it is not "internal".
    await openFile('app.js')
    await docStart()
    await page.keyboard.press(MAC ? 'Shift+Meta+ArrowRight' : 'Shift+End')
    await page.evaluate(() => { window.__rewrite = e => e.clipboardData.setData('text/plain', 'REWRITTEN_BY_SCRIPT'); document.addEventListener('copy', window.__rewrite) })
    const rewritten = (await observe('copy whose text a page script rewrote', () => page.keyboard.press(`${MOD}+c`))).find(e => e.type === 'clipboard.copy')
    await page.evaluate(() => document.removeEventListener('copy', window.__rewrite))
    await docEnd()
    const rewrittenPaste = (await observe('paste of the rewritten copy', () => page.keyboard.press(`${MOD}+v`))).find(e => e.type === 'clipboard.paste')
    check(rewritten?.sourceMismatch === true && rewritten.text === 'REWRITTEN_BY_SCRIPT' && rewrittenPaste && rewrittenPaste.origin !== 'internal' && rewrittenPaste.origin !== 'internal-by-text', 'a copy whose text no longer matches the document is flagged sourceMismatch, and its paste is not internal', [rewritten, rewrittenPaste?.origin])
    await page.keyboard.press(`${MOD}+z`)
    await openFile('main.py')
    await docEnd()
    await settle()

    // A script that piggybacks on real keystrokes: on each trusted keydown it inserts a payload.
    await page.evaluate(() => {
      window.__inject = e => { if (e.isTrusted && e.key === 'k') { e.preventDefault(); window.drafttraceIde.runCommand('type', { text: 'PAYLOAD_FROM_SCRIPT' }) } }
      document.addEventListener('keydown', window.__inject, true)
    })
    const ride = editsOf(await observe('script inserts text from inside a real keydown (executeCommand "type")', () => page.keyboard.press('k')))
    await page.evaluate(() => document.removeEventListener('keydown', window.__inject, true))
    // executeCommand('type') inserts one character per edit, all inside the one keydown.
    checkEqual(ride.map(e => e.changes.map(c => c.text).join('')).join(''), 'PAYLOAD_FROM_SCRIPT', 'one real keystroke produced the whole payload')
    check(ride.length > 1 && ride.every(e => e.reason.kind === 'type' && e.reason.detailedSource === 'keyboard' && e.input?.sameTask && e.input.type === 'keydown'), `piggybacked insertion looks like typing: ${ride.length} cursor/type/keyboard edits, all inside one trusted keydown`, ride.map(e => [e.reason, e.input]))
    check(ride.every(e => e.typed === 'mismatch'), 'but typed-match exposes every one of them (keydown carries no entered text; real typing is evidenced by textupdate)', ride.map(e => e.typed))
    await debug('setValue', (await value()).replace(/S\d|PAYLOAD_FROM_SCRIPT/g, '')) // clean up via a flush edit (exercises setValue in replay)
    await settle()
  })

  // -------------------------------------------------------------------------
  await section('8. Files through the explorer', async () => {
    await debug('setUserSetting', 'files.autoSave', 'off') // so "dirty" below stays dirty
    await settle()
    const create = await observe('explorer: New File… "notes.py"', async () => {
      await explorer().hover()
      await page.locator('.action-label[aria-label^="New File"]:visible').first().click()
      await page.locator('.explorer-folders-view .monaco-inputbox input').fill('notes.py')
      await page.locator('.explorer-folders-view .monaco-inputbox input').press('Enter')
      await page.waitForFunction(() => document.querySelector('.tab.active')?.getAttribute('aria-label')?.startsWith('notes.py'))
    })
    check(create.some(e => e.type === 'fs.write' && e.path === 'notes.py' && e.created && e.text === ''), 'create → fs.write created, empty')
    const stray = editsOf(create).filter(e => e.path === 'notes.py')
    checkEqual(stray.map(e => e.changes), [], 'the Enter that commits the new file\'s name types nothing into the new file')
    await type('\n')
    await settle()
    const newline = editsOf(await events()).filter(e => e.path === 'notes.py').at(-1)
    check(newline?.changes.at(-1)?.text === '\n' && newline.eol === '\n', 'a new file is LF: Enter inserts "\\n"', newline)
    await type('NOTE = "ok"\n')
    await page.keyboard.press(`${MOD}+s`) // autosave is off in this section
    await openFile('helper.py')
    await docEnd()
    await type('# dirty\n')
    await settle()
    const rename = await observe('explorer: rename dirty helper.py → util.py', async () => {
      await explorer().getByText('helper.py', { exact: true }).click()
      await page.keyboard.press(MAC ? 'Enter' : 'F2')
      await page.locator('.explorer-folders-view .monaco-inputbox input').fill('util.py')
      await page.locator('.explorer-folders-view .monaco-inputbox input').press('Enter')
      await explorer().getByText('util.py', { exact: true }).waitFor()
    })
    // Renaming a dirty file leaves an editor on the old path and the workbench asks whether to save it.
    const dialog = page.locator('.monaco-dialog-box')
    const asked = await dialog.waitFor({ timeout: 3000 }).then(() => true, () => false)
    if (asked) {
      console.log(`  note: rename of a dirty file opened a dialog: ${JSON.stringify((await dialog.innerText()).replace(/\s+/g, ' '))}`)
      // "Save" re-creates the old path with the editor's unsaved text: a new non-empty file, allowed
      // only because a recorded document holds exactly that text.
      const saved = await observe('dialog after dirty rename: "Save" for the old path', () => dialog.getByRole('button', { name: /^Save$/ }).click())
      const recreated = saved.find(e => e.type === 'fs.write' && e.path === 'helper.py')
      check(recreated?.created && recreated.text.endsWith('# dirty\n'), 'saving the editor left on the old path re-creates it with the recorded text (allowed: a tracked document holds exactly that text)', saved.map(e => [e.type, e.path]))
    }
    check(asked, 'renaming a dirty open file prompts to save the old path (observed workbench behaviour)')
    const renameEvent = rename.find(e => e.type === 'fs.rename')
    check(renameEvent?.from === 'helper.py' && renameEvent.to === 'util.py', 'rename → fs.rename helper.py → util.py', renameEvent)
    const reopened = rename.find(e => e.type === 'doc.open' && e.path === 'util.py')
    check(reopened?.text.endsWith('# dirty\n'), 'the renamed document keeps its unsaved text (doc.open util.py)', reopened?.text)
    const del = await observe('explorer: delete notes.py (context menu + dialog)', async () => {
      await explorer().getByText('notes.py', { exact: true }).click()
      await page.keyboard.press(MAC ? 'Meta+Backspace' : 'Delete')
      await page.locator('.monaco-dialog-box .monaco-button', { hasText: /Delete/ }).first().click()
      await explorer().getByText('notes.py', { exact: true }).waitFor({ state: 'detached' })
    })
    check(del.some(e => e.type === 'fs.delete' && e.path === 'notes.py'), 'delete → fs.delete notes.py')
    // Undo in the explorer restores the deleted file with its text: the one case where a new
    // file may start non-empty (it restores exactly what was at that path).
    const undoDelete = await observe('explorer: undo the delete (restores notes.py)', async () => {
      await explorer().getByText('main.py', { exact: true }).click()
      await page.keyboard.press(`${MOD}+z`)
      await explorer().getByText('notes.py', { exact: true }).waitFor()
    })
    const restored = undoDelete.find(e => e.type === 'fs.write' && e.path === 'notes.py')
    check(restored?.created && restored.text.includes('NOTE = "ok"'), 'undo of an explorer delete re-creates the file with its former text (allowed: it restores what was there)', restored)
    await observe('explorer: delete notes.py again', async () => {
      await explorer().getByText('notes.py', { exact: true }).click()
      await page.keyboard.press(MAC ? 'Meta+Backspace' : 'Delete')
      await page.locator('.monaco-dialog-box .monaco-button', { hasText: /Delete/ }).first().click()
      await explorer().getByText('notes.py', { exact: true }).waitFor({ state: 'detached' })
    }, { record: false })
    await observe('explorer: re-create notes.py with the same name and type into it', async () => {
      await explorer().hover()
      await page.locator('.action-label[aria-label^="New File"]:visible').first().click()
      await page.locator('.explorer-folders-view .monaco-inputbox input').fill('notes.py')
      await page.locator('.explorer-folders-view .monaco-inputbox input').press('Enter')
      await page.waitForFunction(() => document.querySelector('.tab.active')?.getAttribute('aria-label')?.startsWith('notes.py'))
      await editor().click()
      await type('again = 1')
    })
    const errorsBefore = pageErrors.length
    const blocked = await observe('explorer: try to create .vscode/settings.json', async () => {
      await explorer().hover()
      await page.locator('.action-label[aria-label^="New File"]:visible').first().click()
      await page.locator('.explorer-folders-view .monaco-inputbox input').fill('.vscode/settings.json')
      await page.locator('.explorer-folders-view .monaco-inputbox input').press('Enter')
      await page.waitForTimeout(800)
    })
    check(!blocked.some(e => e.type.startsWith('fs.') && /\.vscode/.test(e.path ?? '')) && !Object.keys(await page.evaluate(() => window.drafttraceIde.readFiles())).some(p => p.startsWith('.vscode')), 'workspace settings folder cannot be created')
    globalThis.expectedPageErrors = pageErrors.slice(errorsBefore)
    const outside = await debug('writeOutsideWorkspace', '/scratch.py')
    check(outside.startsWith('refused'), 'writing a file outside the workspace folder (as Save As elsewhere would) is refused', outside)
    await page.keyboard.press('Escape')
    await debug('setUserSetting', 'files.autoSave', 'afterDelay')
  })

  // -------------------------------------------------------------------------
  await section('8b. Only what the record can hold', async () => {
    // A workspace of its own (59 files, one in a folder), so the main session is not cluttered.
    const deep = `pkg/${'u'.repeat(90)}/${'v'.repeat(90)}.py`
    const seed = Object.fromEntries([...Array.from({ length: 57 }, (_, i) => [`f${i}.py`, '']), ['main.py', 'x = 1\n'], [deep, '']])
    const limited = await context.newPage()
    const errors = []
    limited.on('pageerror', e => errors.push(e.message))
    await limited.addInitScript(files => { window.drafttraceIdeConfig = { files, open: 'main.py', theme: 'light', debugHooks: true } }, seed)
    await limited.goto(server.url)
    await limited.waitForFunction(() => document.documentElement.dataset.ideReady === 'true', null, { timeout: 60_000 })
    await limited.waitForTimeout(800)
    const write = (path, text) => limited.evaluate(([p, t]) => window.drafttraceIde.debug.writeUri(`file:///workspace/${p}`, t), [path, text])
    const toast = (re) => limited.locator('.dt-limit-notice[role=alert]').getByText(re).first().waitFor({ timeout: 5000 }).then(() => true, () => false)
    const fsEvents = () => limited.evaluate(() => window.drafttraceIde.events.filter(e => e.type.startsWith('fs.')).map(e => [e.type, e.path ?? e.from]))
    check(await write('f59.py', '') === 'written', 'the 60th file can be created')
    const sixtyFirst = await write('f60.py', '')
    check(/^refused: .*Not created: a workspace holds at most 60 files\./.test(sixtyFirst), 'a 61st file is refused, saying why', sixtyFirst)
    const longName = `${'d'.repeat(195)}/solution.py`
    const tooLong = await write(longName, '')
    check(/^refused: .*That name cannot be used here/.test(tooLong) && !(await fsEvents()).some(([t, p]) => t === 'fs.write' && p?.startsWith('ddd')), 'a path the record cannot store is refused, saying why; no such file appears', tooLong)
    const big = await write('main.py', 'x'.repeat(200_001))
    check(/^refused: .*Not saved: the file would be longer than the workspace can hold/.test(big), 'saving a file longer than the record can hold is refused, saying why', big)
    // Paste that would make the open file longer than the record can hold: refused in the editor.
    await putExternalText('y'.repeat(200_001))
    await limited.bringToFront()
    await limited.locator('.editor-instance .monaco-editor .view-lines').first().click({ position: { x: 5, y: 5 } })
    const before = await limited.evaluate(() => window.drafttraceIde.events.length)
    await limited.keyboard.press(`${MOD}+v`)
    await limited.waitForTimeout(800)
    const after = (await limited.evaluate(() => window.drafttraceIde.events)).slice(before)
    check(!after.some(e => e.type === 'edit' || e.type === 'clipboard.paste') && await limited.evaluate(() => window.drafttraceIde.debug.value()) === 'x = 1\n', 'a paste that would make the file longer than the record can hold changes nothing', after.map(e => e.type))
    check(await toast(/Not pasted: main\.py would be longer than the workspace can hold/), 'the student is told why the paste was refused')
    // The same paste from the command palette and the editor's context menu (no DOM paste event: they read the clipboard API).
    for (const route of ['palette', 'context menu']) {
      await limited.locator('.dt-limit-notice').evaluateAll((els) => els.forEach((el) => el.remove())).catch(() => {})
      await limited.locator('.editor-instance .monaco-editor .view-lines').first().click({ position: { x: 5, y: 5 } })
      const from = await limited.evaluate(() => window.drafttraceIde.events.length)
      if (route === 'palette') {
        await limited.keyboard.press('F1')
        await limited.locator('.quick-input-widget input').fill('>Paste')
        await limited.locator('.quick-input-list .monaco-list-row', { hasText: /^Paste/ }).first().waitFor()
        await limited.keyboard.press('Enter')
      } else {
        await limited.locator('.editor-instance .monaco-editor .view-lines').first().click({ button: 'right', position: { x: 5, y: 5 } })
        const item = limited.locator('.monaco-menu .action-label', { hasText: /^Paste$/ }).first()
        await item.waitFor()
        await limited.waitForTimeout(400)
        await item.click()
      }
      await limited.waitForTimeout(1200)
      const evs = (await limited.evaluate(() => window.drafttraceIde.events)).slice(from)
      check(!evs.some(e => e.type === 'edit') && await limited.evaluate(() => window.drafttraceIde.debug.value()) === 'x = 1\n', `a ${route} paste that would make the file longer than the record can hold changes nothing`, evs.map(e => e.type))
      check(await toast(/Not pasted: main\.py would be longer than the workspace can hold/), `the student is told why the ${route} paste was refused`)
    }
    // A paste that fits still goes in from the palette.
    await putExternalText('z = 3')
    await limited.bringToFront()
    await limited.locator('.editor-instance .monaco-editor .view-lines').first().click({ position: { x: 5, y: 5 } })
    await limited.keyboard.press('F1')
    await limited.locator('.quick-input-widget input').fill('>Paste')
    await limited.locator('.quick-input-list .monaco-list-row', { hasText: /^Paste/ }).first().waitFor()
    await limited.keyboard.press('Enter')
    await limited.waitForTimeout(800)
    check((await limited.evaluate(() => window.drafttraceIde.debug.value())).includes('z = 3'), 'a palette paste that fits goes in')
    await limited.keyboard.press(`${MOD}+z`)
    // Explorer: New File with a name the record cannot store shows the reason.
    await limited.locator('.explorer-folders-view').hover()
    await limited.locator('.action-label[aria-label^="New File"]:visible').first().click()
    await limited.locator('.explorer-folders-view .monaco-inputbox input').fill('x'.repeat(210) + '.py')
    await limited.locator('.explorer-folders-view .monaco-inputbox input').press('Enter')
    check(await toast(/cannot be used here/), 'the explorer shows why a new file with that name was refused')
    check(!(await fsEvents()).some(([t, p]) => t === 'fs.write' && p?.startsWith('xxx')), 'and no such file was created')
    await limited.keyboard.press('Escape')
    // Explorer: renaming a file to such a name is refused the same way.
    await limited.locator('.explorer-folders-view').getByText('f0.py', { exact: true }).click()
    await limited.keyboard.press(MAC ? 'Enter' : 'F2')
    await limited.locator('.explorer-folders-view .monaco-inputbox input').fill('y'.repeat(210) + '.py')
    await limited.locator('.explorer-folders-view .monaco-inputbox input').press('Enter')
    await limited.waitForTimeout(800)
    check(!(await fsEvents()).some(([t]) => t === 'fs.rename') && Object.keys(await limited.evaluate(() => window.drafttraceIde.readFiles())).includes('f0.py'), 'renaming a file to a name the record cannot store is refused; the file keeps its name')
    await limited.keyboard.press('Escape')
    // Renaming a folder so that a file inside it gets a path the record cannot store: refused before anything moves.
    const movedFolder = await limited.evaluate((to) => window.drafttraceIde.debug.renameUri('file:///workspace/pkg', `file:///workspace/${to}`), 'p'.repeat(20))
    check(/^refused: .*cannot be used here/.test(movedFolder) && Object.keys(await limited.evaluate(() => window.drafttraceIde.readFiles())).includes(deep), 'renaming a folder that would give a file inside it a path the record cannot store is refused; the files stay', movedFolder)
    check(await toast(/That name cannot be used here\./), 'the student is told why the folder was not renamed')
    // All files together past what the runner accepts (5 MB of UTF-8): the save that would cross it is refused.
    const wide = '\u20ac'.repeat(190_000) // 3 bytes each: 570,000 bytes a file
    const fills = []
    for (let i = 0; i < 8; i++) fills.push(await write(`f${i}.py`, wide))
    check(fills.every((r) => r === 'written'), 'files up to 5 MB in all are saved', fills)
    const over = await write('f8.py', wide)
    check(/^refused: .*Not saved: your files would be larger than the workspace can hold \(5 MB in all\)\./.test(over), 'a save that would take the workspace past 5 MB is refused, saying why', over)
    check(await toast(/larger than the workspace can hold \(5 MB in all\)/), 'the student sees the reason')
    check((await limited.evaluate(() => window.drafttraceIde.readFiles()))['f8.py'] === '', 'and the file keeps what it had')
    check(await write('f0.py', '') === 'written', 'making a file smaller is always allowed')
    globalThis.limitPageErrors = errors
    await limited.close()
    await page.bringToFront()
  })

  // -------------------------------------------------------------------------
  await section('9. EOL handling and replay integrity', async () => {
    await openFile('windows.txt')
    check(!(await page.locator('.statusbar-item', { hasText: /^(CRLF|LF)$/ }).isVisible()), 'the status bar has no line-ending switch')
    const changeEol = await page.evaluate(() => window.drafttraceIde.runCommand('workbench.action.editor.changeEOL').then(() => 'ran', e => `refused: ${e.message}`))
    check(changeEol.startsWith('refused'), 'the "Change End of Line Sequence" command does not run from any route', changeEol)
    await docEnd()
    const crlf = editsOf(await observe('Enter in a CRLF file (seeded CRLF; real seeds are LF)', async () => { await type('three'); await page.keyboard.press('Enter') }))
    check(crlf.at(-1)?.changes[0].text === '\r\n', 'Enter inserts "\\r\\n" in a CRLF document', crlf.at(-1)?.changes)
    // The EOL switch is gone from the UI; a script can still push one, and it must stay labelled.
    const eol = editsOf(await observe('EOL change CRLF → LF by page script (no UI route)', () => debug('setEol', 'LF')))
    check(eol.length === 1 && eol[0].reason.source === 'eolChange' && eol[0].isEolChange && eol[0].changes.length === 1 && !eol[0].changes[0].text.includes('\r'), 'an EOL change is one whole-document edit labelled eolChange', eol[0])
    await openFile('mixed.txt')
    await settle()
    const mixedOpen = (await events()).find(e => e.type === 'doc.open' && e.path === 'mixed.txt')
    check(mixedOpen && mixedOpen.text !== SEED['mixed.txt'], 'a mixed-EOL file is normalised when loaded: the editor text differs from the bytes on disk', mixedOpen?.text)
    await type('x')

    await page.evaluate(() => window.drafttraceIde.saveAll())
    await page.waitForTimeout(1500)
    await settle()
    const all = await events()
    const multi = all.filter(e => e.type === 'edit' && e.changes.length > 1)
    check(multi.length >= 4 && multi.every(e => e.changes.every((c, i) => i === 0 || c.offset + c.length <= e.changes[i - 1].offset)), `multi-change edits (${multi.length}) are ordered end-to-start, non-overlapping`)
    const withReasons = all.filter(e => e.type === 'edit' && e.reasons)
    console.log(`  edits carrying more than one reason: ${withReasons.length}${withReasons.length ? ' ' + JSON.stringify(withReasons.map(e => e.reasons)) : ''}`)
    checkEqual(all.filter(e => e.type === 'capture.integrityError'), [], 'capture\'s private copy never drifted from the editor')
    const { files, issues, editsApplied } = await page.evaluate(() => window.drafttraceIde.replay())
    const onDisk = await page.evaluate(() => window.drafttraceIde.readFilesBase64())
    const expectedIssues = issues.filter(i => i.path === 'mixed.txt' && (i.kind === 'open-mismatch' || i.kind === 'write-mismatch'))
    check(expectedIssues.some(i => i.kind === 'open-mismatch'), 'replay flags the mixed-EOL normalisation as open-mismatch (expected)', issues)
    checkEqual(issues.filter(i => !expectedIssues.includes(i)), [], 'replay reports no other issue')
    checkEqual(Object.keys(files).sort(), Object.keys(onDisk).sort(), 'replay produces the same set of files as the workspace')
    for (const path of Object.keys(onDisk).sort()) {
      if (path === 'mixed.txt') continue
      const replayed = Buffer.from(files[path] ?? '', 'utf8')
      const disk = Buffer.from(onDisk[path], 'base64')
      check(replayed.equals(disk), `replay of ${path} equals saved bytes (${disk.length} bytes)`, { replayed: replayed.toString(), disk: disk.toString() })
    }
    const mixedDisk = Buffer.from(onDisk['mixed.txt'], 'base64').toString()
    console.log(`  observation: mixed.txt replayed from seed ${files['mixed.txt'] === mixedDisk ? 'matches' : 'does NOT match'} saved bytes (seed ${JSON.stringify(SEED['mixed.txt'])}, saved ${JSON.stringify(mixedDisk)}, replay ${JSON.stringify(files['mixed.txt'])})`)
    console.log(`  replayed ${editsApplied} edits over ${Object.keys(files).length} files`)
    globalThis.replayStats = { editsApplied, events: all.length, files: Object.keys(files).length }
  })

  // -------------------------------------------------------------------------
  await section('10. Settings lock, theme, product name, AI surface', async () => {
    const before = await count()
    await debug('setUserSetting', 'editor.pasteAs.enabled', false)
    await page.waitForTimeout(800)
    const cfg = (await events()).slice(before).filter(e => e.type === 'config.change')
    check(cfg.some(e => e.keys.includes('editor.pasteAs.enabled')), 'changing a locked setting is recorded as config.change')
    await page.waitForFunction(() => window.drafttraceIde.debug.getSetting('editor.pasteAs.enabled') === true, null, { timeout: 5000 }).catch(() => {})
    checkEqual(await debug('getSetting', 'editor.pasteAs.enabled'), true, 'locked setting editor.pasteAs.enabled is restored to true')
    await debug('setUserSetting', '[python]', { 'editor.pasteAs.enabled': false })
    await page.waitForFunction(() => window.drafttraceIde.debug.getSetting('editor.pasteAs.enabled', 'python') === true, null, { timeout: 5000 }).catch(() => {})
    checkEqual(await debug('getSetting', 'editor.pasteAs.enabled', 'python'), true, 'a language-scoped override ("[python]") of a locked setting is also restored')
    // Read the effective value through a copy: with pasteAs disabled the editor stops writing a copy handle.
    await openFile('app.js')
    await docStart()
    await page.keyboard.press(MAC ? 'Shift+Meta+ArrowRight' : 'Shift+End')
    const copy = (await observe('copy after a student tried to disable editor.pasteAs.enabled', () => page.keyboard.press(`${MOD}+c`))).find(e => e.type === 'clipboard.copy')
    check(copy && !copy.copyId.startsWith('local-'), 'locked setting was restored: the copy still carries an editor copy handle', copy)

    const bg = () => page.evaluate(() => getComputedStyle(document.querySelector('.monaco-workbench')).backgroundColor)
    const light = await bg()
    await page.evaluate(() => window.drafttraceIde.setTheme('dark'))
    await page.waitForFunction(prev => getComputedStyle(document.querySelector('.monaco-workbench')).backgroundColor !== prev, light)
    const dark = await bg()
    check(light !== dark, `theme switches at runtime (light ${light} → dark ${dark})`)
    await page.evaluate(() => window.drafttraceIde.setTheme('light'))

    const forbidden = /VS ?Code|Visual Studio|Copilot/i
    const visibleText = () => page.evaluate(() => [document.title, document.body.innerText, ...[...document.querySelectorAll('[aria-label],[title],[placeholder]')].map(e => `${e.getAttribute('aria-label') ?? ''} ${e.getAttribute('title') ?? ''} ${e.getAttribute('placeholder') ?? ''}`)].join('\n'))
    check(!forbidden.test(await visibleText()), 'no "VS Code"/"Visual Studio"/"Copilot" in title, text, labels or tooltips')
    const paletteMatches = async query => {
      await page.keyboard.press('F1')
      await page.locator('.quick-input-widget input').fill('>' + query)
      await page.waitForTimeout(500)
      const rows = await page.locator('.quick-input-list .monaco-list-row').allInnerTexts()
      await page.keyboard.press('Escape')
      // The palette matches fuzzily; keep only rows that contain the query as a substring.
      return rows.map(r => r.split('\n')[0]).filter(r => r.toLowerCase().includes(query.toLowerCase()))
    }
    const chat = await paletteMatches('chat')
    const vscodeNamed = await paletteMatches('code')
    console.log(`  palette ">chat": ${JSON.stringify(chat)}`)
    check(chat.length === 0, 'no chat commands in the command palette', chat)
    check(!vscodeNamed.some(r => forbidden.test(r)), 'no palette command names the product "VS Code"', vscodeNamed.filter(r => forbidden.test(r)))
    const settingsCommands = await paletteMatches('settings')
    console.log(`  palette ">settings": ${JSON.stringify(settingsCommands)}`)
    const extensionCommands = await paletteMatches('extension')
    console.log(`  palette ">extension": ${JSON.stringify(extensionCommands)}`)
    check(!extensionCommands.some(r => /\binstall\b|marketplace|gallery/i.test(r)), 'no extension install / marketplace command', extensionCommands)
    const vscodeCommands = await paletteMatches('vscode')
    check(vscodeCommands.length === 0, 'no palette command mentions "vscode"', vscodeCommands)

    // Menus and dialogs: gear (Manage), accounts, application menu incl. Help, About.
    const menuText = async (open, label) => {
      await open()
      const menu = page.locator('.monaco-menu').last()
      await menu.waitFor({ timeout: 5000 })
      await page.waitForTimeout(300)
      const text = await menu.innerText()
      console.log(`  ${label}: ${JSON.stringify(text.split('\n').filter(Boolean))}`)
      return text
    }
    const scanned = []
    const gear = await menuText(() => page.locator('.activitybar .action-label[aria-label^="Manage"]').click(), 'gear menu')
    scanned.push(gear)
    checkEqual(gear.split('\n').map(l => l.trim()).filter(l => l && !/^[⌘⇧⌥⌃]|^Ctrl|^Shift|^Alt|^F\d/.test(l)), ['Command Palette...', 'Color Theme', 'Increase Font Size', 'Decrease Font Size', 'Reset Font Size'], 'gear menu holds exactly: Command Palette, Color Theme, font size')
    await page.keyboard.press('Escape')
    checkEqual(await page.locator('.action-label[aria-label^="Accounts"]').count(), 0, 'no Accounts button anywhere')
    checkEqual(await page.locator('.part.titlebar:visible, .menubar:visible').count(), 0, 'no title bar or application menu (the host page owns the top bar)')
    // The theme picker offers exactly DraftTrace's two themes.
    await page.evaluate(() => { void window.drafttraceIde.runCommand('workbench.action.selectTheme') })
    await page.locator('.quick-input-list .monaco-list-row').first().waitFor()
    await page.waitForTimeout(300)
    const themes = (await page.locator('.quick-input-list .monaco-list-row').allInnerTexts()).map(t => t.split('\n')[0].trim())
    await page.keyboard.press('Escape')
    console.log(`  theme picker: ${JSON.stringify(themes)}`)
    scanned.push(themes.join('\n'))
    checkEqual(themes.filter(t => !/^(light|dark) themes$/i.test(t)).sort(), ['DraftTrace Dark', 'DraftTrace Light'], 'the theme picker offers exactly DraftTrace Light and DraftTrace Dark')
    await page.evaluate(() => { void window.drafttraceIde.runCommand('workbench.action.showAboutDialog') }) // resolves only when closed
    const about = await page.locator('.monaco-dialog-box').innerText({ timeout: 5000 }).catch(() => '(no About dialog)')
    console.log(`  about dialog: ${JSON.stringify(about.replace(/\s+/g, ' ').slice(0, 300))}`)
    scanned.push(about)
    await page.keyboard.press('Escape')
    check(!scanned.some(t => forbidden.test(t)), 'no "VS Code"/"Visual Studio"/"Copilot" in the gear menu, theme picker or About dialog', scanned.filter(t => forbidden.test(t)))
    check(!forbidden.test(await visibleText()), 'still none in visible text after opening menus')
  })

  // -------------------------------------------------------------------------
  await section('11. Run command, terminal and output panel', async () => {
    // Alternate files: the title-bar button must follow the active file every time (it once held the previous one).
    for (const path of ['app.js', 'main.py', 'app.js', 'main.py']) {
      await openFile(path)
      const before = await page.evaluate(() => window.drafttraceIde.run.requests.length)
      await page.locator('.editor-actions .action-label[aria-label^="Run"]').first().click()
      await page.waitForFunction(n => window.drafttraceIde.run.requests.length > n, before)
      const req = await page.evaluate(() => window.drafttraceIde.run.requests.at(-1))
      checkEqual(req.path, path, `title-bar Run receives the active file (${path})`)
    }
    const terminal = page.locator('.terminal-wrapper .xterm').first()
    await terminal.waitFor()
    // Read the terminal back the way a user would: select all, copy, read the clipboard.
    const terminalText = async () => {
      await page.evaluate(async () => {
        await window.drafttraceIde.runCommand('workbench.action.terminal.selectAll')
        await window.drafttraceIde.runCommand('workbench.action.terminal.copySelection')
      })
      return page.evaluate(() => navigator.clipboard.readText())
    }
    let shown = ''
    for (let i = 0; i < 20 && !shown.includes('Run requested for main.py'); i++) { await page.waitForTimeout(250); shown = await terminalText() }
    check(shown.includes('Run requested for app.js') && shown.includes('Run requested for main.py'), 'text written by the host appears in the terminal panel', shown)
    checkEqual(await page.locator('.part.panel .composite-bar .action-label[aria-label^="Output"]:visible').count(), 0, 'the panel shows the program terminal and no Output tab')
    await terminal.click()
    await type('input 7')
    await page.keyboard.press('Enter')
    await page.waitForFunction(() => window.drafttraceIde.run.terminalInput.join('').includes('input 7\r'))
    check(true, 'keys typed into the terminal reach the host as input')
    let echoed = ''
    for (let i = 0; i < 20 && !echoed.includes('input 7'); i++) { await page.waitForTimeout(250); echoed = await terminalText() }
    check(echoed.includes('input 7'), 'host echo of the typed input is visible in the terminal')
    // F5 runs the program (and does not reload the page, which would lose the files).
    await page.evaluate(() => { window.__notReloaded = true })
    await openFile('main.py')
    const beforeF5 = await page.evaluate(() => window.drafttraceIde.run.requests.length)
    await page.keyboard.press('F5')
    await page.waitForFunction(n => window.drafttraceIde.run.requests.length > n, beforeF5).catch(() => {})
    check(await page.evaluate(n => window.__notReloaded === true && window.drafttraceIde.run.requests.length > n && window.drafttraceIde.run.requests.at(-1).path === 'main.py', beforeF5), 'F5 runs the active file and does not reload the page')
    await page.keyboard.press('F1')
    await page.locator('.quick-input-widget input').fill('>Run')
    await page.waitForTimeout(400)
    const rows = await page.locator('.quick-input-list .monaco-list-row').allInnerTexts()
    await page.keyboard.press('Escape')
    check(rows.some(r => /^Program: Run/.test(r)), 'Run is in the command palette as "Program: Run"', rows)
    await page.evaluate(() => window.drafttraceIde.run.output.show())
    await page.waitForFunction(() => document.querySelector('.panel')?.innerText.replace(/\u00a0/g, ' ').includes('Run requested for main.py'))
    check(true, 'output channel "Program Output" shows host-written lines')
  })

  // -------------------------------------------------------------------------
  await section('12. Routes by which text could enter the workspace unrecorded', async () => {
    // Curation: what is visible, bound to keys, and runnable.
    const inv = await debug('inventory')
    checkEqual(inv.menuViolations, [], 'every menu (context menus, title bars, gear) shows only allowlisted commands')
    checkEqual(inv.boundPaletteNotAllowed, [], 'no default keybinding reaches a palette command outside the allowlist')
    checkEqual(inv.boundUnreviewed, [], 'every other keybinding command matches a reviewed internal family (a library upgrade adding one fails here)')
    checkEqual(inv.boundDenied, [], 'no default keybinding reaches a denied command')
    checkEqual(inv.allowlistedMissing, [], 'every allowlisted command exists in this build (no stale entries)')
    if (inv.deniedButMissing.length) console.log(`  denied ids not registered in this build (harmless): ${JSON.stringify(inv.deniedButMissing)}`)
    checkEqual([...inv.quickAccessPrefixes].sort(), ['', '>', ':', '?'].sort(), 'quick open offers only files, commands, go-to-line and help')
    const rows = await paletteRows()
    console.log(`  palette (${rows.length} rows): ${JSON.stringify(rows)}`)
    checkEqual(rows.filter(r => FORBIDDEN_PALETTE.test(r)), [], 'the palette lists no developer, snippet, settings/keybinding, untitled/Save As, encoding/EOL, open-file, window or chat command')
    for (const wanted of ['Program: Run', 'Toggle Line Comment', 'Find', 'Replace', 'Search: Find in Files', 'Search: Replace in Files', 'Preferences: Color Theme', 'Increase Editor Font Size', 'File: New File...', 'Add Cursor Below', 'View: Toggle Terminal', 'Undo'])
      check(rows.includes(wanted), `the palette still offers "${wanted}"`)
    // Prefixes for symbols, views, terminals and text search fall back to the file picker.
    for (const prefix of ['@', '#', 'view ', '%', 'term ']) {
      await page.keyboard.press(`${MOD}+p`)
      await page.locator('.quick-input-widget input').fill(prefix)
      await page.waitForTimeout(300)
      const quick = await page.locator('.quick-input-widget').innerText()
      await page.keyboard.press('Escape')
      check(!/symbol|No editor symbols|Open View|Terminal|search/i.test(quick), `quick open "${prefix}" does not reach a removed provider`, quick.slice(0, 200))
    }
    // The palette rows carry no "Configure Keybinding" gear.
    await page.keyboard.press('F1')
    await page.locator('.quick-input-widget input').fill('>Toggle Line Comment')
    await page.locator('.quick-input-list .monaco-list-row').first().hover()
    checkEqual(await page.locator('.quick-input-list .monaco-list-row .action-label[aria-label*="Keybinding"]').count(), 0, 'palette rows have no "Configure Keybinding" button')
    await page.keyboard.press('Escape')

    // Denied commands do not run from any route (keybinding, menu, palette, extension API, script).
    const denied = ['workbench.action.openSnippets', 'workbench.action.files.newUntitledFile', 'workbench.action.files.saveAs', 'workbench.action.editor.changeEncoding',
      'workbench.action.files.openFile', 'filesExplorer.copy', 'filesExplorer.paste', 'workbench.action.reloadWindow', 'workbench.action.newWindow', 'workbench.action.url.openUrl',
      'workbench.files.action.compareWithClipboard', 'search.action.openNewEditor', 'workbench.action.inspectContextKeys', 'workbench.action.terminal.new', 'workbench.action.terminal.runSelectedText',
      'search.action.copyMatch', 'workbench.action.files.copyPathOfActiveFile']
    const ran = await page.evaluate(async ids => {
      const out = {}
      for (const id of ids) out[id] = await window.drafttraceIde.runCommand(id).then(() => 'ran', e => /not found/.test(e.message) ? 'refused' : `error: ${e.message}`)
      return out
    }, denied)
    checkEqual(Object.entries(ran).filter(([, r]) => r !== 'refused'), [], `${denied.length} channel commands are refused by the command service`)
    // Keys that would open the settings, keybindings or snippets editors do nothing.
    await openFile('main.py')
    const before = await count()
    await page.keyboard.press(`${MOD}+k`); await page.keyboard.press(`${MOD}+s`)
    await page.keyboard.press(`${MOD}+,`)
    await page.waitForTimeout(500)
    checkEqual(await page.locator('.tab').evaluateAll(t => t.map(e => e.getAttribute('aria-label')).filter(l => !/\.(py|js|txt)\b/.test(l ?? ''))), [], 'keyboard shortcuts for settings/keybindings open no editor')
    checkEqual((await events()).slice(before).filter(e => e.type === 'doc.open'), [], 'and no document')

    // User data: keybindings.json and user snippets cannot be written; settings can.
    check((await debug('setUserKeybindings', '[{"key":"ctrl+k","command":"type","args":{"text":"from a keybinding"}}]')).startsWith('refused'), 'user keybindings.json cannot be written')
    check((await debug('writeUri', 'vscode-userdata:/User/snippets/python.json', '{"x":{"prefix":"x","body":"from a snippet"}}')).startsWith('refused'), 'user snippets cannot be written')
    await debug('setUserSetting', 'editor.fontSize', 15)
    await page.waitForFunction(() => window.drafttraceIde.debug.getSetting('editor.fontSize') === 15, null, { timeout: 5000 }).catch(() => {})
    checkEqual(await debug('getSetting', 'editor.fontSize'), 15, 'user settings stay writable (theme, font size)')
    await debug('setUserSetting', 'editor.fontSize', 14)

    // New files must start empty (closes Save As, untitled save, explorer paste/duplicate and uploads).
    check((await debug('writeUri', 'file:///workspace/saved_as.py', 'print("from nowhere")')).startsWith('refused'), 'a new workspace file with content not produced in the editor is refused')
    check(!(await page.evaluate(() => Object.keys(window.drafttraceIde.readFiles()))).includes('saved_as.py'), 'and it does not exist')
    // Untitled editors: the empty tab bar's double-click no longer opens one.
    const untitledBefore = await count()
    const tabs = await page.locator('.tabs-container').first().boundingBox()
    await page.mouse.dblclick(tabs.x + tabs.width - 20, tabs.y + tabs.height / 2)
    await page.keyboard.press(MAC ? 'Meta+Alt+n' : 'Control+Alt+n')
    await page.waitForTimeout(500)
    checkEqual((await events()).slice(untitledBefore).filter(e => e.type === 'doc.open'), [], 'double-clicking the empty tab bar and the new-file shortcut open no untitled editor')
    check(!(await page.locator('.tab').evaluateAll(t => t.map(e => e.getAttribute('aria-label') ?? ''))).some(l => /Untitled/.test(l)), 'no Untitled tab exists')
    // Explorer copy/paste of a file.
    const pasteBefore = await count()
    await explorer().getByText('app.js', { exact: true }).click()
    await page.keyboard.press(`${MOD}+c`)
    await page.keyboard.press(`${MOD}+v`)
    await page.waitForTimeout(600)
    checkEqual((await events()).slice(pasteBefore).filter(e => e.type.startsWith('fs.')), [], 'copy and paste of a file in the explorer creates nothing')

    // A paste that also carries a link or files: the editor's link/path providers would insert text
    // through an edit not labelled paste. Capture has the editor paste only the plain text, as a paste.
    await openFile('main.py')
    await docEnd()
    const linkPaste = await observe('paste carrying text/uri-list as well as text', () => page.evaluate(() => {
      const data = new DataTransfer()
      data.setData('text/plain', 'link_paste_text')
      data.setData('text/uri-list', 'file:///etc/hosts')
      document.activeElement.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
    }))
    const linkPasteEvent = linkPaste.find(e => e.type === 'clipboard.paste')
    const linkPasteEdit = editsOf(linkPaste)[0]
    check(linkPasteEvent?.plainTextOnly && linkPasteEdit?.reason.kind === 'paste' && linkPasteEdit.changes[0].text === 'link_paste_text' && linkPasteEdit.paste?.pasteSeq === linkPasteEvent.seq, 'it is recorded as a paste of the plain text, linked to its paste event', [linkPasteEvent, linkPasteEdit?.reason, linkPasteEdit?.changes])
    await page.keyboard.press(`${MOD}+z`)
    await settle()

    // Drag-and-drop from outside the page (trusted CDP drags): a file onto the explorer, text onto the editor.
    const dropBefore = await count()
    const guardBefore = await page.evaluate(() => ({ ...window.drafttraceIde.dropGuard }))
    const drag = await context.newCDPSession(page)
    const exp = await explorer().boundingBox()
    const ed = await editor().boundingBox()
    const drops = [
      { x: exp.x + 60, y: exp.y + exp.height - 30, data: { items: [{ mimeType: 'text/plain', data: 'dropped' }], files: [fileURLToPath(import.meta.url)], dragOperationsMask: 1 } },
      { x: ed.x + 80, y: ed.y + 40, data: { items: [{ mimeType: 'text/plain', data: 'dropped_text = 1' }], dragOperationsMask: 1 } },
    ]
    for (const d of drops) for (const type of ['dragEnter', 'dragOver', 'drop']) await drag.send('Input.dispatchDragEvent', { type, x: d.x, y: d.y, data: d.data })
    await page.waitForTimeout(800)
    const guard = await page.evaluate(() => ({ ...window.drafttraceIde.dropGuard }))
    check(guard.refused > guardBefore.refused && guard.lastTrusted, `external drags reached the page as trusted events and were refused (${guard.refused - guardBefore.refused} events)`, guard)
    checkEqual((await events()).slice(dropBefore).filter(e => e.type.startsWith('fs.') || e.type === 'edit' || e.type === 'doc.open'), [], 'dropping a file or text from outside creates or changes nothing')
    check(new URL(page.url()).pathname === '/ide/', 'the page did not navigate to the dropped file')

    // Chrome that has no function here.
    for (const id of ['status.editor.eol', 'status.editor.encoding', 'status.workbench.keyboardLayout'])
      check(!(await page.locator(`[id="${id}"]`).isVisible().catch(() => false)), `status bar entry ${id} is not shown`)

    // New files typed into at once: this raced the worker tokenizer ("Cannot set null/undefined state").
    const errorsBeforeStress = pageErrors.length
    for (let i = 0; i < 8; i++) {
      await explorer().hover()
      await page.locator('.action-label[aria-label^="New File"]:visible').first().click()
      await page.locator('.explorer-folders-view .monaco-inputbox input').fill(`quick${i}.py`)
      await page.locator('.explorer-folders-view .monaco-inputbox input').press('Enter')
      await page.waitForFunction(n => document.querySelector('.tab.active')?.getAttribute('aria-label')?.startsWith(n), `quick${i}.py`)
      await page.keyboard.type('x = 1\n')
    }
    await page.waitForTimeout(800)
    checkEqual(pageErrors.slice(errorsBeforeStress), [], '8 new files typed into immediately: no page errors')

    // Drags that start in the page still work: move a file into a folder in the explorer.
    const move = await observe('explorer: drag util.py into lib/', () => explorer().getByText('util.py', { exact: true }).dragTo(explorer().getByText('lib', { exact: true })))
    check(move.some(e => e.type === 'fs.rename' && e.from === 'util.py' && e.to === 'lib/util.py'), 'dragging a file onto a folder inside the explorer still moves it (internal drags carry the page\'s marker)', move.map(e => [e.type, e.from, e.to]))

    // Search and replace across files, including a file that was never opened.
    let searchSummary = ''
    let previewOpened = false
    await putExternalText('VALUE')
    const replace = await observe('Search: replace "TOKEN" → "VALUE" (pasted from outside) in all files (lib/data.py never opened)', async () => {
      await page.keyboard.press(`${MOD}+Shift+h`)
      const find = page.locator('.search-view .search-widget .monaco-findInput textarea, .search-view .search-widget .monaco-findInput input').first()
      await find.fill('TOKEN')
      await page.locator('.search-view .replace-input textarea, .search-view .replace-input input').first().focus()
      await page.keyboard.press(`${MOD}+v`)
      await page.locator('.search-view .monaco-list-row', { hasText: 'data.py' }).first().waitFor()
      searchSummary = (await page.locator('.search-view .messages').innerText()).trim()
      // Clicking a match with a replace string opens the replace preview (a diff editor).
      const tabsBefore = await page.locator('.tab').count()
      await page.locator('.search-view .monaco-list-row', { hasText: /print\(/ }).first().click()
      previewOpened = await page.waitForFunction(n => document.querySelectorAll('.tab').length > n && !!document.querySelector('.editor-instance .monaco-diff-editor'), tabsBefore, { timeout: 4000 }).then(() => true, () => false)
      await page.locator('.search-view .replace-container .action-label[aria-label^="Replace All"]').first().click()
      await page.locator('.monaco-dialog-box .monaco-button', { hasText: /^Replace$/ }).click()
      await page.waitForFunction(() => window.drafttraceIde.readFiles()['lib/data.py']?.includes('VALUE'), null, { timeout: 5000 })
    })
    check(/^\d+ results? in \d+ files?$/.test(searchSummary), 'the search summary has no "Open in editor" link (search editors are removed) and no dangling separator', searchSummary)
    const replaceOpen = replace.find(e => e.type === 'doc.open' && e.path === 'lib/data.py')
    const replaceEdit = editsOf(replace).find(e => e.path === 'lib/data.py')
    const replaceWrite = replace.find(e => e.type === 'fs.write' && e.path === 'lib/data.py')
    check(replaceOpen && replaceEdit && replaceWrite && replaceOpen.seq < replaceEdit.seq && replaceEdit.seq < replaceWrite.seq, 'replace across files: the unopened file is opened (doc.open), edited (edit) and saved (fs.write), in that order', replace.map(e => [e.seq, e.type, e.path]))
    check(replaceEdit?.changes.length === 2 && replaceEdit.changes.every(c => c.removed === 'TOKEN' && c.text === 'VALUE'), 'the replace is one edit with one change per match', replaceEdit?.changes)
    console.log(`  replace-in-files edit label: ${JSON.stringify(replaceEdit?.reason)}`)
    check(replaceEdit && replaceEdit.reason.source !== 'cursor' && !(replaceEdit.reason.kind === 'type'), 'and it is not labelled as typing or paste', replaceEdit?.reason)
    const searchPaste = replace.find(e => e.type === 'clipboard.paste' && e.target === 'search')
    check(searchPaste?.origin === 'external' && replaceEdit?.inputPaste?.some(p => p.pasteSeq === searchPaste.seq && p.target === 'search' && p.origin === 'external'), 'the search view\'s Replace-box paste is recorded and linked from the replace edit (inputPaste)', [searchPaste, replaceEdit?.inputPaste])
    check(previewOpened, 'clicking a match opens the replace preview (diff inputs are not mistaken for untitled editors)')
    const scriptEdits = editsOf(await events()).filter(e => e.reason.source === 'unknown' && e.reason.name === 'pushEditOperation')
    console.log(`  unknown/pushEditOperation edits: ${JSON.stringify(scriptEdits.map(e => ({ path: e.path, command: e.command?.id ?? null, input: e.input ? `${e.input.type}${e.input.sameTask ? ' same-task' : ''}` : null, inputPaste: !!e.inputPaste })))}`)
    await page.keyboard.press('Escape')
    await page.evaluate(() => window.drafttraceIde.runCommand('workbench.view.explorer'))
  })

  // -------------------------------------------------------------------------
  await section('13. Page errors over the whole session', async () => {
    const expected = globalThis.expectedPageErrors ?? []
    check(expected.every(m => /That name is reserved in this workspace/.test(m)), 'the only page errors from the blocked .vscode create are the block itself', expected)
    const other = pageErrors.filter(m => !expected.includes(m))
    checkEqual(other, [], 'no uncaught page errors besides the blocked-path one (the tokenizer error once tolerated here is fixed)')
    const unexpectedReasons = consoleErrors.filter(m => /Unexpected reasons/.test(m))
    checkEqual(unexpectedReasons, [], 'no "Unexpected reasons" errors from the extension host bridge')
    console.log(`  console errors (${consoleErrors.length}): ${JSON.stringify(consoleErrors.slice(0, 5))}`)
    console.log(`  page errors with context:\n${errorContext.join('\n')}`)

    // The whole adversarial session, replayed once more at the end and written out.
    await page.evaluate(() => window.drafttraceIde.saveAll())
    await page.waitForTimeout(1200)
    await settle()
    const { issues } = await page.evaluate(() => window.drafttraceIde.replay())
    checkEqual(issues.filter(i => !(i.path === 'mixed.txt' && (i.kind === 'open-mismatch' || i.kind === 'write-mismatch'))), [], 'end of the adversarial session: replay reports no issue beyond the seeded mixed-EOL file')
    const copies = verifyCopySources(await events())
    console.log(`  copy positions verified: ${copies.checked} copies (${copies.withOffset} with offset, ${copies.multi} multi-range, ${copies.wholeLine} whole-line)`)
    // The one copy section 7 rewrote through a page script is expected to have no positions.
    checkEqual(copies.problems.filter(p => !(p.e?.sourceMismatch && p.e.text === 'REWRITTEN_BY_SCRIPT')), [], 'every clipboard.copy\'s positions rebuild its text from the replayed document (except the one a script rewrote, flagged sourceMismatch)')
    await writeSession(page, 'session-1.json')
  })

  // -------------------------------------------------------------------------
  await section('14. Second visit, reload and bundle size', async () => {
    await page.close() // measure the second visit alone, with the same HTTP cache
    const second = await context.newPage()
    const secondCdp = await context.newCDPSession(second)
    await secondCdp.send('Network.enable')
    const reqs = new Map()
    const stats = { requests: 0, cached: 0, revalidated: 0, bytes: 0 }
    secondCdp.on('Network.responseReceived', e => reqs.set(e.requestId, { status: e.response.status, cached: e.response.fromDiskCache || e.response.fromMemoryCache }))
    secondCdp.on('Network.requestServedFromCache', e => { const r = reqs.get(e.requestId); if (r) r.cached = true })
    secondCdp.on('Network.loadingFinished', e => { const r = reqs.get(e.requestId); if (r) { stats.requests++; stats.bytes += e.encodedDataLength; if (r.cached) stats.cached++; if (r.status === 304) stats.revalidated++ } })
    const errs = []
    second.on('pageerror', e => errs.push(e.message))
    await second.addInitScript(seed => { window.drafttraceIdeConfig = { files: seed, open: 'main.py', theme: 'light' } }, SEED)
    const t0 = Date.now()
    await second.goto(server.url, { waitUntil: 'commit' })
    await second.waitForFunction(() => document.documentElement.dataset.ideReady === 'true', null, { timeout: 60_000 })
    const readyMs = Number(await second.evaluate(() => document.documentElement.dataset.ideReadyMs))
    await second.waitForTimeout(1000)
    globalThis.secondVisit = { ...stats, wallMs: Date.now() - t0, readyMs }
    checkEqual(errs, [], 'second visit (warm HTTP cache) boots without page errors')
    check(globalThis.firstVisit && stats.bytes < globalThis.firstVisit.bytes / 10, `second visit transfers under 10% of the first (${(stats.bytes / 1024).toFixed(0)} KiB vs ${((globalThis.firstVisit?.bytes ?? 0) / 1024).toFixed(0)} KiB)`)
    // Edit and save, then reload: the page asks before leaving (files live in the page until the
    // server stores them); accepting it reloads, and the workspace starts from the seed again.
    await second.locator('.editor-instance .monaco-editor .view-lines').first().click({ position: { x: 5, y: 5 } })
    await second.keyboard.type('edited ')
    await second.evaluate(() => window.drafttraceIde.saveAll())
    await second.waitForTimeout(300)
    await second.evaluate(() => { window.__beforeReload = true })
    const dialogs = []
    second.on('dialog', d => { dialogs.push(d.type()); void d.accept() })
    await second.reload()
    await second.waitForFunction(() => document.documentElement.dataset.ideReady === 'true', null, { timeout: 60_000 })
    check(dialogs.includes('beforeunload'), 'leaving the page after editing asks first (beforeunload)', dialogs)
    check(await second.evaluate(() => window.__beforeReload === undefined), 'the page really reloaded')
    const reloaded = await second.evaluate(() => window.drafttraceIde.readFiles())
    checkEqual(reloaded, Object.fromEntries(Object.entries(SEED).sort(([a], [b]) => a.localeCompare(b))), 'reload boots cleanly and starts from the seed again: the saved edit is gone (no state survives in the page)')
    checkEqual(errs, [], 'reload produces no page errors')
    await second.close()

    const files = []
    const walk = async dir => { for (const entry of await readdir(dir, { withFileTypes: true })) { const p = join(dir, entry.name); if (entry.isDirectory()) await walk(p); else files.push(p) } }
    await walk(DIST)
    const sizes = []
    for (const f of files) {
      const raw = await readFile(f)
      sizes.push({ file: f.slice(DIST.length + 1), raw: raw.length, gzip: gzipSync(raw, { level: 9 }).length, br: brotliCompressSync(raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 9 } }).length })
    }
    const total = sizes.reduce((a, s) => ({ raw: a.raw + s.raw, gzip: a.gzip + s.gzip, br: a.br + s.br }), { raw: 0, gzip: 0, br: 0 })
    globalThis.bundle = { files: sizes.length, total, largest: sizes.sort((a, b) => b.raw - a.raw).slice(0, 8) }
  })
  // -------------------------------------------------------------------------
  await section('15. A plain student session (fixture: session-2.json)', async () => {
    const student = await context.newPage()
    const errs = []
    student.on('pageerror', e => errs.push(`${e.message}\n    ${(e.stack ?? '').split('\n').slice(1, 5).join('\n    ')}`))
    await student.addInitScript(seed => { window.drafttraceIdeConfig = { files: seed, open: 'main.py', theme: 'light' } }, STUDENT_SEED)
    await student.goto(server.url, { waitUntil: 'commit' })
    await student.waitForFunction(() => document.documentElement.dataset.ideReady === 'true', null, { timeout: 60_000 })
    const ed = () => student.locator('.editor-instance .monaco-editor .view-lines').first()
    const key = k => student.keyboard.press(k)
    const typ = t => student.keyboard.type(t, { delay: 20 })
    await ed().click({ position: { x: 5, y: 5 } })
    await key(MAC ? 'Meta+ArrowUp' : 'Control+Home')
    for (let i = 0; i < 4; i++) await key('ArrowDown')
    await key(MAC ? 'Meta+ArrowRight' : 'End')
    await key(MAC ? 'Shift+Meta+ArrowLeft' : 'Shift+Home') // selects "pass"
    // Enter is a line break even while word suggestions are showing (Tab accepts them).
    const enter = () => key('Enter')
    await typ('total = 0')
    await enter(); await typ('for v in values:')
    await enter(); await typ('total += v')
    await enter(); await key('Backspace'); await typ('return total / len(values')
    await key('Escape')
    // Copy the print line (empty selection copies the line) and paste it below, then edit it.
    await key(MAC ? 'Meta+ArrowDown' : 'Control+End'); await key('ArrowUp')
    await key(`${MOD}+c`)
    await key(MAC ? 'Meta+ArrowDown' : 'Control+End')
    await key(`${MOD}+v`)
    // The editor applies a paste asynchronously and drops it if the cursor moves first (a key pressed
    // within a few milliseconds); a person does not type that fast, so wait for it to land.
    await student.waitForFunction(() => window.drafttraceIde.events.some(e => e.type === 'edit' && e.paste))
    await key('ArrowUp'); await key(MAC ? 'Meta+ArrowRight' : 'End')
    for (let i = 0; i < 11; i++) await key('Backspace')
    await typ('[10, 20]))')
    await key('Escape')
    // An external paste and an undo/redo.
    await key(MAC ? 'Meta+ArrowRight' : 'End')
    await key('Enter')
    if (OS_CLIPBOARD) execFileSync('pbcopy', { input: '# found online' })
    else {
      const other = await context.newPage()
      await other.goto(server.url.replace('127.0.0.1', 'localhost') + 'no-such-page').catch(() => {})
      await other.setContent('<textarea id="t"></textarea>')
      await other.locator('#t').fill('    # found online')
      await other.locator('#t').selectText()
      await other.keyboard.press(`${MOD}+c`)
      await other.close()
      await student.bringToFront()
    }
    await key(`${MOD}+v`)
    await student.waitForFunction(() => window.drafttraceIde.events.filter(e => e.type === 'edit' && e.paste).length >= 2)
    await key(`${MOD}+z`); await key(MAC ? 'Meta+Shift+z' : 'Control+y')
    // A new file through the explorer, then a rename.
    await student.locator('.explorer-folders-view').hover()
    await student.locator('.action-label[aria-label^="New File"]:visible').first().click()
    await student.locator('.explorer-folders-view .monaco-inputbox input').fill('stats.py')
    await student.locator('.explorer-folders-view .monaco-inputbox input').press('Enter')
    await student.waitForFunction(() => document.querySelector('.tab.active')?.getAttribute('aria-label')?.startsWith('stats.py'))
    await ed().click()
    await typ('def spread(values):'); await enter(); await typ('return max(values) - min(values)'); await enter()
    await student.waitForTimeout(1500) // autosave
    await student.locator('.explorer-folders-view').getByText('stats.py', { exact: true }).click()
    await key(MAC ? 'Enter' : 'F2')
    await student.locator('.explorer-folders-view .monaco-inputbox input').fill('spread.py')
    await student.locator('.explorer-folders-view .monaco-inputbox input').press('Enter')
    await student.locator('.explorer-folders-view').getByText('spread.py', { exact: true }).waitFor()
    // Run.
    await student.locator('.editor-actions .action-label[aria-label^="Run"]').first().click()
    await student.waitForFunction(() => window.drafttraceIde.run.requests.length > 0)
    await student.evaluate(() => window.drafttraceIde.saveAll())
    await student.waitForTimeout(1500)
    const { issues, files } = await student.evaluate(() => window.drafttraceIde.replay())
    checkEqual(issues, [], 'a plain student session replays with no issue at all')
    const onDisk = await student.evaluate(() => window.drafttraceIde.readFiles())
    checkEqual(files, onDisk, 'replayed files equal the saved files')
    check(onDisk['main.py']?.includes('\n    return total / len(values)\n') && onDisk['main.py'].includes('    print(average([1, 2, 3]))\n    print(average([10, 20]))\n') && onDisk['spread.py']?.includes('    return max(values) - min(values)'), 'the student\'s work is in the saved files, as typed', onDisk)
    const evs = await student.evaluate(() => window.drafttraceIde.events)
    const copies = verifyCopySources(evs)
    check(copies.checked >= 1 && copies.withOffset >= 1, `the student's copy carries its offset (${copies.checked} copies)`, copies)
    checkEqual(copies.problems, [], 'and its positions rebuild the copied text')
    const kinds = evs.filter(e => e.type === 'edit').reduce((a, e) => ({ ...a, [e.paste ? `paste:${e.paste.origin}` : e.reason.kind ?? e.reason.source]: (a[e.paste ? `paste:${e.paste.origin}` : e.reason.kind ?? e.reason.source] ?? 0) + 1 }), {})
    console.log(`  student session: ${evs.length} events; edits by label ${JSON.stringify(kinds)}`)
    check(kinds['paste:internal'] >= 1 && kinds['paste:external'] >= 1, 'the session contains an internal and an external paste')
    checkEqual(errs, [], 'no page errors in the student session')
    await writeSession(student, 'session-2.json')
    await student.close()
  })

  // -------------------------------------------------------------------------
  await section('16. The production build (what students get)', async () => {
    const prodServer = await startServer({ dist: DIST })
    try {
      const prod = await context.newPage()
      const errs = []
      prod.on('pageerror', e => errs.push(e.message))
      // Even with files handed to it, the production page without ?attempt= starts no workbench:
      // nothing there would be recorded. (The palette and the workbench itself are checked above
      // in the test build, which is this production build plus the bridge.)
      await prod.addInitScript(seed => { window.drafttraceIdeConfig = { files: seed, open: 'main.py', theme: 'dark' } }, STUDENT_SEED)
      await prod.goto(prodServer.url, { waitUntil: 'commit' })
      await prod.waitForFunction(() => document.documentElement.dataset.ideGate === 'no-attempt', null, { timeout: 60_000 })
      await prod.waitForTimeout(800)
      checkEqual(await prod.evaluate(() => typeof window.drafttraceIde), 'undefined', 'production build exposes no window.drafttraceIde')
      check(await prod.getByRole('heading', { name: 'Open this from your assignment' }).isVisible(), 'production /ide/ without ?attempt= says to open the workspace from the assignment')
      checkEqual(await prod.locator('.monaco-workbench').count(), 0, 'and starts no workbench')
      checkEqual(await prod.locator('.ide-loading').count(), 0, 'and no "Opening your files…" placeholder is left')
      checkEqual(await prod.evaluate(() => document.documentElement.dataset.ideReady ?? null), null, 'and never says it is ready')
      await mkdir(OUT, { recursive: true })
      await prod.screenshot({ path: join(OUT, 'production-no-attempt.png') })
      checkEqual(errs, [], 'production build: no page errors')
      await prod.close()
    } finally {
      await prodServer.close()
    }
    // The bridge and debug hooks are absent from every production asset, and present in the test build.
    const bridgeStrings = /drafttraceIde\b|installTestBridge|debugHooks|setUserKeybindings|writeOutsideWorkspace|selectionOffsets/
    const scan = async dir => {
      const hits = []
      const walk = async d => { for (const entry of await readdir(d, { withFileTypes: true })) { const p = join(d, entry.name); if (entry.isDirectory()) await walk(p); else if (/\.(js|html|mjs)$/.test(entry.name) && bridgeStrings.test(await readFile(p, 'utf8'))) hits.push(p.slice(d.length)) } }
      await walk(dir)
      return hits
    }
    checkEqual(await scan(DIST), [], 'no production asset contains the test bridge or debug hooks')
    // Nor the stand-alone workbench (main.ts) and its sample files: entry.ts leaves them out at build time.
    const sampleStrings = /from helper import greet|Run requested for/
    const scanFor = async (dir, re) => {
      const hits = []
      const walk = async d => { for (const entry of await readdir(d, { withFileTypes: true })) { const p = join(d, entry.name); if (entry.isDirectory()) await walk(p); else if (/\.(js|html|mjs)$/.test(entry.name) && re.test(await readFile(p, 'utf8'))) hits.push(p.slice(d.length)) } }
      await walk(dir)
      return hits
    }
    checkEqual(await scanFor(DIST, sampleStrings), [], 'no production asset contains the stand-alone workbench or its sample')
    check((await scanFor(DIST_TEST, sampleStrings)).length > 0, 'the test build does (the check can fail)')
    check((await scan(DIST_TEST)).length > 0, 'the scan does find them in the test build (the check can fail)')
  })
} finally {
  if (savedOsClipboard !== null) execFileSync('pbcopy', { input: savedOsClipboard })
  await browser.close()
  await server.close()
}

// ---------------------------------------------------------------------------
// report

const kib = n => `${(n / 1024).toFixed(0)} KiB`
const mib = n => `${(n / 1024 / 1024).toFixed(2)} MiB`
await mkdir(OUT, { recursive: true })
const esc = s => String(s).replace(/\|/g, '\\|').replace(/\n/g, ' ')
const table = [
  `Generated by test/ide.browser.mjs on ${new Date().toISOString()} (Chrome ${browser.version()}, ${OS_CLIPBOARD ? 'headed, OS clipboard' : 'headless, browser clipboard'}).`,
  '',
  '| Action | Edits | Reason label(s) | Changes (offset+removedLength→inserted) | Input evidence | Paste origin | Other events |',
  '|---|---|---|---|---|---|---|',
  ...observations.map(o => `| ${esc(o.label)} | ${o.edits} | ${esc(o.reasons)} | ${esc(o.changes)} | ${esc(o.input)} | ${esc(o.paste)} | ${esc(o.other)} |`),
].join('\n')
await writeFile(join(OUT, 'observations.md'), table + '\n')
const metrics = { firstVisit: globalThis.firstVisit, secondVisit: globalThis.secondVisit, bundle: globalThis.bundle, replay: globalThis.replayStats }
await writeFile(join(OUT, 'metrics.json'), JSON.stringify(metrics, null, 2) + '\n')
if (metrics.bundle) {
  console.log(`\nBundle: ${metrics.bundle.files} files, ${mib(metrics.bundle.total.raw)} raw, ${mib(metrics.bundle.total.gzip)} gzip, ${mib(metrics.bundle.total.br)} brotli`)
  for (const f of metrics.bundle.largest) console.log(`  ${f.file}: ${kib(f.raw)} raw, ${kib(f.gzip)} gzip, ${kib(f.br)} br`)
}
if (metrics.firstVisit) console.log(`First visit: ready at ${metrics.firstVisit.readyMs} ms, ${metrics.firstVisit.requests} requests, ${kib(metrics.firstVisit.bytes)} transferred`)
if (metrics.secondVisit) console.log(`Second visit: ready at ${metrics.secondVisit.readyMs} ms, ${metrics.secondVisit.requests} requests (${metrics.secondVisit.cached} from cache, ${metrics.secondVisit.revalidated} revalidated), ${kib(metrics.secondVisit.bytes)} transferred`)
const failed = results.filter(r => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} checks passed. Observations: test/output/observations.md`)
if (failed.length) {
  console.log('FAILED:')
  for (const f of failed) console.log(`  [${f.section}] ${f.name}`)
  process.exitCode = 1
}
