/**
 * Undo memory under load: the ghost cap and the history fallback to the move ring.
 *
 * Every removal is remembered in place (a "ghost") so its undo can hand the
 * text back its own origin. The store is capped. When a ghost is gone, an undo
 * that puts text back falls to the move ring (recent sentence-sized removals),
 * and then to "history" (origin unknown).
 *
 * G1. A held key plus a held Backspace (about 2100 one-character removals,
 *     three minutes of holding keys) used to push the ghost of a cut paste out
 *     of the store. The undo of that cut then took the origin of any typed
 *     phrase in the ring that the pasted passage merely CONTAINS: 22 typed
 *     characters, the other 162 "history", paste 0. A history re-insert may
 *     only inherit from a ring chunk of about its own length, as a paste must.
 * G2. The held-key junk must not be able to push the cut paste's ghost out at
 *     all. Checked with the ring flushed, so only the ghost can restore the
 *     paste.
 * G3. One removal that spans about 2000 earlier deletion sites splits into
 *     that many pieces, all with one sequence number. The old cap compared
 *     sequence numbers strictly and so dropped every ghost, the step just made
 *     included. The cap now keeps the step being settled, evicts whole older
 *     steps, and re-joins a step's pieces once the old pieces between them are
 *     gone.
 * G5, G6. A held Backspace, Delete or word-delete over one line is one piece
 *     (the keys whose re-inserts make one undo item are joined), so neither a
 *     paste removed that way nor a cut paste is pushed out by it.
 * H1-H7 (below). An honest held Backspace or Delete comes back typed however
 *     many other removals the session holds.
 *
 * Known residual (G4, G7): about 2000 sentence-sized removals that are each
 * their own undo item still push an older ghost out of the bounded store
 * (measured: a cut paste survives 1998 later paste + undo pairs, not 2001).
 * The cap keeps up to 300 pieces of the newest typo-sized removals for their
 * own undos (see provenanceUndoGroupTiming K1-K6), so with that many recent
 * ones in the store the figure is about 1700 (measured: 1695 survive, 1700
 * do not).
 * The cheapest way measured (G7): paste about 2100 one-word lines of 17+
 * characters and hold word-delete over them. Each line break the key joins
 * ends a piece, so that is about 4200 key repeats, two to three minutes held.
 * Others: removals more than half a second apart or at scattered places, or a
 * script. The undo of the cut paste then comes back as "history" (origin
 * unknown), never as typed, and the paste events still count toward
 * pasteChars and aiInserts.
 */
import { describe, expect, it } from 'vitest'
import { EditSim, schema, S1, S2, S3, S4 } from './helpers/editSim'
import { closeHistory } from '@tiptap/pm/history'
import { joinBackward } from '@tiptap/pm/commands'
import { Slice, Fragment } from '@tiptap/pm/model'
import type { Transaction } from '@tiptap/pm/state'
import { computeProvenance, ProvenancePainter } from '../src/lib/provenance'

const P = 'When the flood finally came in the night the people of the town moved their things to the roof and waited there. They waited until the morning light showed how far the water had come. '
const D = 'the people of the town'

const keyedOf = (s: EditSim) => s.events.filter((e) => e.source === 'input' && e.delta > 0).length

function totals(s: EditSim) {
  const prov = computeProvenance(schema, [], s.events)
  const painter = new ProvenancePainter(schema, [], s.events)
  painter.seek(s.events.length - 1)
  expect(painter.spans().map((x) => [x.from, x.to, x.origin])).toEqual(prov.spans.map((x) => [x.from, x.to, x.origin]))
  expect(prov.stepsSkipped).toBe(0)
  expect(prov.finalDoc.textContent).toBe(s.text())
  expect(prov.totals.typed).toBeLessThanOrEqual(keyedOf(s))
  const metas = prov.liveMetas.filter(Boolean)
  expect(new Set(metas).size).toBe(metas.length)
  return prov.totals
}

