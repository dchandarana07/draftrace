/**
 * What replaying an edit costs must not grow with the size of the file it
 * lands in. A student can send tens of thousands of edits scattered over a
 * file near the 200k-character limit through the normal events endpoint;
 * replayed as one string and one run array per file, each cost the whole
 * file (seconds of server time per record, holding a warm-up lane or the
 * attempt's row lock at seal).
 *
 * Asserted on pieceWork (src/lib/code/pieces.ts): entries walked and
 * characters or runs copied, the same on every machine. Wall-clock bounds are
 * loose backstops only (CI is about ten times slower than a laptop).
 */
import { describe, expect, it } from 'vitest'
import { OriginTracker } from '../src/lib/code/origin'
import { LEAF, pieceWork } from '../src/lib/code/pieces'
import type { Change, CodeEvent, FileMap } from '../src/lib/code/protocol'
import { SummaryBuilder } from '../src/lib/code/summary'
import { buildIndex, CHECKPOINT_EVERY } from '../src/code/attemptIndex'

type Shape = 'replace' | 'insert' | 'delete' | 'multi' | 'paste'

/** n edits of one shape spread over the file (offsets jump by 7919), as the reviewer's record. */
function scattered(shape: Shape, size: number, n: number): { starter: FileMap; events: CodeEvent[] } {
  let len = size
  const events: CodeEvent[] = []
  for (let i = 0; i < n; i++) {
    const o = (i * 7919) % (len - 1)
    let changes: Change[]
    if (shape === 'multi') {
      changes = [0, 1, 2, 3, 4].map((j) => ({ o: Math.floor(((len - 1) * j) / 5) + (i % 97), r: 'y', t: 'y' }))
    } else {
      changes = [shape === 'replace' || shape === 'paste' ? { o, r: 'y', t: 'y' } : shape === 'insert' ? { o, r: '', t: 'y' } : { o, r: 'y', t: '' }]
      len += shape === 'insert' ? 1 : shape === 'delete' ? -1 : 0
    }
    events.push({ seq: i + 1, ts: 1000 + i, type: 'edit', file: 'main.py', changes, cause: { kind: shape === 'paste' ? 'paste.external' : shape === 'multi' ? 'tool' : 'type' } })
  }
  return { starter: { 'main.py': 'y'.repeat(size) }, events }
}

/** Mean and largest work of the last `measured` events, after the others built up the file's runs. */
function workPerEdit(rec: { starter: FileMap; events: CodeEvent[] }, measured: number): { mean: number; max: number } {
  const t = new OriginTracker(rec.starter)
  const split = rec.events.length - measured
  for (let i = 0; i < split; i++) expect(t.apply(rec.events[i])).toBeNull()
  const start = pieceWork.units
  let max = 0
  for (let i = split; i < rec.events.length; i++) {
    const before = pieceWork.units
    expect(t.apply(rec.events[i])).toBeNull()
    max = Math.max(max, pieceWork.units - before)
  }
  return { mean: (pieceWork.units - start) / measured, max }
}

/**
 * The most an edit of one change may cost, whatever the file: walking the
 * pieces and blocks of the largest file allowed (200,000 characters, every
 * one its own run) plus rewriting a few of each. Pieces and blocks are at
 * least half full (bar the last), so there are at most 2 * size / leaf of each.
 */
const perChangeBound = () => 4 * ((2 * 200_000) / LEAF.chars + (2 * 200_000) / LEAF.runs) + 8 * (LEAF.chars + LEAF.runs)

