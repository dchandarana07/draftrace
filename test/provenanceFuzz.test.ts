/**
 * Randomised editing sessions through a real editor.
 *   - honest: everything is typed, then cut/pasted, deleted, undone, redone.
 *     No surviving character may be labelled paste or drop. A small
 *     residue may come back from a deep undo chain as 'history' (the residual
 *     bucket): a removal remembered inside a block that is later dragged or
 *     cut across paragraphs does not travel with the block, and matching it
 *     by text alone would give up the position guard. Measured at
 *     FUZZ_SEEDS=3000 (2026-11-18, both recording modes alike): 34 of 3,000
 *     sessions, 211 of 350,899 characters, at most 15 in one session;
 *     bounded below.
 *   - mixed: outside text (UPPERCASE) and assistant text (digits) are pasted in
 *     and everything is copied, moved, undone. No uppercase or digit character
 *     may ever be labelled typed, typed characters never exceed keyed ones,
 *     and no character's identity appears in the document twice.
 *   - overlap: the mixed session with outside and assistant text made of the
 *     writer's own words and often pasted over a selection, checked position
 *     by position against a twin run with the mixed alphabets. Disjoint
 *     alphabets cannot show text that coincidentally matches what it
 *     replaces; this mode does (before the coherence rule for outside text
 *     over a selection: 759 characters in 87 of 150 sessions kept typed).
 * Sessions have several paragraphs; cuts, copies and drags cross them.
 * Both run twice: with undo / redo direction recorded on the steps, and as a
 * legacy recording without it (every session before historyDir).
 */
import { describe, expect, it } from 'vitest'
import { EditSim, schema } from './helpers/editSim'
import type { Slice } from '@tiptap/pm/model'
import { alignReplace, computeProvenance, ProvenancePainter, type CharMeta } from '../src/lib/provenance'

function lcg(seed: number) { let x = seed >>> 0; return () => { x = (x * 1664525 + 1013904223) >>> 0; return x / 4294967296 } }
const WORDS = 'river water stone bridge morning window garden letter under after every little people before answer always never through because around'.split(' ')

/**
 * honest / mixed: see the header. overlap: the mixed session, except that
 * outside and assistant text is made of the SAME lowercase words the writer
 * types, and is often pasted over a selection — so it shares runs with the
 * text it replaces, which the disjoint alphabets of `mixed` can never show.
 * twin: the identical session (same seed, same choices, same lengths) with
 * the mixed mode's alphabets, run only to know which character came from
 * where. `plan` carries overlap's per-paste choices to its twin.
 */
type Mode = 'honest' | 'mixed' | 'overlap' | 'twin'
const DUMMY: CharMeta = { origin: 'typed', ts: 1 }

