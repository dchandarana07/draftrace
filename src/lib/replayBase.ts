/**
 * The one place that decides which document a replay starts from. Playback
 * (replay.ts computeDocAt), the report and the Time Flow painter
 * (provenance.ts) and paragraph metrics (paragraphMetrics.ts) all call this, so
 * they can never disagree about the base.
 *
 * Normal case: the latest snapshot at or before the first event (the empty
 * base snapshot a session stores when it opens, or the quiz template anchor).
 *
 * When no snapshot is that old there are two real causes, which need opposite
 * answers:
 *
 *  - The empty base snapshot is missing and the earliest snapshot is a later
 *    periodic one. Every event is already inside it, so replaying them onto it
 *    types the text twice — the base is the EMPTY document.
 *  - A quiz attempt on a client clock more than a day slow. The server stamps
 *    the template anchor startedAt - 24 h, so it sorts after the events (and
 *    after or between any periodic snapshots, which carry the client clock).
 *    Replaying onto EMPTY fails every step — the base is the anchor.
 *
 * So each candidate base is replayed with plain Step.apply and judged by the
 * evidence: how many OTHER snapshots it reproduces exactly at their own ts (a
 * periodic snapshot is the document after every event at or before it), then
 * how few steps fail. A mismatch is not held against a candidate, since the
 * cross-clock anchor never matches anything. A tie goes to the empty document.
 *
 * Snapshots and events are expected in ts order, as every caller loads them.
 */
import { Step } from '@tiptap/pm/transform'
import type { Node as PMNode, Schema } from '@tiptap/pm/model'
import type { ServerEvent } from './api'

export type ReplaySnapshot = { id: string; ts: number; content: unknown }

export const EMPTY_DOC = { type: 'doc', content: [{ type: 'paragraph' }] }

export type ReplayBase = {
  /** the snapshot replay starts from; null = the empty document */
  snapshot: ReplaySnapshot | null
  /** the base document (the empty document if the snapshot does not parse) */
  doc: PMNode
  /**
   * True when no snapshot was at or before the first event. Then every event
   * replays onto the base, and no later snapshot may be used as a shortcut
   * (one of them can be a cross-clock anchor that sits between events).
   */
  fallback: boolean
  /**
   * Fallback only: snapshots the replay from this base reproduced exactly,
   * each with how many events (in order) it already holds. Playback may start
   * from one of these instead of replaying from the base. Ascending by
   * `after`; empty when not in fallback.
   */
  verified: Array<{ snapshot: ReplaySnapshot; doc: PMNode; after: number }>
}

/** Bound on the extra candidates replayed when neither default matched. */
const MAX_WIDENED_CANDIDATES = 16

function parseDoc(schema: Schema, content: unknown): PMNode | null {
  try {
    return schema.nodeFromJSON(content ?? EMPTY_DOC)
  } catch {
    return null
  }
}

type Score = { matches: number; failed: number; matched: Array<{ si: number; after: number }> }