describe('replay cost per edit does not grow with the file', () => {
  for (const shape of ['replace', 'insert', 'delete', 'paste', 'multi'] as const) {
    it(`${shape}: 10k edits scattered over a 2k, 20k and 150k-character file cost about the same per edit`, () => {
      const n = 10_000
      const small = workPerEdit(scattered(shape, 2_000, shape === 'delete' ? 1_500 : n), 1_000)
      const mid = workPerEdit(scattered(shape, 20_000, n), 1_000)
      const big = workPerEdit(scattered(shape, 150_000, n), 1_000)
      const changes = shape === 'multi' ? 5 : 1
      // Never more than the bound for the largest file; and the 75x larger file costs
      // little more per edit (the walk to the edit grows, nothing proportional to the file).
      for (const w of [small, mid, big]) expect(w.max).toBeLessThan(changes * perChangeBound())
      expect(big.mean).toBeLessThan(3 * Math.max(small.mean, mid.mean) + 500)
      // In absolute terms: a small fraction of the file (about 800 units for one change, measured).
      expect(big.mean).toBeLessThan((changes * 150_000) / 30)
    })
  }

  it('typing (at the end, and in one place mid-file) costs a small constant per key press', () => {
    for (const where of ['end', 'middle'] as const) {
      const size = 150_000
      const t = new OriginTracker({ 'a.py': 'y'.repeat(size) })
      let at = where === 'end' ? size : 70_000
      const press = (i: number) => {
        const ch = i % 40 === 39 ? '\n' : 'x'
        expect(t.apply({ seq: i + 1, ts: i, type: 'edit', file: 'a.py', changes: [{ o: at, r: '', t: ch }], cause: { kind: 'type' } })).toBeNull()
        at++
      }
      for (let i = 0; i < 3_000; i++) press(i)
      const before = pieceWork.units
      for (let i = 3_000; i < 6_000; i++) press(i)
      const mean = (pieceWork.units - before) / 3_000
      console.log(`typing at the ${where}: ${mean.toFixed(0)} units per key press`)
      // About a piece of text and a block of runs rewritten per key press, nothing like the file.
      expect(mean).toBeLessThan(3 * (LEAF.chars + LEAF.runs))
    }
  })

  it('the worst file: every character its own run, edits scattered over it', () => {
    const size = 190_000
    const t = new OriginTracker({ 'a.py': 'y'.repeat(size) })
    // Every other character typed over by its own key press: about 190,000 runs.
    for (let i = 0; i < size / 2; i++) t.apply({ seq: i + 1, ts: i, type: 'edit', file: 'a.py', changes: [{ o: 2 * i, r: 'y', t: 'z' }], cause: { kind: 'type' } })
    expect(t.runsOf('a.py').length).toBeGreaterThan(180_000)
    const before = pieceWork.units
    let max = 0
    for (let i = 0; i < 2_000; i++) {
      const u = pieceWork.units
      // Typed over with the same character, so the text stays z/y alternating.
      const o = (i * 7919) % (size - 1)
      const ch = o % 2 ? 'y' : 'z'
      expect(t.apply({ seq: 100_000 + i, ts: 1, type: 'edit', file: 'a.py', changes: [{ o, r: ch, t: ch }], cause: { kind: 'type' } })).toBeNull()
      max = Math.max(max, pieceWork.units - u)
    }
    const mean = (pieceWork.units - before) / 2_000
    console.log(`every character its own run: mean ${mean.toFixed(0)}, max ${max} units per edit (bound ${perChangeBound()})`)
    // The walk to the edit is linear in the blocks (here thousands), bounded by the file size limit.
    expect(max).toBeLessThan(perChangeBound())
  })

  it('an undo of one edit in a large file costs the edit, not the file', () => {
    const text = 'abcdefghij\n'.repeat(18_000)
    const t = new OriginTracker({ 'a.py': text })
    const at = 11 * 13_636 + 2 // a "c"
    expect(t.apply({ seq: 1, ts: 1, type: 'edit', file: 'a.py', changes: [{ o: at, r: 'c', t: 'XYZ' }], cause: { kind: 'paste.external' } })).toBeNull()
    const before = pieceWork.units
    expect(t.apply({ seq: 2, ts: 2, type: 'edit', file: 'a.py', changes: [{ o: at, r: 'XYZ', t: 'c' }], cause: { kind: 'undo' } })).toBeNull()
    expect(pieceWork.units - before).toBeLessThan(perChangeBound())
    expect(t.runsOf('a.py')).toEqual([{ n: text.length, kind: 'starter', seq: 0 }])
  })

  it('copies, renames and checkpoints cost the pieces they cover, not the characters', () => {
    const text = 'y'.repeat(190_000)
    const t = new OriginTracker({ 'a.py': text })
    for (const e of scattered('replace', 190_000, 20_000).events) t.apply({ ...e, file: 'a.py' } as CodeEvent)
    let before = pieceWork.units
    // A copy of the whole file, a thousand times.
    for (let i = 0; i < 1_000; i++) t.apply({ seq: 30_000 + i, ts: 1, type: 'copy', file: 'a.py', copyId: `c${i}`, chars: 190_000, o: 0 })
    expect((pieceWork.units - before) / 1_000).toBeLessThan(perChangeBound())
    before = pieceWork.units
    for (let i = 0; i < 1_000; i++) t.apply({ seq: 40_000 + i, ts: 1, type: 'file.rename', file: i % 2 ? 'b.py' : 'a.py', to: i % 2 ? 'a.py' : 'b.py' })
    expect(pieceWork.units - before).toBe(0)
    before = pieceWork.units
    for (let i = 0; i < 100; i++) t.clone()
    expect((pieceWork.units - before) / 100).toBeLessThan(perChangeBound())
  })

  it('the record page: line numbers of scattered pastes and long grouped rows cost what each event adds', () => {
    const rec = scattered('paste', 150_000, 6_000)
    const unknown = scattered('replace', 150_000, 6_000)
    for (const e of unknown.events) (e as Extract<CodeEvent, { type: 'edit' }>).cause = { kind: 'unknown' }
    for (const r of [rec, unknown]) {
      const before = pieceWork.units
      const index = buildIndex(r.starter, r.events)
      // Two replays (the index and its summary), checkpoints, and the final pass over the file.
      const checkpoints = r.events.length / CHECKPOINT_EVERY
      expect(pieceWork.units - before).toBeLessThan(2 * r.events.length * perChangeBound() + checkpoints * perChangeBound() + 10 * 150_000)
      expect(index.insertions.length).toBeGreaterThan(0)
    }
    // Every unknown edit landed within 10 s of the last, in one file: one row of 6,000 pieces.
    const index = buildIndex(unknown.starter, unknown.events)
    expect(index.insertions).toHaveLength(1)
    expect(index.insertions[0].pieces).toHaveLength(6_000)
    expect(index.insertions[0].lines).toBe(6_000)
  })

  it('wall clock backstop: the reviewer\'s 50k scattered replaces over a 190k file, server and record page', () => {
    const rec = scattered('replace', 190_000, 50_000)
    let t0 = performance.now()
    const b = new SummaryBuilder(rec.starter)
    for (let i = 0; i < rec.events.length; i += 200) b.add(rec.events.slice(i, i + 200))
    expect(b.result().replayOk).toBe(true)
    const server = performance.now() - t0
    t0 = performance.now()
    buildIndex(rec.starter, rec.events)
    const page = performance.now() - t0
    // About 0.2 s and 0.4 s on a laptop (were 6 s and 12 s); CI is about ten times slower.
    expect(server).toBeLessThan(5_000)
    expect(page).toBeLessThan(10_000)
  }, 60_000)
})