/** Hold a key for n auto-repeat characters, then hold Backspace until they are gone. */
function heldKeyJunk(s: EditSim, n = 2100) {
  s.wait(3000); s.sel(s.end()); s.type('a'.repeat(n), 33)
  s.wait(1000); s.backspace(n, 33)
}

/** Push every earlier removal out of the move ring without leaving undo
 *  entries: type a sentence, undo it (25 > the ring's 24 entries). */
function flushRing(s: EditSim) {
  for (let i = 0; i < 25; i++) {
    s.wait(3000); s.sel(s.end()); s.type(`Filler line number ${i} goes here. `)
    s.wait(3000); s.undo()
  }
}

const MODES = [
  { name: 'recorded direction', legacyHistory: false },
  { name: 'legacy recording (no direction)', legacyHistory: true },
] as const
const SOURCES = ['paste', 'ai'] as const

describe.each(MODES)('$name', ({ legacyHistory }) => {
  const sim = () => new EditSim(undefined, { legacyHistory })

  describe.each(SOURCES)('source %s', (source) => {
    it('G1: held key + held Backspace, then undo of a cut insert, does not take a typed phrase the insert contains', { timeout: 120_000 }, () => {
      const s = sim()
      s.type(S1)
      s.wait(3000); s.sel(s.end()); s.paste(P, source)
      s.wait(3000); const at = s.find(P); s.cut(at, at + P.length)
      // a typed phrase that P contains, removed by an undo (no undo entry left)
      s.wait(3000); s.sel(s.end()); s.type(D)
      s.wait(3000); s.undo()
      heldKeyJunk(s)
      s.wait(3000); s.undo() // the junk comes back
      s.wait(3000); s.undo() // the junk goes
      s.wait(3000); s.undo() // the cut of P is undone
      expect(s.text()).toBe(S1 + P)
      expect(totals(s)).toMatchObject({ typed: S1.length, [source]: P.length, history: 0, unknown: 0 })
    })

    it('G2: held-key junk cannot push the ghost of a cut insert out of undo memory', { timeout: 120_000 }, () => {
      const s = sim()
      s.type(S1)
      s.wait(3000); s.sel(s.end()); s.paste(P, source)
      s.wait(3000); const at = s.find(P); s.cut(at, at + P.length)
      flushRing(s)
      heldKeyJunk(s)
      s.wait(3000); s.undo()
      s.wait(3000); s.undo()
      s.wait(3000); s.undo()
      expect(s.text()).toBe(S1 + P)
      expect(totals(s)).toMatchObject({ typed: S1.length, [source]: P.length, history: 0, unknown: 0 })
    })
  })

  it('G5: a paste removed by a held Backspace, then held-key junk, comes back as paste', { timeout: 120_000 }, () => {
    const s = sim()
    s.type(S1)
    s.wait(3000); s.sel(s.end()); s.paste(P)
    s.wait(3000); s.sel(s.end()); s.backspace(P.length, 33)
    heldKeyJunk(s)
    s.wait(3000); s.undo()
    s.wait(3000); s.undo()
    s.wait(3000); s.undo()
    expect(s.text()).toBe(S1 + P)
    expect(totals(s)).toMatchObject({ typed: S1.length, paste: P.length, history: 0, unknown: 0 })
  })

  it('G6: held word-delete over pasted junk cannot push the ghost of a cut paste out', { timeout: 300_000 }, () => {
    const s = sim()
    s.type(S1)
    s.wait(3000); s.sel(s.end()); s.paste(P)
    s.wait(3000); const at = s.find(P); s.cut(at, at + P.length)
    flushRing(s)
    // about 2100 sentence-sized removals, one Option+Backspace each (~70 s held)
    const W = 2100
    let junk = ''
    for (let i = 0; i < W; i++) junk += `junkword${String(i).padStart(4, '0')}wxyz `
    s.wait(3000); s.sel(s.end()); s.paste(junk)
    s.wait(3000); for (let i = 0; i < W; i++) s.selectDelete(17, 33)
    s.wait(3000); s.undo() // the junk comes back
    s.wait(3000); s.undo() // the junk paste goes
    s.wait(3000); s.undo() // the cut of P is undone
    expect(s.text()).toBe(S1 + P)
    expect(totals(s)).toMatchObject({ typed: S1.length, paste: P.length, history: 0, unknown: 0 })
  })

  it('G7 (residual): held word-delete over 2100 pasted one-word lines pushes the cut paste out, never to typed', { timeout: 300_000 }, () => {
    const s = sim()
    const rec = (tr: Transaction) => (s as unknown as { rec: (tr: Transaction, src: string) => void }).rec(tr, 'input')
    s.type(S1)
    s.wait(3000); s.sel(s.end()); s.paste(P)
    s.wait(3000); const at = s.find(P); s.cut(at, at + P.length)
    flushRing(s)
    const W = 2100
    const lines = []
    for (let i = 0; i < W; i++) lines.push(schema.nodes.paragraph.create(null, schema.text(`junkword${String(i).padStart(4, '0')}vwxyz`)))
    s.wait(3000); s.sel(s.end()); s.pasteSlice(new Slice(Fragment.from(lines), 1, 1))
    // Option+Backspace held: a word, then the line break before it, and so on
    s.wait(3000)
    for (let n = 0; n < W; ) {
      if (s.state.selection.$from.parentOffset >= 17) { s.selectDelete(17, 33); n++ }
      else { s.t += 33; joinBackward(s.state, rec) }
    }
    expect(s.text()).toBe(S1)
    s.wait(3000); s.undo() // the junk comes back
    s.wait(3000); s.undo() // the junk paste goes
    s.wait(3000); s.undo() // the cut of P is undone
    expect(s.text()).toBe(S1 + P)
    const t = totals(s)
    expect(t.typed).toBe(S1.length)
    // measured: paste 0, history 184 (the ghost is gone); never typed
    expect(t.paste + t.history).toBe(P.length)
  })

  it('G4: with the ghost gone, the undo of a cut paste never takes the origin of a typed phrase it contains', { timeout: 300_000 }, () => {
    // G1 with the ghost pushed out: more sentence-sized removals than the cap
    // holds, each its own undo item (here 2010 paste + undo pairs; G7 shows a
    // two-to-three-minute held-key way). Only the ring is left, and it must
    // not hand the typed phrase D's origin to part of P.
    const s = sim()
    s.type(S1)
    s.wait(3000); s.sel(s.end()); s.paste(P)
    s.wait(3000); const at = s.find(P); s.cut(at, at + P.length)
    for (let i = 0; i < 2010; i++) {
      s.wait(3000); s.sel(s.end()); s.paste(`Some filler block number ${i} here. `)
      s.wait(3000); s.undo()
    }
    s.wait(3000); s.sel(s.end()); s.type(D)
    s.wait(3000); s.undo()
    s.wait(3000); s.undo() // the cut of P is undone
    expect(s.text()).toBe(S1 + P)
    const t = totals(s)
    expect(t.typed).toBe(S1.length)
    // its origin is no longer known, and it is not claimed as typed
    expect(t.paste + t.history).toBe(P.length)
  })

  it('G3: one removal spanning about 2000 earlier deletion sites keeps undo memory', { timeout: 300_000 }, () => {
    const BIG = (S1 + S2 + S3 + S4).repeat(11) // ~4.4k typed characters
    const s = sim()
    s.type(BIG, 5)
    // single-character deletions at distinct places inside BIG, back to front
    const N = 2100
    for (let i = 0; i < N; i++) {
      s.wait(700)
      s.sel(BIG.length - 2 * i)
      s.backspace(1)
    }
    const typedLeft = BIG.length - N
    const bigEnd = s.end()
    s.wait(3000); s.sel(s.end()); s.paste(P)
    s.wait(3000); const at = s.find(P); s.cut(at, at + P.length)
    flushRing(s)
    // one step removing the region with all the old deletion sites
    s.wait(3000); s.cut(1, bigEnd)
    const painter = new ProvenancePainter(schema, [], s.events)
    painter.seek(s.events.length - 1)
    const ghosts = (painter as unknown as { engine: { ghosts: { text: string }[] } }).engine.ghosts
    expect(ghosts.length).toBeGreaterThan(0)
    expect(ghosts.length).toBeLessThanOrEqual(2000)
    expect(ghosts.some((g) => g.text === P)).toBe(true)
    // a backward seek past the cap replays to the same place
    const ref = painter.spans().map((x) => [x.from, x.to, x.origin])
    painter.seek(Math.floor(s.events.length / 2))
    painter.seek(s.events.length - 1)
    expect(painter.spans().map((x) => [x.from, x.to, x.origin])).toEqual(ref)
    s.wait(3000); s.undo() // the region comes back
    expect(totals(s)).toMatchObject({ typed: typedLeft, history: 0 })
    s.wait(3000); s.undo() // the cut of P is undone
    expect(s.text().endsWith(P)).toBe(true)
    expect(totals(s)).toMatchObject({ typed: typedLeft, paste: P.length, history: 0, unknown: 0 })
  })
})

