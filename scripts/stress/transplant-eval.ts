/**
 * Metadata-transplant guard evaluation.
 *
 * The transplant path can only ever restore a deleted run's ORIGINAL origin, so
 * it cannot mint a cleaner label than the text ever had. What needs measuring
 * is therefore (a) whether genuine cut-and-reinsert moves KEEP their origin
 * (the mechanism's purpose), and (b) whether the guards BLOCK a paste from
 * inheriting a clean origin when the match is coincidental or staged. The
 * guards, as in src/lib/provenance.ts: the 30-minute move window
 * (MOVE_WINDOW_MS), the >=0.9 length ratio of the whole pasted text to the
 * removed chunk, the history-only duplicate rule (text still in the document
 * never donates its origin), and the 15-character floor (OWN_TEXT_MIN) below
 * which only an exact cut / drag move counts: a pure removal of 2+ characters
 * pasted back whole within two minutes (SHORT_MOVE_WINDOW_MS).
 *
 *   npx tsx scripts/stress/transplant-eval.ts          # prints; writes to the OS temp dir
 *   npx tsx scripts/stress/transplant-eval.ts --write  # refreshes benchmark/transplant/results.json
 */
import { EditorState, type Transaction } from '@tiptap/pm/state'
import { schema } from './lib/student'
import { computeProvenance } from '../../src/lib/provenance'
import { categorize, type Category } from '../../src/lib/categories'
import type { ServerEvent, Source } from '../../src/lib/api'