function run(seed: number, mode: Mode, legacyHistory: boolean, ops = 40, plan: number[] = []) {
  const mixed = mode !== 'honest'
  const paired = mode === 'overlap' || mode === 'twin'
  const r = lcg(seed)
  const pick = (n: number) => Math.floor(r() * n)
  const s = new EditSim(undefined, { legacyHistory })
  const words = (n: number, f: (w: string) => string = (w) => w) => Array.from({ length: n }, () => f(WORDS[pick(WORDS.length)])).join(' ') + ' '
  const size = () => s.state.doc.content.size - 1
  const range = (min: number) => { const a = 1 + pick(Math.max(1, size() - min)); return [a, Math.min(size(), a + min + pick(40))] as const }
  let clip: Slice | null = null
  const textLen = (sl: Slice) => sl.content.textBetween(0, sl.content.size, '').trim().length
  let keyed = 0
  const type = (t: string) => { s.sel(1 + pick(size())); s.type(t, 120); keyed += t.replace(/\n/g, '').length }
  type(words(12) + '\n' + words(12) + '\n' + words(10))
  // overlap only: every text the document has held, to see a paste coming
  // that the engine would rightly take as a move or a copy of it
  let seen = s.text()
  let planAt = 0
  // A paste over [a, b): 0 as planned; 1 at `a` without the selection, when
  // the alignment keeps at least half of the shorter text (an edit of the
  // selection by design, see coherentSurvivors); 2 skipped, when the text is
  // one the document has already held (a move or copy by design). Decided
  // on the overlap text, replayed by the twin.
  const decide = (a: number, b: number, text: string) => {
    if (mode === 'twin') return plan[planAt++]
    let d = 0
    if (seen.includes(text)) d = 2
    else if (b > a) {
      const removed = s.state.doc.textBetween(a, b, '')
      const al = alignReplace(removed, [...removed].map(() => DUMMY), text)
      const kept = al.survivors.filter(Boolean).length
      if (kept > 0 && kept >= 0.5 * Math.min(removed.length, text.length)) d = 1
    }
    plan.push(d)
    return d
  }
  const outsideWord = (w: string) => (mode === 'overlap' ? w : w.toUpperCase())
  const assistantWord = (w: string) => (mode === 'overlap' ? w : String(w.length).repeat(w.length))
  for (let i = 0; i < ops; i++) {
    if (mode === 'overlap') seen += '\u0000' + s.text()
    s.wait(600 + pick(4000)) // most actions are their own undo group
    const op = pick(mixed ? 13 : 10)
    if (op === 0) type(words(1 + pick(6)) + (pick(4) === 0 ? '\n' : ''))
    else if (op === 1 && size() > 60) { const [a, b] = range(20); const sl = s.cutSlice(a, b); clip = textLen(sl) >= 15 ? sl : null }
    else if (op === 2 && clip) { s.sel(1 + pick(size())); s.pasteSlice(clip); if (!mixed) clip = null }
    else if (op === 3 && clip && size() > 60) {
      const [a, b] = range(10)
      const d = paired ? decide(a, b, clip.content.textBetween(0, clip.content.size, '')) : 0
      if (d !== 2) { s.sel(a, d === 1 ? a : b); s.pasteSlice(clip) }
      if (!mixed) clip = null
    }
    else if (op === 4 && size() > 30) { s.sel(2 + pick(size() - 1)); s.backspace(1 + pick(Math.min(25, s.state.selection.from - 1))) }
    else if (op === 5 && size() > 60) { const [a, b] = range(3); s.cut(a, b) } // select + Delete (clipboard untouched)
    // In the honest runs the clipboard is dropped on undo/redo: pasting a cut
    // whose text undo has already put back is a duplicate, and is paste.
    else if (op === 6) { for (let k = 1 + pick(3); k > 0; k--) s.undo(); if (!mixed) clip = null }
    else if (op === 7) { for (let k = 1 + pick(3); k > 0; k--) s.redo(); if (!mixed) clip = null }
    else if (op === 8 && size() > 30) { const a = 1 + pick(size() - 3); s.sel(a, a + 1 + pick(2)); s.type('q', 120); keyed += 1 }
    else if (op === 9 && size() > 80) { const [a, b] = range(20); if (textLen(s.copySlice(a, b)) >= 15) s.dragMove(a, b, pick(2) ? 1 + pick(a) : b + pick(size() - b + 1)) }
    else if ((op === 10 || op === 11) && paired) {
      const text = words(4 + pick(8), op === 10 ? outsideWord : assistantWord)
      const [a, b] = size() > 60 && pick(3) > 0 ? range(10) : [1 + pick(size()), 0]
      const d = decide(a, Math.max(a, b), text)
      if (d !== 2) { s.sel(a, d === 1 ? a : Math.max(a, b)); s.paste(text, op === 10 ? 'paste' : 'ai') }
    }
    else if (op === 10) { s.sel(1 + pick(size())); s.paste(words(4 + pick(8), (w) => w.toUpperCase())) }
    else if (op === 11) { s.sel(1 + pick(size())); s.paste(words(4 + pick(8), (w) => String(w.length).repeat(w.length)), 'ai') }
    else if (op === 12 && size() > 60) { const [a, b] = range(20); clip = s.copySlice(a, b) } // copy
  }
  const prov = computeProvenance(schema, [], s.events)
  return { s, prov, keyed }
}

