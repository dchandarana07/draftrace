/**
 * Outside text pasted OVER a selection of the writer's typed text.
 *
 * ProseMirror records that as one replace step, and survivor alignment keeps
 * unchanged runs of the replaced text with their own origin (so editing next
 * to an Ask AI passage never turns it typed). Applied to an outside paste,
 * that alignment used to find coincidental shared runs of 4+ characters
 * ("the ", " and the ") between the two unrelated sentences and keep them
 * typed inside the pasted text: 246 of 2,624 pasted characters (9.4%) over
 * the 28 sentence pairs below. A paste, drop or Ask AI insert now keeps
 * survivors only when the alignment is coherent (the inserted text is an
 * edit of the selection, most of the shorter one surviving), so a paste that
 * extends or lightly corrects the selected sentence still keeps the writer's
 * own characters typed.
 *
 * The coherence share is of the SHORTER text, so its boundary is asymmetric:
 * an outside text much shorter than the selection that reuses at least half
 * of its own characters, in order, from it (a condensation) keeps those
 * characters typed. They are the selection's own, so typed never grows; the
 * case is pinned below as a known boundary.
 */
import { describe, expect, it } from 'vitest'
import { EditSim, schema, BODY, S1, S2, S3, S4 } from './helpers/editSim'
import { computeProvenance, ProvenancePainter } from '../src/lib/provenance'

const EXTERNAL = 'When the flood finally came in the night the people of the town moved their things to the roof and waited there. '
const NATURAL = [S1, S2, S3, S4, EXTERNAL,
  'She counted the steps twice because the second count never matched the first one. ',
  'Nobody had told the baker that the bridge on the north road was already under water. ',
  'By noon the radio only played the same warning and then a long hiss of static. ',
]

function analyse(s: EditSim) {
  const prov = computeProvenance(schema, [], s.events)
  const painter = new ProvenancePainter(schema, [], s.events)
  painter.seek(s.events.length - 1)
  expect(painter.spans().map((x) => [x.from, x.to, x.origin])).toEqual(prov.spans.map((x) => [x.from, x.to, x.origin]))
  expect(prov.stepsSkipped).toBe(0)
  expect(prov.finalDoc.textContent).toBe(s.text())
  const keyed = s.events.filter((e) => e.source === 'input' && e.delta > 0).length
  expect(prov.totals.typed).toBeLessThanOrEqual(keyed)
  return prov
}

describe.each([false, true])('pasting over a selection of typed text (legacy history recording: %s)', (legacyHistory) => {
  const typedBody = () => { const s = new EditSim(undefined, { legacyHistory }); s.type(BODY); s.wait(3000); return s }

  for (const source of ['paste', 'ai'] as const) {
    it(`an unrelated ${source} over a typed sentence keeps none of its characters typed (28 pairs)`, { timeout: 60_000 }, () => {
      let leaked = 0
      for (const mine of NATURAL.slice(0, 4)) for (const other of NATURAL) {
        if (mine === other) continue
        const s = typedBody()
        const q = s.find(mine)
        s.sel(q, q + mine.length); s.paste(other, source)
        const t = analyse(s).totals
        leaked += t.typed - (BODY.length - mine.length)
        expect(t[source], `${mine.slice(0, 20)} <- ${other.slice(0, 20)}`).toBe(other.length)
      }
      expect(leaked).toBe(0)
    })
  }
  it('undo of the paste brings the sentence back typed, redo brings the outside text back as paste', { timeout: 60_000 }, () => {
    for (const mine of NATURAL.slice(0, 4)) for (const other of NATURAL) {
      if (mine === other) continue
      const s = typedBody()
      const q = s.find(mine)
      s.sel(q, q + mine.length); s.paste(other); s.wait(2000); s.undo()
      expect(s.text()).toBe(BODY)
      const t = analyse(s).totals
      expect([t.typed, t.paste, t.history]).toEqual([BODY.length, 0, 0])
      s.wait(1000); s.redo()
      const again = analyse(s).totals
      expect([again.typed, again.paste, again.history]).toEqual([BODY.length - mine.length, other.length, 0])
    }
  })
  it('a paste that extends the selected sentence keeps the sentence typed', () => {
    const s = typedBody()
    s.sel(1, 1 + S1.length); s.paste(S1 + EXTERNAL)
    const t = analyse(s).totals
    expect([t.typed, t.paste]).toEqual([BODY.length, EXTERNAL.length])
  })
  it('a paste that is the selection minus a clause keeps what is left typed', () => {
    const s = typedBody()
    const q = s.find(S2)
    s.sel(q, q + S2.length + S3.length); s.paste(S2)
    const t = analyse(s).totals
    expect([t.typed, t.paste]).toEqual([BODY.length - S3.length, 0])
  })
  it('a lightly corrected re-paste of the selection keeps the unchanged words typed', () => {
    const s = typedBody()
    const q = s.find(S2)
    const fixed = S2.replace('said', 'says').replace('always', 'never').replace('used to run', 'ran').replace('come back', 'return')
    s.sel(q, q + S2.length); s.paste(fixed)
    const t = analyse(s).totals
    // 70 of the sentence's characters are unchanged runs; the rest is paste
    expect(t.typed).toBe(BODY.length - S2.length + 70)
    expect(t.paste).toBe(fixed.length - 70)
  })
  it('a copy of the writer\'s own sentence pasted over a selection that runs into the original keeps the destroyed part typed', () => {
    // Selection = S1 + the first 30 characters of S2; the clipboard holds S2.
    // Those 30 typed characters leave the document in this step, and the
    // pasted copy is now their only instance: a move, not a duplicate.
    const s = typedBody()
    const a = s.find(S2)
    const clip = s.copySlice(a, a + S2.length)
    s.sel(1, a + 30); s.pasteSlice(clip)
    expect(s.text()).toBe(S2 + S2.slice(30) + S3 + S4)
    const pasted: [number, number, number] = [30 + S2.length - 30 + S3.length + S4.length, S2.length - 30, 0]
    const check = (want: [number, number, number]) => {
      const prov = analyse(s)
      const metas = prov.liveMetas.filter(Boolean)
      expect(new Set(metas).size).toBe(metas.length)
      expect([prov.totals.typed, prov.totals.paste, prov.totals.history]).toEqual(want)
    }
    check(pasted)
    s.wait(2000); s.undo()
    expect(s.text()).toBe(BODY)
    check([BODY.length, 0, 0])
    s.wait(2000); s.redo()
    check(pasted)
    s.wait(2000); s.undo(); s.wait(2000); s.redo()
    check(pasted)
  })
  it('KNOWN BOUNDARY: a short outside condensation of a long typed selection keeps the runs it shares in order typed', () => {
    // coherentSurvivors measures the share of the SHORTER text. A rewrite
    // that reuses at least half of its own characters, in order, from a
    // longer selection counts as an edit of it, so those characters stay
    // typed inside the Ask AI / pasted block. They are the selection's own
    // typed characters, one for one, so the typed total cannot grow; only
    // the label inside the inserted block is affected. Measured here: 44 of
    // the 80 inserted characters. Pinned so a change to the rule is a
    // deliberate one.
    const condensed = 'The water rose and the people in the village moved the boats before the morning.'
    for (const source of ['paste', 'ai'] as const) {
      const s = typedBody()
      s.sel(1, 1 + S1.length + S2.length); s.paste(condensed, source)
      const t = analyse(s).totals
      const keptTyped = t.typed - (S3.length + S4.length)
      expect([keptTyped, t[source]]).toEqual([44, condensed.length - 44])
    }
  })
})
