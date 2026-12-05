/**
 * pasteOutcomes reads each paste from the provenance pass itself
 * (computeProvenance(..., { pasteStamps: true })) instead of replaying the
 * log a second time (batch 5, item 42 part 2). It must give exactly what the
 * second replay gave, and the opt-in must not change anything else in the
 * provenance result. The default call is unchanged (no pasteStamps key).
 */
import { describe, expect, it } from 'vitest'
import { EditSim, schema, S1, S2, S3 } from './helpers/editSim'
import { session, withMalformed, SEEDS } from './b5C2Sessions'
import { missingBase, slowClock } from './helpers/baseFixtures'
import { computeProvenance } from '../src/lib/provenance'
import { pasteOutcomes } from '../src/components/reportEvidence'
import type { ServerEvent } from '../src/lib/api'
import type { ReplaySnapshot } from '../src/lib/replayBase'

function same(snapshots: ReplaySnapshot[], events: ServerEvent[]) {
  const plain = computeProvenance(schema, snapshots, events)
  const stamped = computeProvenance(schema, snapshots, events, { pasteStamps: true })
  expect('pasteStamps' in plain).toBe(false)
  expect(stamped.pasteStamps).toBeInstanceOf(Map)
  const { pasteStamps: _stamps, ...rest } = stamped
  // Everything else is the same result.
  expect(rest.finalDoc.toJSON()).toEqual(plain.finalDoc.toJSON())
  expect(rest.spans).toEqual(plain.spans)
  expect(rest.deletions).toEqual(plain.deletions)
  expect(rest.totals).toEqual(plain.totals)
  expect(rest.liveMetas).toEqual(plain.liveMetas)
  expect(rest.stepsSkipped).toBe(plain.stepsSkipped)
  // The second replay (no pasteStamps) vs the recorded stamps.
  const replayed = pasteOutcomes(schema, snapshots, events, plain)
  const recorded = pasteOutcomes(schema, snapshots, events, stamped)
  expect([...recorded.entries()]).toEqual([...replayed.entries()])
  return replayed
}

describe('paste outcomes from the provenance pass', () => {
  it('random sessions with pastes, moves, drags and undo', { timeout: 180_000 * Math.max(1, SEEDS / 120) }, () => {
    const seen = new Map<string, number>()
    for (let seed = 1; seed <= SEEDS; seed++) {
      const { events } = session(seed, 70)
      for (const o of same([], events).values()) seen.set(o, (seen.get(o) ?? 0) + 1)
    }
    // The sessions do exercise every outcome the second replay decides.
    expect(seen.get('own') ?? 0).toBeGreaterThan(0)
    expect((seen.get('deleted') ?? 0) + (seen.get('gone') ?? 0)).toBeGreaterThan(0)
    expect(seen.get('kept') ?? 0).toBeGreaterThan(0)
  })

  it('malformed events and snapshot bases', { timeout: 120_000 }, () => {
    for (let seed = 300; seed < 330; seed++) {
      const { events } = session(seed, 50)
      same([], withMalformed(events, seed))
    }
    for (const f of [missingBase(), slowClock({ withPeriodic: true }), slowClock({ withPeriodic: false })]) same(f.snapshots, f.events)
  })

  it('the hand-made cases: a cut-and-paste move, a copy, a pasted-then-deleted text', { timeout: 30_000 }, () => {
    const s = new EditSim()
    s.type(S1 + S2)
    const at = s.find('My grandmother')
    s.cut(at, at + S2.length)
    s.sel(1)
    s.paste(S2) // own: a move of typed text
    s.sel(s.end())
    s.paste('OUTSIDE TEXT THAT WILL BE DELETED AGAIN SOON ENOUGH. ')
    s.backspace(10)
    s.selectDelete(30)
    s.type(S3)
    s.paste(S3) // a copy of text already in the document
    const outcomes = same([], s.events)
    expect([...outcomes.values()]).toContain('own')
  })
})
