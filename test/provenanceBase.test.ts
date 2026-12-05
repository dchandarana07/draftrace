/**
 * The report (computeProvenance) and the Time Flow painter must start from the
 * same, true base document as playback when no snapshot precedes the events.
 */
import { describe, expect, it } from 'vitest'
import { schema } from './helpers/editSim'
import { missingBase, missingBaseInexact, missingBaseSingle, slowClock, type BaseFixture } from './helpers/baseFixtures'
import { computeProvenance, ProvenancePainter } from '../src/lib/provenance'
import { computeDocAt } from '../src/lib/replay'

const cases: Array<[string, () => BaseFixture]> = [
  ['missing empty base, periodic snapshots later (doubling)', missingBase],
  ['missing empty base, one snapshot after every event (doubling)', missingBaseSingle],
  ['missing empty base, the one later snapshot is not an exact copy (doubling)', missingBaseInexact],
  ['slow clock, template anchor only', () => slowClock({ withPeriodic: false })],
  ['slow clock, anchor plus client-clock periodic snapshots', () => slowClock({ withPeriodic: true })],
  ['slow clock, anchor stamped between two events', () => slowClock({ withPeriodic: true, anchorInside: true })],
]

describe('computeProvenance replays from the true base', () => {
  it.each(cases)('%s: final document is exact, nothing skipped', (_name, make) => {
    const f = make()
    const prov = computeProvenance(schema, f.snapshots, f.events)
    expect(prov.finalDoc.textContent).toBe(f.finalText)
    expect(prov.finalDoc.eq(f.truth[f.truth.length - 1])).toBe(true)
    expect(prov.stepsSkipped).toBe(0)
  })

  it.each(cases)('%s: the painter and playback agree at every position', (_name, make) => {
    const f = make()
    const painter = new ProvenancePainter(schema, f.snapshots, f.events)
    for (let i = 0; i < f.events.length; i++) {
      painter.seek(i)
      expect(painter.doc.eq(computeDocAt(schema, f.snapshots, f.events, i).doc), `event ${i}`).toBe(true)
      expect(painter.doc.eq(f.truth[i]), `event ${i}`).toBe(true)
    }
    // a backward seek resets onto the same base
    painter.seek(0)
    expect(painter.doc.eq(f.truth[0])).toBe(true)
  })
})
