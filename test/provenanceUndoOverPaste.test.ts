/**
 * Undo of a paste that went OVER a selection and kept all of it.
 *
 * Pasting P + "Extra words." over P (or an Ask AI insert of a longer version
 * over P) removes nothing net: every character of P survives the step with its
 * own metadata. Its undo puts P back over P + "Extra words." The engine used
 * to look first for a recent deletion that P contains (no time window and no
 * length check for history), found a typed or pasted 22-character phrase that
 * had been deleted earlier, and gave P's matching characters THAT phrase's
 * origin, while the other 162 fell to "history" (Earlier session / unknown).
 * One undo hid an uncited paste or an Ask AI insert. The characters of P never
 * left the document: an undo must give them back their own origin.
 */
import { describe, expect, it } from 'vitest'
import { EditSim, schema, S1 } from './helpers/editSim'
import { computeProvenance, ProvenancePainter } from '../src/lib/provenance'

const P = 'When the flood finally came in the night the people of the town moved their things to the roof and waited there. They waited until the morning light showed how far the water had come. '
const D = 'the people of the town'
const EXTRA = 'Extra words.'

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

const MODES = [
  { name: 'recorded direction', legacyHistory: false },
  { name: 'legacy recording (no direction)', legacyHistory: true },
] as const

describe.each(MODES)('$name', ({ legacyHistory }) => {
  const sim = () => new EditSim(undefined, { legacyHistory })
  const selectP = (s: EditSim) => { const p = s.find(P); expect(p).toBeGreaterThan(0); s.sel(p, p + P.length) }

  it('R1: an uncited paste survives one undo after a longer paste over it', () => {
    const s = sim()
    s.type(S1)
    s.wait(3000); s.sel(s.end()); s.paste(P)
    expect(totals(s)).toMatchObject({ typed: S1.length, paste: P.length })
    // a typed phrase that P contains, then deleted
    s.wait(3000); s.sel(s.end()); s.type(D)
    s.wait(3000); const at = s.text().lastIndexOf(D) + 1; s.cut(at, at + D.length)
    s.wait(3000); selectP(s); s.paste(P + EXTRA)
    expect(totals(s)).toMatchObject({ typed: S1.length, paste: P.length + EXTRA.length })
    s.wait(3000); s.undo()
    expect(s.text()).toBe(S1 + P)
    expect(totals(s)).toMatchObject({ typed: S1.length, paste: P.length, history: 0, unknown: 0 })
    // and it goes on round-tripping
    s.wait(3000); s.redo()
    expect(totals(s)).toMatchObject({ typed: S1.length, paste: P.length + EXTRA.length, history: 0 })
    s.wait(3000); s.undo()
    expect(totals(s)).toMatchObject({ typed: S1.length, paste: P.length, history: 0 })
  })

  it('R2: Ask AI text survives one undo after a longer paste over it (no typing involved)', () => {
    const s = sim()
    s.type(S1)
    s.wait(3000); s.sel(s.end()); s.paste(P, 'ai')
    // a pasted copy of a phrase from P, then deleted
    s.wait(3000); s.sel(1); s.paste(D)
    s.wait(3000); s.cut(1, 1 + D.length)
    expect(totals(s)).toMatchObject({ typed: S1.length, ai: P.length, paste: 0 })
    s.wait(3000); selectP(s); s.paste(P + EXTRA)
    expect(totals(s)).toMatchObject({ typed: S1.length, ai: P.length, paste: EXTRA.length })
    s.wait(3000); s.undo()
    expect(totals(s)).toMatchObject({ typed: S1.length, ai: P.length, paste: 0, history: 0 })
    s.wait(3000); s.redo()
    expect(totals(s)).toMatchObject({ typed: S1.length, ai: P.length, paste: EXTRA.length, history: 0 })
    s.wait(3000); s.undo()
    expect(totals(s)).toMatchObject({ typed: S1.length, ai: P.length, paste: 0, history: 0 })
  })

  it('R3: Ask AI text survives one undo after a longer Ask AI insert over it', () => {
    const s = sim()
    const MORE = 'And then some more.'
    s.type(S1)
    s.wait(3000); s.sel(s.end()); s.paste(P, 'ai')
    s.wait(3000); s.sel(1); s.paste(D)
    s.wait(3000); s.cut(1, 1 + D.length)
    s.wait(3000); selectP(s); s.paste(P + MORE, 'ai')
    expect(totals(s)).toMatchObject({ typed: S1.length, ai: P.length + MORE.length })
    s.wait(3000); s.undo()
    expect(totals(s)).toMatchObject({ typed: S1.length, ai: P.length, history: 0 })
  })

  it('the same shape with the phrase typed INSIDE the passage keeps the passage pasted', () => {
    // The deleted typed phrase sits where the undo lands: the strongest pull
    // toward a positional mix-up.
    const s = sim()
    s.type(S1)
    s.wait(3000); s.sel(s.end()); s.paste(P)
    const mid = s.find(P) + 40
    s.wait(3000); s.sel(mid); s.type(D)
    s.wait(3000); s.cut(mid, mid + D.length)
    expect(s.text()).toBe(S1 + P)
    s.wait(3000); selectP(s); s.paste(P + EXTRA)
    s.wait(3000); s.undo()
    expect(s.text()).toBe(S1 + P)
    expect(totals(s)).toMatchObject({ typed: S1.length, paste: P.length, history: 0 })
  })

  it('an honest undo of typing over a paste still restores the paste, and of a paste over typing the typing', () => {
    // typed text pasted over with a superset of itself, then undone: typed again
    const s = sim()
    s.type(S1)
    s.wait(3000); s.sel(1, 1 + S1.length); s.paste(S1 + EXTRA)
    expect(totals(s)).toMatchObject({ typed: S1.length, paste: EXTRA.length })
    s.wait(3000); s.undo()
    expect(s.text()).toBe(S1)
    expect(totals(s)).toMatchObject({ typed: S1.length, paste: 0, history: 0 })
  })
})
