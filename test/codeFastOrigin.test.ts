/**
 * The record page and the server label characters with one tracker,
 * OriginTracker (src/lib/code/origin.ts); FastOriginTracker and summarizeFast
 * (src/code/fastOrigin.ts, fastSummary.ts) are re-exports of it and of
 * summarize, kept for existing imports. These tests hold it to the first,
 * simple implementation (test/helpers/referenceOrigin.ts, imported here as
 * OriginTracker): every character, every fixture, intermediate moments through
 * the page's seeker, random edit sequences, and the summary numbers.
 */
import { describe, expect, it } from 'vitest'
import { ReferenceOriginTracker as OriginTracker } from './helpers/referenceOrigin'
import type { CauseKind, CodeEvent, FileMap } from '../src/lib/code/protocol'
import { summarize } from '../src/lib/code/summary'
import { diffAsChange } from '../src/lib/code/replay'
import { buildIndex, Seeker } from '../src/code/attemptIndex'
import { FastOriginTracker, expand } from '../src/code/fastOrigin'
import { summarizeFast } from '../src/code/fastSummary'
import { emptyAttempt, longAttempt, multiAttempt, pastesAttempt, typedAttempt, unknownAttempt } from '../src/code/fixtures/attempts'
import { rng } from '../src/code/fixtures/simulate'

/**
 * One intended change since the reference, applied to it here only: a file created with content
 * takes the labels of the same text removed earlier only where an edit's text would
 * (src/lib/code/origin.ts createMoves): 4 or more characters, and a cause that moves text inside
 * the workspace (tool, internal paste, drop, cut, delete; not undo or redo) or the adapter's
 * restore or save-back of a file. Before, any create recalled them. Every other event runs
 * through the reference unchanged.
 */
function createMayRecall(e: Extract<CodeEvent, { type: 'file.create' }>): boolean {
  const k = e.cause.kind
  const moves = k === 'tool' || k === 'paste.internal' || k === 'drop' || k === 'cut' || k === 'delete' || (k === 'system' && (e.cause.detail === 'restore' || e.cause.detail === 'save'))
  return e.content.length >= 4 && moves
}
const referenceApply = OriginTracker.prototype.apply
OriginTracker.prototype.apply = function (this: OriginTracker, e: CodeEvent) {
  if (e.type !== 'file.create' || createMayRecall(e)) return referenceApply.call(this, e)
  const graveyard = (this as unknown as { graveyard: { recall: (t: string) => unknown } }).graveyard
  graveyard.recall = () => undefined
  try {
    return referenceApply.call(this, e)
  } finally {
    delete (graveyard as { recall?: unknown }).recall
  }
}

function labels(t: { files: FileMap; runsOf(p: string): readonly { n: number; kind: string; seq: number }[] }): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (const p of Object.keys(t.files).sort()) out[p] = expand(t.runsOf(p) as never)
  return out
}

function slowAt(starter: FileMap, events: readonly CodeEvent[], k: number): OriginTracker {
  const t = new OriginTracker(starter)
  for (let i = 0; i < k; i++) t.apply(events[i])
  return t
}

const fixtures = {
  typed: typedAttempt(),
  pastes: pastesAttempt(),
  multi: multiAttempt(),
  unknown: unknownAttempt(),
  empty: emptyAttempt(),
  long: longAttempt(6),
}

