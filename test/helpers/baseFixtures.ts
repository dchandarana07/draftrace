/**
 * Sessions whose replay base is NOT a snapshot at or before the first event —
 * the two real ways that happens, plus their combination:
 *
 *  - missingBase: the empty base snapshot never landed, so the earliest
 *    snapshot is a later periodic one (client clock). Replaying every event
 *    onto it would type the text twice.
 *  - slowClock: a quiz attempt on a laptop clock more than a day slow. The
 *    server stamps the template anchor startedAt - 24 h, so it sorts AFTER
 *    every event. Periodic snapshots carry the same slow client clock as the
 *    events, so they sort BEFORE the anchor.
 *
 * Each fixture carries the true document after every event (replayed from
 * the true base), which is what playback and the report must reproduce.
 */
import { Step } from '@tiptap/pm/transform'
import type { Node as PMNode } from '@tiptap/pm/model'
import { EditSim, schema } from './editSim'
import type { ServerEvent } from '../../src/lib/api'
import type { ReplaySnapshot } from '../../src/lib/replay'

export type BaseFixture = {
  snapshots: ReplaySnapshot[]
  events: ServerEvent[]
  /** true document after events[i] */
  truth: PMNode[]
  finalText: string
}

const EMPTY = { type: 'doc', content: [{ type: 'paragraph' }] }
const TEMPLATE = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Q1 ' }] }, { type: 'paragraph' }] }

function truthFrom(base: unknown, events: ServerEvent[]): PMNode[] {
  let doc = schema.nodeFromJSON(base)
  return events.map((e) => {
    for (const st of e.steps as unknown[]) {
      const r = Step.fromJSON(schema, st as Record<string, unknown>).apply(doc)
      if (r.failed || !r.doc) throw new Error('fixture event does not apply to its own base: ' + r.failed)
      doc = r.doc
    }
    return doc
  })
}

const snap = (id: string, ts: number, s: EditSim): ReplaySnapshot => ({ id, ts, content: s.state.doc.toJSON() })

/** Empty base snapshot missing; periodic snapshots mid-way and at the end. */
export function missingBase(): BaseFixture {
  const s = new EditSim()
  s.type('Hello there')
  const mid = snap('p1', s.t + 1, s)
  s.type(' and welcome back.')
  s.wait(1000)
  const end = snap('p2', s.t, s)
  return { snapshots: [mid, end], events: s.events, truth: truthFrom(EMPTY, s.events), finalText: s.text() }
}

/** The serverIntegrity shape: a few events, one snapshot after all of them, no base. */
export function missingBaseSingle(): BaseFixture {
  const s = new EditSim()
  s.type('abZ')
  const end = snap('p1', s.t + 1, s)
  return { snapshots: [end], events: s.events, truth: truthFrom(EMPTY, s.events), finalText: s.text() }
}

/**
 * Same, but the lone snapshot is not an exact copy of the replayed document
 * (a dropped or reordered event, normalised content): no candidate reproduces
 * it, and the replay must still not double the text.
 */
export function missingBaseInexact(): BaseFixture {
  const f = missingBaseSingle()
  const s = new EditSim()
  s.type('abY')
  f.snapshots = [{ id: 'p1', ts: f.snapshots[0].ts, content: s.state.doc.toJSON() }]
  return f
}

/**
 * Slow clock. withPeriodic adds client-clock snapshots; anchorInside puts the
 * anchor's ts between two events (a clock just over a day slow on a session
 * longer than the difference), not after all of them.
 */
export function slowClock(opts: { withPeriodic: boolean; anchorInside?: boolean }): BaseFixture {
  const s = new EditSim(TEMPLATE)
  s.t = 1_000_000
  s.sel(6) // inside the empty second paragraph
  s.type('First part')
  const p1 = snap('p1', s.t + 1, s)
  const gapStart = s.t
  s.wait(60_000)
  s.type(' and the second part.')
  const p2 = snap('p2', s.t + 1, s)
  const anchorTs = opts.anchorInside ? gapStart + 30_000 : 50_000_000
  const anchor: ReplaySnapshot = { id: 'anchor', ts: anchorTs, content: TEMPLATE }
  const snapshots = (opts.withPeriodic ? [p1, p2, anchor] : [anchor]).sort((a, b) => a.ts - b.ts)
  return { snapshots, events: s.events, truth: truthFrom(TEMPLATE, s.events), finalText: s.text() }
}