const SEEDS = Number(process.env.FUZZ_SEEDS ?? 150) // FUZZ_SEEDS=3000 for a deeper local run

describe.each([false, true])('randomised sessions (legacy history recording: %s)', (legacyHistory) => {
  it('mixed sessions: outside and assistant text never becomes typed', { timeout: 600_000 }, () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      const { s, prov, keyed } = run(seed, 'mixed', legacyHistory)
      expect(prov.stepsSkipped, `seed ${seed}`).toBe(0)
      expect(prov.finalDoc.textContent).toBe(s.text())
      expect(prov.totals.typed, `seed ${seed}`).toBeLessThanOrEqual(keyed)
      // one metadata object per character: the same one twice would be a duplicated character
      const metas = prov.liveMetas.filter(Boolean)
      expect(new Set(metas).size, `seed ${seed}`).toBe(metas.length)
      for (const span of prov.spans) {
        if (span.origin === 'typed') expect(/[A-Z0-9]/.test(span.text), `seed ${seed}: "${span.text}" labelled typed`).toBe(false)
        if (span.origin === 'ai') expect(/[A-Za-z]/.test(span.text), `seed ${seed}: "${span.text}" labelled ai`).toBe(false)
      }
      if (seed % 10 === 0) {
        const painter = new ProvenancePainter(schema, [], s.events)
        painter.seek(s.events.length - 1)
        painter.seek(Math.floor(s.events.length / 2)) // backward seek replays from the base
        painter.seek(s.events.length - 1)
        expect(painter.spans().map((x) => [x.from, x.to, x.origin])).toEqual(prov.spans.map((x) => [x.from, x.to, x.origin]))
      }
    }
  })
  it('overlapping alphabet: outside and assistant text in the typed words never becomes typed', { timeout: 600_000 }, () => {
    let checked = 0
    const leaks: string[] = []
    for (let seed = 1; seed <= SEEDS; seed++) {
      const plan: number[] = []
      const o = run(5000 + seed, 'overlap', legacyHistory, 40, plan)
      const t = run(5000 + seed, 'twin', legacyHistory, 40, plan)
      expect(o.prov.stepsSkipped, `seed ${seed}`).toBe(0)
      expect(o.prov.finalDoc.textContent).toBe(o.s.text())
      expect(o.prov.totals.typed, `seed ${seed}`).toBeLessThanOrEqual(o.keyed)
      // the twin is the same session: same positions, same characters except the alphabets
      expect(t.prov.liveMetas.length, `seed ${seed}`).toBe(o.prov.liveMetas.length)
      t.prov.finalDoc.descendants((n, pos) => {
        if (!n.isText) return
        for (let k = 0; k < n.text!.length; k++) {
          const c = n.text![k]
          if (!/[A-Z0-9]/.test(c)) continue
          checked++
          if (/[A-Z]/.test(c)) expect(o.s.state.doc.textBetween(pos + k, pos + k + 1), `seed ${seed}`).toBe(c.toLowerCase())
          if (o.prov.liveMetas[pos + k]?.origin === 'typed') leaks.push(`seed ${seed} pos ${pos + k} (${/[A-Z]/.test(c) ? 'outside' : 'assistant'})`)
        }
      })
    }
    expect(checked).toBeGreaterThan(SEEDS * 20)
    expect(leaks).toEqual([])
  })
  it('honest sessions: text that was only ever typed is still typed after moves and undo', { timeout: 600_000 }, () => {
    let chars = 0
    let residue = 0
    for (let seed = 1; seed <= SEEDS; seed++) {
      const { s, prov } = run(1000 + seed, 'honest', legacyHistory)
      expect(prov.stepsSkipped).toBe(0)
      expect(prov.finalDoc.textContent).toBe(s.text())
      const t = prov.totals
      expect([t.paste, t.drop, t.ai, t.unknown, t.prior], `seed ${1000 + seed}`).toEqual([0, 0, 0, 0, 0])
      chars += prov.finalDoc.textContent.length
      residue += t.history
    }
    expect(residue / chars).toBeLessThan(0.002)
  })
})