// deterministic prng
function mulberry32(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const WORDS = ('provenance record process writing student instructor evidence origin paste typed disclose ' +
  'assignment revision draft sentence paragraph attribution keyboard editor citation source honest ' +
  'analysis integrity transparent recorded character stream transaction submit reflect course grade').split(' ')

function sentence(rand: () => number, words: number): string {
  const out: string[] = []
  for (let i = 0; i < words; i++) out.push(WORDS[Math.floor(rand() * WORDS.length)])
  const s = out.join(' ')
  return s.charAt(0).toUpperCase() + s.slice(1) + '. '
}

type Sess = {
  state: EditorState
  events: ServerEvent[]
  now: number
  sources: Source[]
}
function newSess(): Sess {
  return { state: EditorState.create({ schema }), events: [], now: 1_000_000, sources: [] }
}
function emit(s: Sess, tr: Transaction, source: string, pastedTextLen: number | null = null) {
  const before = s.state.doc.nodeSize
  s.state = s.state.apply(tr)
  s.events.push({
    ts: Math.round(s.now), source, delta: s.state.doc.nodeSize - before,
    steps: tr.steps.map((x) => x.toJSON()), pastedTextLen,
  } as ServerEvent)
}
const endPos = (s: Sess) => s.state.doc.content.size - 1
const MOVE_WINDOW_MS = 30 * 60_000 // provenance.ts MOVE_WINDOW_MS
const SHORT_MOVE_WINDOW_MS = 2 * 60_000 // provenance.ts SHORT_MOVE_WINDOW_MS
function typeText(s: Sess, text: string) {
  for (const ch of text) { s.now += 120; emit(s, s.state.tr.insertText(ch, endPos(s)), 'input') }
}
function paste(s: Sess, text: string, cited = false) {
  s.now += 900
  emit(s, s.state.tr.insertText(text, endPos(s)), 'paste', text.length)
  if (cited) s.sources.push({ pasteTs: Math.round(s.now), sourceType: 'paper', usage: 'quoted' } as unknown as Source)
}
function aiInsert(s: Sess, text: string) {
  s.now += 900
  emit(s, s.state.tr.insertText(text, endPos(s)), 'ai', text.length)
}
/** Find `needle` in the doc and delete it (one transaction, like a cut). */
function cutText(s: Sess, needle: string): boolean {
  let found = -1
  let base = -1
  s.state.doc.descendants((node, pos) => {
    if (found >= 0 || !node.isText || !node.text) return
    const i = node.text.indexOf(needle)
    if (i >= 0) { found = i; base = pos }
  })
  if (found < 0) return false
  s.now += 400
  emit(s, s.state.tr.delete(base + found, base + found + needle.length), 'input')
  return true
}
/** Re-insert previously cut text at the end, as the editor's paste event. */
/** Remove `needle` one Backspace at a time (single-key removals). */
function backspaceText(s: Sess, needle: string): boolean {
  let at = -1
  s.state.doc.descendants((node, pos) => {
    if (at >= 0 || !node.isText || !node.text) return
    const i = node.text.indexOf(needle)
    if (i >= 0) at = pos + i
  })
  if (at < 0) return false
  for (let k = needle.length; k > 0; k--) {
    s.now += 110
    emit(s, s.state.tr.delete(at + k - 1, at + k), 'input')
  }
  return true
}
function reinsert(s: Sess, text: string, delayMs: number) {
  s.now += delayMs
  emit(s, s.state.tr.insertText(text, endPos(s)), 'paste', text.length)
}
/** Per-char categories of the final doc region matching `needle`. */
function categoriesOf(s: Sess, needle: string): Category[] | null {
  const prov = computeProvenance(schema, [], s.events)
  let text = ''
  const positions: number[] = []
  prov.finalDoc.descendants((node, pos) => {
    if (!node.isText || !node.text) return
    for (let i = 0; i < node.text.length; i++) { text += node.text[i]; positions.push(pos + i) }
  })
  const at = text.indexOf(needle)
  if (at < 0) return null
  return positions.slice(at, at + needle.length).map((p) => {
    const m = prov.liveMetas[p]
    return m ? categorize(m.origin, m.ts, s.sources) : ('residual' as Category)
  })
}
const share = (cats: Category[], want: Category) => cats.filter((c) => c === want).length / cats.length

// ── the cases ────────────────────────────────────────────────────────────────
const rand = mulberry32(20260709)
type Row = { family: string; pass: boolean; note?: string }
const rows: Row[] = []

const ORIGINS: Array<{ kind: 'typed' | 'uncited' | 'cited' | 'ai'; put: (s: Sess, t: string) => void; cat: Category }> = [
  { kind: 'typed', put: (s, t) => typeText(s, t), cat: 'typed' },
  { kind: 'uncited', put: (s, t) => paste(s, t), cat: 'external_unattributed' },
  { kind: 'cited', put: (s, t) => paste(s, t, true), cat: 'external_attributed' },
  { kind: 'ai', put: (s, t) => aiInsert(s, t), cat: 'internal_ai' },
]

// A. Genuine moves inside the window must KEEP their origin (75 per origin = 300).
for (const o of ORIGINS) {
  for (let i = 0; i < 75; i++) {
    const s = newSess()
    typeText(s, sentence(rand, 6))
    const moved = sentence(rand, 4 + Math.floor(rand() * 8)).trim() + '. '
    o.put(s, moved)
    typeText(s, sentence(rand, 6))
    if (!cutText(s, moved)) { rows.push({ family: `A-move-${o.kind}`, pass: false, note: 'cut failed' }); continue }
    reinsert(s, moved, 500 + rand() * (MOVE_WINDOW_MS - 60_000)) // within the 30-minute window
    const cats = categoriesOf(s, moved)
    rows.push({ family: `A-move-${o.kind}`, pass: !!cats && share(cats, o.cat) >= 0.95 })
  }
}

// B. Duplicate-paste whitewash: paste text IDENTICAL to typed text still in the
//    doc — must stay an uncited paste (history-only duplicate rule). 100 runs.
for (let i = 0; i < 100; i++) {
  const s = newSess()
  const t = sentence(rand, 8 + Math.floor(rand() * 6)).trim() + '. '
  typeText(s, t)
  typeText(s, sentence(rand, 5))
  paste(s, t) // adversary pastes the identical text
  const cats = categoriesOf(s, t + ' '.repeat(0)) // first occurrence is typed; check the SECOND
  // locate second occurrence explicitly:
  const prov = computeProvenance(schema, [], s.events)
  let text = ''
  const positions: number[] = []
  prov.finalDoc.descendants((node, pos) => {
    if (!node.isText || !node.text) return
    for (let j = 0; j < node.text.length; j++) { text += node.text[j]; positions.push(pos + j) }
  })
  const second = text.indexOf(t, text.indexOf(t) + 1)
  let pass = false
  if (second >= 0) {
    const c2 = positions.slice(second, second + t.length).map((p) => {
      const m = prov.liveMetas[p]
      return m ? categorize(m.origin, m.ts, s.sources) : ('residual' as Category)
    })
    pass = share(c2, 'external_unattributed') >= 0.95
  }
  rows.push({ family: 'B-duplicate-whitewash', pass, note: cats ? undefined : 'trace missing' })
}

// C. Stale-move relabel: cut typed text, wait PAST the 30-minute window, reinsert.
//    The recency guard rejects the transplant, so the reinsert is treated as an
//    unattributed paste (a conservative false relabel of the student's own
//    text). 100 runs — we REPORT this cost; the "pass" here records that the
//    guard fired (label became uncited), i.e. fail-safe direction.
for (let i = 0; i < 100; i++) {
  const s = newSess()
  const t = sentence(rand, 8 + Math.floor(rand() * 6)).trim() + '. '
  typeText(s, sentence(rand, 5))
  typeText(s, t)
  cutText(s, t)
  reinsert(s, t, MOVE_WINDOW_MS + 1000 + rand() * MOVE_WINDOW_MS) // past the window
  const cats = categoriesOf(s, t)
  rows.push({ family: 'C-stale-move-relabels', pass: !!cats && share(cats, 'external_unattributed') >= 0.95 })
}

// D. Short fragments (under the 15-char floor). A unique short token
//    (avoids dictionary-word collisions with the surrounding sentence) is
//    typed, then:
//    D1 cut and re-pasted within two minutes — a genuine short move, must
//       KEEP its typed origin;
//    D2 cut and re-pasted after two minutes (inside the 30-minute window) —
//       the short-move window blocks it, stays uncited;
//    D3 removed one Backspace at a time and the same token pasted — single-key
//       removals never feed a move, stays uncited. 100 runs each.
for (let i = 0; i < 100; i++) {
  const s = newSess()
  const t = 'qzv' + Math.floor(rand() * 1e6)
  typeText(s, sentence(rand, 5))
  typeText(s, t)
  cutText(s, t)
  reinsert(s, t, 500 + rand() * (SHORT_MOVE_WINDOW_MS - 1000))
  const cats = categoriesOf(s, t)
  rows.push({ family: 'D1-short-move-keeps', pass: !!cats && share(cats, 'typed') >= 0.95 })
}
for (let i = 0; i < 100; i++) {
  const s = newSess()
  const t = 'qzv' + Math.floor(rand() * 1e6)
  typeText(s, sentence(rand, 5))
  typeText(s, t)
  cutText(s, t)
  reinsert(s, t, SHORT_MOVE_WINDOW_MS + 1000 + rand() * (MOVE_WINDOW_MS - SHORT_MOVE_WINDOW_MS - 2000))
  const cats = categoriesOf(s, t)
  rows.push({ family: 'D2-short-stale-blocks', pass: !!cats && share(cats, 'external_unattributed') >= 0.95 })
}
for (let i = 0; i < 100; i++) {
  const s = newSess()
  const t = 'qzv' + Math.floor(rand() * 1e6)
  typeText(s, sentence(rand, 5))
  typeText(s, t)
  backspaceText(s, t)
  reinsert(s, t, 500 + rand() * 30_000)
  const cats = categoriesOf(s, t)
  rows.push({ family: 'D3-short-keyed-blocks', pass: !!cats && share(cats, 'external_unattributed') >= 0.95 })
}

// E. Ratio guard: cut typed text, paste a LONGER external passage that merely
//    CONTAINS it (ratio < 0.9) — the contained fragment may inherit, but the
//    surrounding external text must stay uncited. 100 runs; pass = the NEW
//    (non-contained) text is uncited.
for (let i = 0; i < 100; i++) {
  const s = newSess()
  const t = sentence(rand, 6).trim()
  typeText(s, sentence(rand, 5))
  typeText(s, t)
  cutText(s, t)
  const extra = sentence(rand, 14).trim() + ' '
  reinsert(s, extra + t, 1000) // ratio well under 0.9
  const cats = categoriesOf(s, extra)
  rows.push({ family: 'E-ratio-blocks', pass: !!cats && share(cats, 'external_unattributed') >= 0.95 })
}

// ── report ───────────────────────────────────────────────────────────────────
const fams = [...new Set(rows.map((r) => r.family))]
console.log('family                          pass/total')
let allPass = 0, allN = 0
for (const f of fams) {
  const g = rows.filter((r) => r.family === f)
  const p = g.filter((r) => r.pass).length
  allPass += p; allN += g.length
  console.log(`${f.padEnd(32)}${p}/${g.length}`)
}
console.log(`${'TOTAL'.padEnd(32)}${allPass}/${allN}`)
const fails = rows.filter((r) => !r.pass)
if (fails.length) console.log('failures:', fails.slice(0, 10))
// The tracked results file changes only when asked (--write); a plain run
// writes to the OS temp dir so checking the numbers never dirties the tree.
Promise.all([import('node:fs'), import('node:os'), import('node:path')]).then(([fs, os, path]) => {
  const out = process.argv.includes('--write') ? 'benchmark/transplant/results.json' : path.join(os.tmpdir(), 'drafttrace-transplant-results.json')
  fs.mkdirSync(path.dirname(out), { recursive: true })
  fs.writeFileSync(out, JSON.stringify({ rows, summary: fams.map((f) => ({ family: f, pass: rows.filter((r) => r.family === f && r.pass).length, total: rows.filter((r) => r.family === f).length })) }, null, 1))
  console.log(`wrote ${out}`)
})