describe('FastOriginTracker matches OriginTracker', () => {
  for (const [name, rec] of Object.entries(fixtures)) {
    it(`labels every final character the same: ${name}`, () => {
      const slow = slowAt(rec.starter, rec.events, rec.events.length)
      const fast = new FastOriginTracker(rec.starter)
      for (const e of rec.events) expect(fast.apply(e)).toBeNull()
      expect(fast.files).toEqual(slow.files)
      expect(labels(fast)).toEqual(labels(slow))
    })

    it(`summary equals summarize(): ${name}`, () => {
      expect(summarizeFast(rec.starter, rec.events)).toEqual(summarize(rec.starter, rec.events))
    })
  }

  it('seeking to any moment gives the same labels as replaying from the start', () => {
    const rec = fixtures.long
    const index = buildIndex(rec.starter, rec.events)
    const seeker = new Seeker(index)
    const r = rng(5)
    const n = rec.events.length
    // Forward, backward, just after checkpoints, and the ends.
    const positions = [0, 1, 199, 200, 201, 401, n - 1, n, 37, 950, 949, 1500, 600, 601, 1200, 3]
    for (let i = 0; i < 12; i++) positions.push(Math.floor(r() * (n + 1)))
    for (const p of positions) {
      const snap = seeker.at(p)
      const slow = slowAt(rec.starter, rec.events, p)
      expect(snap.files, `files at ${p}`).toEqual(slow.files)
      const fast = { files: snap.files, runsOf: (path: string) => snap.runs.get(path) ?? [] }
      expect(labels(fast), `labels at ${p}`).toEqual(labels(slow))
    }
  })

  it('a checkpoint is not disturbed by seeking past it (undo and internal paste right after one)', () => {
    let seq = 0
    const ev: CodeEvent[] = []
    const edit = (o: number, r: string, t: string, kind: CauseKind, pasteId?: string) =>
      ev.push({ seq: ++seq, ts: seq * 100, type: 'edit', file: 'a.py', changes: [{ o, r, t }], cause: { kind }, ...(pasteId ? { pasteId } : {}) })
    let text = ''
    // 199 typed characters, so the checkpoint at 200 falls right after the deletion below.
    for (let i = 0; i < 198; i++) {
      edit(text.length, '', 'x', 'type')
      text += 'x'
    }
    edit(text.length, '', 'value = compute()', 'paste.external')
    text += 'value = compute()'
    edit(198, 'value = compute()', '', 'delete') // event 200: checkpoint after it
    edit(198, '', 'value = compute()', 'undo')
    ev.push({ seq: ++seq, ts: seq * 100, type: 'copy', file: 'a.py', copyId: 'c1', chars: 17, o: 198 })
    ev.push({ seq: ++seq, ts: seq * 100, type: 'paste', file: 'a.py', pasteId: 'p1', origin: 'internal', copyId: 'c1', chars: 17 })
    edit(0, '', 'value = compute()', 'paste.internal', 'p1')
    const starter = { 'a.py': '' }
    const index = buildIndex(starter, ev)
    const seeker = new Seeker(index)
    for (const p of [ev.length, 200, 201, ev.length, 202, 199, ev.length]) {
      const snap = seeker.at(p)
      const slow = slowAt(starter, ev, p)
      expect(expand(snap.runs.get('a.py') ?? [])).toEqual(expand(slow.runsOf('a.py')))
    }
    // The undo and the internal paste both keep the paste's origin.
    const final = seeker.at(ev.length).runs.get('a.py') ?? []
    expect(final.filter((r) => r.kind === 'paste.external').reduce((s, r) => s + r.n, 0)).toBe(34)
  })

  it('agrees with OriginTracker on random edit sequences', () => {
    const kinds: CauseKind[] = ['type', 'type', 'type', 'auto', 'delete', 'cut', 'paste.external', 'paste.internal', 'completion', 'tool', 'undo', 'redo', 'unknown', 'system', 'drop']
    const words = ['x', 'foo', 'return x', 'def f():\n', '    ', 'print(1)\n', '\n', 'abcd', 'zz']
    for (let round = 0; round < 40; round++) {
      const r = rng(1000 + round)
      const pick = <T,>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]
      const starter: FileMap = { 'a.py': 'start\n', 'b.py': '' }
      const files: FileMap = { ...starter }
      const removed: string[] = []
      const events: CodeEvent[] = []
      let seq = 0
      let copyN = 0
      const ts = () => seq * 50
      for (let step = 0; step < 220; step++) {
        const paths = Object.keys(files)
        const roll = r()
        if (roll < 0.03 && paths.length < 4) {
          const p = `f${step}.py`
          const content = r() < 0.5 && removed.length ? pick(removed) : pick(words)
          events.push({ seq: ++seq, ts: ts(), type: 'file.create', file: p, content, cause: { kind: pick(['system', 'unknown', 'tool'] as CauseKind[]) } })
          files[p] = content
          continue
        }
        if (roll < 0.05 && paths.length > 1) {
          const p = pick(paths)
          events.push({ seq: ++seq, ts: ts(), type: 'file.delete', file: p, content: files[p] })
          removed.push(files[p])
          delete files[p]
          continue
        }
        if (roll < 0.07) {
          const p = pick(paths)
          const to = `r${step}.py`
          events.push({ seq: ++seq, ts: ts(), type: 'file.rename', file: p, to })
          files[to] = files[p]
          delete files[p]
          continue
        }
        const p = pick(Object.keys(files))
        const text = files[p]
        if (roll < 0.12 && text.length > 2) {
          const o = Math.floor(r() * (text.length - 1))
          const len = 1 + Math.floor(r() * Math.min(12, text.length - o))
          const copyId = `c${++copyN}`
          events.push({ seq: ++seq, ts: ts(), type: 'copy', file: p, copyId, chars: len, o })
          const pasteId = `p${copyN}`
          events.push({ seq: ++seq, ts: ts(), type: 'paste', file: p, pasteId, origin: 'internal', copyId, chars: len })
          const at = Math.floor(r() * (text.length + 1))
          const t = text.slice(o, o + len)
          events.push({ seq: ++seq, ts: ts(), type: 'edit', file: p, changes: [{ o: at, r: '', t }], cause: { kind: 'paste.internal' }, pasteId })
          files[p] = text.slice(0, at) + t + text.slice(at)
          continue
        }
        const kind = pick(kinds)
        const o = Math.floor(r() * (text.length + 1))
        const rlen = kind === 'delete' || kind === 'cut' || r() < 0.2 ? Math.floor(r() * Math.min(10, text.length - o + 1)) : 0
        const rText = text.slice(o, o + rlen)
        let t = kind === 'delete' || kind === 'cut' ? '' : r() < 0.5 && removed.length ? pick(removed) : pick(words)
        if (rlen === 0 && t === '') t = 'q'
        if (rText) removed.push(rText)
        const changes = [{ o, r: rText, t }]
        // Sometimes a second change earlier in the file (multi-cursor, move line).
        if (r() < 0.15 && o > 3) changes.push({ o: 0, r: '', t: rText || 'w' })
        events.push({ seq: ++seq, ts: ts(), type: 'edit', file: p, changes, cause: { kind } })
        let next = text
        for (const c of [...changes].sort((a, b) => b.o - a.o)) next = next.slice(0, c.o) + c.t + next.slice(c.o + c.r.length)
        files[p] = next
      }
      const slow = new OriginTracker(starter)
      const fast = new FastOriginTracker(starter)
      for (const e of events) {
        expect(fast.apply(e), `round ${round} seq ${e.seq}`).toBe(slow.apply(e))
        // Every step, not only the end: intermediate states are what seeking shows.
        if (e.seq % 7 === 0) expect(labels(fast), `round ${round} after ${e.seq}`).toEqual(labels(slow))
      }
      expect(labels(fast), `round ${round}`).toEqual(labels(slow))
      expect(summarizeFast(starter, events)).toEqual(summarize(starter, events))
    }
  })

  it('agrees with OriginTracker when undo and redo really reverse grouped edits, and they restore the labels exactly', () => {
    // The editor undoes a burst of edits as one step and reports it as one compressed change.
    const kinds: CauseKind[] = ['type', 'type', 'delete', 'paste.external', 'paste.internal', 'tool', 'auto', 'completion', 'cut']
    const words = ['x', 'data', 'data\n', 'def f():\n', '    ', 'q', 'abcd']
    for (let round = 0; round < 60; round++) {
      const r = rng(5000 + round)
      const pick = <T,>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]
      const starter: FileMap = { 'a.py': 'start\n', 'b.py': 'datadata' }
      const files: FileMap = { ...starter }
      // The editor's own undo stack per file: groups of texts before each group, and the redo stack.
      const undoStack: Record<string, string[]> = { 'a.py': [], 'b.py': [] }
      const redoStack: Record<string, string[]> = { 'a.py': [], 'b.py': [] }
      const events: CodeEvent[] = []
      let seq = 0
      let grouping = false
      const slow = new OriginTracker(starter)
      const fast = new FastOriginTracker(starter)
      const push = (e: CodeEvent) => {
        events.push(e)
        expect(fast.apply(e), `round ${round} seq ${e.seq}`).toBe(slow.apply(e))
        expect(labels(fast), `round ${round} after ${e.seq}`).toEqual(labels(slow))
      }
      const snapshots: Record<string, Array<Record<string, string[]>>> = { 'a.py': [], 'b.py': [] }
      for (let step = 0; step < 160; step++) {
        const p = pick(['a.py', 'b.py'])
        const text = files[p]
        const roll = r()
        if (roll < 0.15 && undoStack[p].length) {
          const back = undoStack[p].pop() as string
          const want = snapshots[p].pop() as Record<string, string[]>
          redoStack[p].push(text)
          grouping = false
          const changes = diffAsChange(text, back)
          if (!changes.length) continue
          push({ seq: ++seq, ts: seq, type: 'edit', file: p, changes, cause: { kind: 'undo' } })
          files[p] = back
          expect(labels(fast)[p], `round ${round}: undo restores the labels from before the group`).toEqual(want[p])
          continue
        }
        if (roll < 0.22 && redoStack[p].length) {
          const fwd = redoStack[p].pop() as string
          undoStack[p].push(text)
          snapshots[p].push(labels(fast))
          grouping = false
          const changes = diffAsChange(text, fwd)
          if (!changes.length) continue
          push({ seq: ++seq, ts: seq, type: 'edit', file: p, changes, cause: { kind: 'redo' } })
          files[p] = fwd
          continue
        }
        const kind = pick(kinds)
        const o = Math.floor(r() * (text.length + 1))
        const rlen = kind === 'delete' || kind === 'cut' || r() < 0.2 ? Math.floor(r() * Math.min(6, text.length - o + 1)) : 0
        const t = kind === 'delete' || kind === 'cut' ? '' : pick(words)
        if (rlen === 0 && t === '') continue
        // A new undo group unless this continues a burst of typing in the same file.
        if (!(grouping && kind === 'type' && r() < 0.7)) {
          undoStack[p].push(text)
          snapshots[p].push(labels(fast))
        }
        grouping = kind === 'type'
        redoStack[p] = []
        push({ seq: ++seq, ts: seq, type: 'edit', file: p, changes: [{ o, r: text.slice(o, o + rlen), t }], cause: { kind } })
        files[p] = text.slice(0, o) + t + text.slice(o + rlen)
      }
      expect(summarizeFast(starter, events)).toEqual(summarize(starter, events))
    }
  })

  it('evicts remembered text in the same order once more than 400 removals pile up', () => {
    let seq = 0
    const ev: CodeEvent[] = []
    const starter = { 'a.py': '' }
    let text = ''
    const edit = (o: number, r: string, t: string, kind: CauseKind) => {
      ev.push({ seq: ++seq, ts: seq, type: 'edit', file: 'a.py', changes: [{ o, r, t }], cause: { kind } })
      text = text.slice(0, o) + t + text.slice(o + r.length)
    }
    // 460 distinct pasted words, each deleted again.
    for (let k = 0; k < 460; k++) {
      const w = `word${k}_`
      edit(text.length, '', w, k % 3 ? 'paste.external' : 'type')
      edit(text.length - w.length, w, '', 'delete')
    }
    // Bring back the oldest (evicted) and some recent ones by undo and by move.
    for (const k of [0, 1, 30, 59, 60, 61, 400, 459]) edit(text.length, '', `word${k}_`, k % 2 ? 'undo' : 'tool')
    const slow = new OriginTracker(starter)
    const fast = new FastOriginTracker(starter)
    for (const e of ev) {
      slow.apply(e)
      fast.apply(e)
    }
    expect(labels(fast)).toEqual(labels(slow))
    // The evicted ones are unknown (undo) or tool; the recent ones keep their first label.
    expect(new Set(labels(fast)['a.py'])).toContain('paste.external:' + (2 * 400 + 1))
  })

  it('stays fast on a long attempt', () => {
    const rec = longAttempt(30)
    const t0 = performance.now()
    const index = buildIndex(rec.starter, rec.events)
    const built = performance.now() - t0
    expect(rec.events.length).toBeGreaterThan(7000)
    expect(built).toBeLessThan(1500)
    const seeker = new Seeker(index)
    const t1 = performance.now()
    for (let i = 0; i < 50; i++) seeker.at(Math.floor((i * 7919) % rec.events.length))
    expect((performance.now() - t1) / 50).toBeLessThan(40)
  })
})

