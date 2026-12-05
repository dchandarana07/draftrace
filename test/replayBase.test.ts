/**
 * Playback (computeDocAt) and paragraph metrics must start from the document
 * the student actually started from when no snapshot precedes the events:
 * not a later periodic snapshot (text doubles), and not an empty document
 * when the quiz template anchor was stamped after the events by a slow clock.
 */
import { describe, expect, it } from 'vitest'
import { schema } from './helpers/editSim'
import { missingBase, missingBaseInexact, missingBaseSingle, slowClock, type BaseFixture } from './helpers/baseFixtures'
import { computeDocAt } from '../src/lib/replay'
import { computeParagraphMetrics } from '../src/lib/paragraphMetrics'
import { resolveReplayBase } from '../src/lib/replayBase'

const cases: Array<[string, () => BaseFixture]> = [
  ['missing empty base, periodic snapshots later (doubling)', missingBase],
  ['missing empty base, one snapshot after every event (doubling)', missingBaseSingle],
  ['missing empty base, the one later snapshot is not an exact copy (doubling)', missingBaseInexact],
  ['slow clock, template anchor only', () => slowClock({ withPeriodic: false })],
  ['slow clock, anchor plus client-clock periodic snapshots', () => slowClock({ withPeriodic: true })],
  ['slow clock, anchor stamped between two events', () => slowClock({ withPeriodic: true, anchorInside: true })],
]

describe('computeDocAt replays from the true base', () => {
  it.each(cases)('%s: every playhead position is the true document', (_name, make) => {
    const f = make()
    for (let i = 0; i < f.events.length; i++) {
      const got = computeDocAt(schema, f.snapshots, f.events, i).doc
      expect(got.textContent, `event ${i}`).toBe(f.truth[i].textContent)
      expect(got.eq(f.truth[i]), `event ${i}`).toBe(true)
    }
  })
})

describe('paragraph metrics replay from the true base', () => {
  it.each(cases)('%s: blocks are the true final document', (_name, make) => {
    const f = make()
    const blocks = computeParagraphMetrics(schema, f.snapshots, f.events)
    expect(blocks.map((b) => b.text).join('')).toBe(f.finalText)
  })
})

describe('the base choice is memoized for scrubbing', () => {
  it('returns the same choice for the same arrays and recomputes after an append', () => {
    const f = missingBase()
    const a = resolveReplayBase(schema, f.snapshots, f.events)
    expect(a.snapshot).toBeNull()
    expect(resolveReplayBase(schema, f.snapshots, f.events)).toBe(a)
    f.snapshots.unshift({ id: 'base', ts: 0, content: { type: 'doc', content: [{ type: 'paragraph' }] } })
    const b = resolveReplayBase(schema, f.snapshots, f.events)
    expect(b).not.toBe(a)
    expect(b.snapshot?.id).toBe('base')
    expect(b.fallback).toBe(false)
  })
})