/**
 * Held Backspace / held Delete runs. Each key is its own step, and the undo
 * of the run puts all of it back at once (prosemirror-history merges the
 * keys' re-inserts into one undo item). One piece per key let a long honest
 * run be cut short by the cap once the session held about 1900 other
 * removals, and the whole run then came back as "history". The keys of one
 * undo item are now kept as one piece. H5-H7 pin that a run is never joined
 * across what the undo restores separately.
 */
describe.each(MODES)('$name: held delete runs', ({ legacyHistory }) => {
  const sim = () => new EditSim(undefined, { legacyHistory })
  const BODY = S1 + S2 + S3 + S4
  const own = (n: number) => 'lorem ipsum dolor sit amet '.repeat(Math.ceil(n / 27)).slice(0, n)

  /** BODY typed, then K sentence-sized removals left in the store. */
  function withSentenceGhosts(K: number) {
    const s = sim()
    s.type(BODY, 20)
    s.wait(3000); s.sel(s.end()); s.type('\n', 100)
    let seg = ''
    for (let i = 0; i < K; i++) seg += `Segment ${String(i).padStart(4, '0')} text here. `
    s.wait(3000); s.paste(seg)
    for (let i = K - 1; i >= 0; i--) {
      s.wait(3000)
      const tx = `Segment ${String(i).padStart(4, '0')} text here. `
      const at = s.find(tx)
      s.cut(at, at + tx.length)
    }
    return s
  }

  it('H1: a held Backspace over own text after 2050 sentence-sized removals comes back typed', { timeout: 300_000 }, () => {
    const s = withSentenceGhosts(2050)
    s.wait(3000); s.sel(1 + BODY.length); s.backspace(80, 33)
    s.wait(3000); s.undo()
    expect(s.text().startsWith(BODY)).toBe(true)
    expect(totals(s)).toMatchObject({ typed: BODY.length, history: 0, unknown: 0 })
  })

  it('H2: a held forward-Delete over own text after 2050 sentence-sized removals comes back typed', { timeout: 300_000 }, () => {
    const s = withSentenceGhosts(2050)
    s.wait(3000); s.sel(1 + S1.length); s.forwardDelete(80, 33)
    s.wait(3000); s.undo()
    expect(s.text().startsWith(BODY)).toBe(true)
    expect(totals(s)).toMatchObject({ typed: BODY.length, history: 0, unknown: 0 })
  })

  it('H3: a held Backspace over 1990 own characters, after a few typo fixes, comes back typed', { timeout: 300_000 }, () => {
    const L = 1990
    const s = sim()
    s.type(BODY, 20)
    for (let i = 0; i < 20; i++) { s.wait(3000); s.sel(10 + i * 15); s.backspace(1) }
    s.wait(3000); s.sel(s.end()); s.type(own(L), 40)
    s.wait(3000); s.backspace(L, 33)
    s.wait(3000); s.undo()
    expect(s.text().endsWith(own(L))).toBe(true)
    expect(totals(s)).toMatchObject({ typed: BODY.length - 20 + L, history: 0, unknown: 0 })
  })

  it('H4: a held Backspace over own text after 300 sentence cuts and 1750 own characters comes back typed', { timeout: 300_000 }, () => {
    const L = 1750
    const s = sim()
    s.type(BODY, 20)
    let sent = ''
    for (let i = 0; i < 300; i++) sent += `Sentence number ${String(i).padStart(3, '0')} is here. `
    s.wait(3000); s.sel(s.end()); s.type(sent, 5)
    for (let i = 0; i < 300; i++) {
      s.wait(3000)
      const tx = `Sentence number ${String(i).padStart(3, '0')} is here. `
      const at = s.find(tx)
      s.cut(at, at + tx.length)
    }
    s.wait(3000); s.sel(s.end()); s.type(own(L), 40)
    s.wait(3000); s.backspace(L, 33)
    s.wait(3000); s.undo()
    expect(s.text().endsWith(own(L))).toBe(true)
    expect(totals(s)).toMatchObject({ typed: BODY.length + L, history: 0, unknown: 0 })
  })

  it('H5: Backspace, pause, then Backspace and forward-Delete in one burst: each undo takes back its own keys', { timeout: 60_000 }, () => {
    const s = sim()
    s.type(BODY, 20)
    const at = s.find(S3) + 60
    s.wait(3000); s.sel(at); s.backspace(30, 33)
    s.wait(1000); s.backspace(20, 33); s.forwardDelete(20, 33)
    s.wait(3000); s.undo()
    expect(s.text().length).toBe(BODY.length - 30)
    expect(totals(s)).toMatchObject({ typed: BODY.length - 30, history: 0, unknown: 0 })
    s.wait(3000); s.undo()
    expect(s.text()).toBe(BODY)
    expect(totals(s)).toMatchObject({ typed: BODY.length, history: 0, unknown: 0 })
  })

  it('H6: an undo of only the last key of a held forward-Delete takes that key, not the same letter at the other end', { timeout: 60_000 }, () => {
    const s = sim()
    s.type(S1)
    s.wait(3000); s.type('q')
    s.wait(3000); s.paste('Wq')
    s.wait(3000); s.sel(1 + S1.length); s.forwardDelete(2, 33)
    // the last key lands in a new undo group (an undo group boundary with no pause)
    s.t += 33
    const p = s.state.selection.from
    ;(s as unknown as { rec: (tr: unknown, src: string) => void }).rec(closeHistory(s.state.tr.delete(p, p + 1)), 'input')
    s.wait(3000); s.undo()
    expect(s.text()).toBe(S1 + 'q')
    expect(totals(s)).toMatchObject({ typed: S1.length, paste: 1, history: 0 })
    s.wait(3000); s.undo()
    expect(s.text()).toBe(S1 + 'qWq')
    expect(totals(s)).toMatchObject({ typed: S1.length + 1, paste: 2, history: 0 })
  })

  it('H7: the same with Backspace: the undo of the last key takes the typed letter it removed', { timeout: 60_000 }, () => {
    const s = sim()
    s.type(S1)
    s.wait(3000); s.type('q')
    s.wait(3000); s.paste('Wq')
    s.wait(3000); s.sel(s.end()); s.backspace(2, 33)
    s.t += 33
    const p = s.state.selection.from
    ;(s as unknown as { rec: (tr: unknown, src: string) => void }).rec(closeHistory(s.state.tr.delete(p - 1, p)), 'input')
    s.wait(3000); s.undo()
    expect(s.text()).toBe(S1 + 'q')
    expect(totals(s)).toMatchObject({ typed: S1.length + 1, paste: 0, history: 0 })
    s.wait(3000); s.undo()
    expect(s.text()).toBe(S1 + 'qWq')
    expect(totals(s)).toMatchObject({ typed: S1.length + 1, paste: 2, history: 0 })
  })
})