function chooseFallback(
  schema: Schema,
  snapshots: ReplaySnapshot[],
  events: ServerEvent[],
  contentOf: (s: ReplaySnapshot) => unknown,
): Omit<ReplayBase, 'fallback'> {
  const empty = schema.nodeFromJSON(EMPTY_DOC)

  // Parse every event's steps once; candidates share them.
  const parsed: (Step | null)[][] = events.map((e) =>
    Array.isArray(e.steps)
      ? (e.steps as unknown[]).map((json) => {
          try {
            return Step.fromJSON(schema, json as Record<string, unknown>)
          } catch {
            return null
          }
        })
      : [],
  )

  // Checkpoint k = how many events (in order) are at or before the snapshot.
  const docs = snapshots.map((s) => parseDoc(schema, contentOf(s)))
  const checkpointAt: number[] = []
  {
    let k = 0
    for (const s of snapshots) {
      while (k < events.length && events[k].ts <= s.ts) k++
      checkpointAt.push(k)
    }
  }
  const byPrefix = new Map<number, number[]>()
  snapshots.forEach((_s, si) => {
    if (!docs[si]) return
    const k = checkpointAt[si]
    const list = byPrefix.get(k)
    if (list) list.push(si)
    else byPrefix.set(k, [si])
  })

  const evaluate = (start: PMNode, self: number): Score => {
    let doc = start
    let failed = 0
    const matched: Score['matched'] = []
    const check = (k: number) => {
      for (const si of byPrefix.get(k) ?? []) if (si !== self && doc.eq(docs[si]!)) matched.push({ si, after: k })
    }
    for (let i = 0; i < events.length; i++) {
      check(i)
      for (const step of parsed[i]) {
        if (!step) {
          failed++
          continue
        }
        try {
          const r = step.apply(doc)
          if (r.failed || !r.doc) failed++
          else doc = r.doc
        } catch {
          failed++
        }
      }
    }
    check(events.length)
    return { matches: matched.length, failed, matched }
  }

  type Cand = { snapshot: ReplaySnapshot | null; doc: PMNode; score: Score }
  const better = (a: Cand, b: Cand) =>
    a.score.matches !== b.score.matches ? a.score.matches > b.score.matches : a.score.failed < b.score.failed

  // A tie goes to the empty document. Its positions start at 0-2, so every
  // step applying cleanly to it is strong evidence it is the base; steps
  // applying cleanly to a larger snapshot are weak evidence (inserts land
  // almost anywhere, which is exactly how the doubling went unnoticed).
  const none: Cand = { snapshot: null, doc: empty, score: evaluate(empty, -1) }
  const first: Cand = { snapshot: snapshots[0], doc: docs[0] ?? empty, score: evaluate(docs[0] ?? empty, 0) }
  let best = better(first, none) ? first : none
  const result = (c: Cand): Omit<ReplayBase, 'fallback'> => ({
    snapshot: c.snapshot,
    doc: c.doc,
    verified: c.score.matched.map(({ si, after }) => ({ snapshot: snapshots[si], doc: docs[si]!, after })),
  })
  if (best.score.matches > 0) return result(best)

  // Neither default reproduces any snapshot: look for the cross-clock anchor
  // among the rest. A true base predicts each periodic snapshot's size from
  // the steps alone (base size + net size change of the events before it), so
  // only snapshots that pass that test for some other snapshot are replayed.
  const netChange: number[] = [0]
  for (const steps of parsed) {
    let d = 0
    for (const st of steps) {
      if (!st) continue
      st.getMap().forEach((oldStart, oldEnd, newStart, newEnd) => {
        d += newEnd - newStart - (oldEnd - oldStart)
      })
    }
    netChange.push(netChange[netChange.length - 1] + d)
  }
  const predictsAnother = (si: number) => {
    const size = docs[si]!.content.size
    for (let pj = 0; pj < snapshots.length; pj++) {
      if (pj === si || !docs[pj]) continue
      if (size + netChange[checkpointAt[pj]] === docs[pj]!.content.size) return true
    }
    return false
  }
  let tried = 0
  for (let si = snapshots.length - 1; si >= 1 && tried < MAX_WIDENED_CANDIDATES; si--) {
    if (!docs[si] || !predictsAnother(si)) continue
    tried++
    const cand: Cand = { snapshot: snapshots[si], doc: docs[si]!, score: evaluate(docs[si]!, si) }
    if (better(cand, best)) best = cand
  }
  return result(best)
}

type MemoEntry = {
  schema: Schema
  snapshots: ReplaySnapshot[]
  snapshotsLength: number
  eventsLength: number
  contentById: Map<string, unknown> | undefined
  result: ReplayBase
}
const memo = new WeakMap<ServerEvent[], MemoEntry[]>()

/**
 * The base a replay of `events` starts from. Memoized on the arrays' identity
 * (and lengths, so an in-place append recomputes): playback calls this once
 * per scrub position and the painter once per backward seek.
 */
export function resolveReplayBase(
  schema: Schema,
  snapshots: ReplaySnapshot[],
  events: ServerEvent[],
  contentById?: Map<string, unknown>,
): ReplayBase {
  const entries = memo.get(events)
  const hit = entries?.find(
    (m) =>
      m.schema === schema &&
      m.snapshots === snapshots &&
      m.contentById === contentById &&
      m.snapshotsLength === snapshots.length &&
      m.eventsLength === events.length,
  )
  if (hit) return hit.result

  const result = computeBase(schema, snapshots, events, contentById)
  const entry: MemoEntry = {
    schema,
    snapshots,
    snapshotsLength: snapshots.length,
    eventsLength: events.length,
    contentById,
    result,
  }
  // Keep only the newest few per events array (stale lengths never hit again).
  memo.set(events, [entry, ...(entries ?? []).filter((m) => m.snapshots !== snapshots || m.schema !== schema || m.contentById !== contentById)].slice(0, 4))
  return result
}

function computeBase(
  schema: Schema,
  snapshots: ReplaySnapshot[],
  events: ServerEvent[],
  contentById?: Map<string, unknown>,
): ReplayBase {
  const contentOf = (s: ReplaySnapshot) => contentById?.get(s.id) ?? s.content
  const empty = () => schema.nodeFromJSON(EMPTY_DOC)
  const first = events[0]
  if (!first || snapshots.length === 0) return { snapshot: null, doc: empty(), fallback: false, verified: [] }

  let base: ReplaySnapshot | undefined
  for (const s of snapshots) {
    if (s.ts <= first.ts) base = s
    else break
  }
  if (base) return { snapshot: base, doc: parseDoc(schema, contentOf(base)) ?? empty(), fallback: false, verified: [] }

  const chosen = chooseFallback(schema, snapshots, events, contentOf)
  return { ...chosen, fallback: true }
}
