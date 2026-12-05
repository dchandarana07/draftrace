/**
 * computeParagraphMetrics maps each event's position to its final paragraph
 * without the old event x step loop (batch 5, item 42). The output must be
 * the same, field for field, as the function it replaced (a frozen copy in
 * b5C2LegacyParagraphMetrics.ts) on: random multi-paragraph sessions
 * (Enter splits, joins, cross-paragraph cuts and pastes, drags, select-all
 * replaces, block wraps and type changes, undo / redo), malformed events
 * (steps that fail, fractional or huge positions, events without steps),
 * and the replay-base fixtures (missing base, slow quiz clock).
 */
import { describe, expect, it } from 'vitest'
import { EditSim, schema } from './helpers/editSim'
import { session, withMalformed, SEEDS, WORDS } from './b5C2Sessions'
import { missingBase, missingBaseInexact, missingBaseSingle, slowClock } from './helpers/baseFixtures'
import { computeParagraphMetrics } from '../src/lib/paragraphMetrics'
import { computeParagraphMetrics as legacy } from './b5C2LegacyParagraphMetrics'
import type { ServerEvent, Source } from '../src/lib/api'
import type { ReplaySnapshot } from '../src/lib/replayBase'

function same(snapshots: ReplaySnapshot[], events: ServerEvent[], sources: Source[] = []) {
  const now = computeParagraphMetrics(schema, snapshots, events, sources)
  const before = legacy(schema, snapshots, events, sources)
  expect(now).toEqual(before)
  return now
}

describe('paragraph metrics: same output as the event x step version', () => {
  it('random multi-paragraph sessions', { timeout: 120_000 * Math.max(1, SEEDS / 120) }, () => {
    let paragraphs = 0
    let bucketed = 0
    for (let seed = 1; seed <= SEEDS; seed++) {
      const { events, sources } = session(seed, 70)
      const rows = same([], events, sources)
      paragraphs += rows.length
      bucketed += rows.reduce((n, p) => n + p.keystrokeCount + p.pasteEvents, 0)
    }
    // The generator does produce multi-paragraph documents with events in them.
    expect(paragraphs).toBeGreaterThan(400)
    expect(bucketed).toBeGreaterThan(5_000)
  })

  it('sessions with malformed and step-less events', { timeout: 120_000 * Math.max(1, SEEDS / 120) }, () => {
    for (let seed = 500; seed < 500 + SEEDS / 2; seed++) {
      const { events, sources } = session(seed, 50)
      same([], withMalformed(events, seed), sources)
    }
  })

  it('a session that starts from a stored document (snapshot base)', { timeout: 60_000 }, () => {
    const sim = new EditSim()
    sim.type(WORDS.slice(0, 6).join(' ') + '\n' + WORDS.slice(6, 12).join(' '))
    const base = sim.state.doc.toJSON()
    for (let seed = 900; seed < 920; seed++) {
      // Recorded against that base: the replay starts from the snapshot.
      const good = session(seed, 40, base)
      same([{ id: 'b', ts: good.events[0].ts - 10, content: base } as ReplaySnapshot], good.events, good.sources)
      // Recorded against an empty document: on this base many steps fail or
      // land elsewhere, as in a bad record.
      const bad = session(seed, 40)
      same([{ id: 'b', ts: bad.events[0].ts - 10, content: base } as ReplaySnapshot], bad.events)
    }
  })

  it('replay-base fixtures (missing base, slow quiz clock)', { timeout: 30_000 }, () => {
    for (const f of [missingBase(), missingBaseSingle(), missingBaseInexact(), slowClock({ withPeriodic: true }), slowClock({ withPeriodic: false }), slowClock({ withPeriodic: true, anchorInside: true })]) {
      same(f.snapshots, f.events)
    }
  })

  it('ignores set-aside markers (contract C5) and otherwise matches', { timeout: 30_000 }, () => {
    const { events } = session(42, 40)
    const marker = { id: 777_777, sessionId: 's', ts: events[5].ts + 1, clientSeq: 0, source: 'set_aside:too_large', delta: 0, steps: [] } as unknown as ServerEvent
    const withMarker = [...events.slice(0, 6), marker, ...events.slice(6)]
    // The marker changes nothing in any paragraph's numbers.
    expect(computeParagraphMetrics(schema, [], withMarker)).toEqual(legacy(schema, [], events))
  })
})