describe('text that repeats what is already in the files', () => {
  const edit = (seq: number, file: string, o: number, r: string, t: string, kind: CodeEvent extends infer E ? E extends { type: 'edit' } ? E['cause']['kind'] : never : never): CodeEvent =>
    ({ type: 'edit', seq, ts: seq, file, changes: [{ o, r, t }], cause: { kind } })

  it('a duplicated line keeps the label of the line it repeats', () => {
    const t = new FastOriginTracker({ 'a.py': '' })
    expect(t.apply(edit(1, 'a.py', 0, '', 'total = price * qty\n', 'paste.external'))).toBeNull()
    // Copy Line Down: the editor inserts the same line again under a command label.
    expect(t.apply(edit(2, 'a.py', 20, '', 'total = price * qty\n', 'tool'))).toBeNull()
    expect(t.runsOf('a.py').every((r) => r.kind === 'paste.external' && r.seq === 1)).toBe(true)
    // A short replacement word is not matched to a chance occurrence.
    expect(t.apply(edit(3, 'a.py', 0, 'total', 'price', 'tool'))).toBeNull()
    expect(t.runsOf('a.py')[0]).toMatchObject({ kind: 'tool', seq: 3, n: 5 })
  })

  it('an in-workspace paste with no traced copy takes its label from the file it matches', () => {
    const t = new FastOriginTracker({ 'a.py': 'def area(w, h):\n    return w * h\n', 'b.py': '' })
    expect(t.apply(edit(1, 'b.py', 0, '', 'return w * h', 'paste.internal'))).toBeNull()
    expect(t.runsOf('b.py')).toEqual([{ n: 12, kind: 'starter', seq: 0 }])
    expect(t.apply(edit(2, 'b.py', 12, '', '\nnot anywhere else', 'paste.internal'))).toBeNull()
    expect(t.runsOf('b.py')[1]).toMatchObject({ kind: 'paste.internal', seq: 2 })
  })
})
