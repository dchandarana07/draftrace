/**
 * Per-paragraph writing-process metrics, with citations.
 *
 * Definitions and threshold conventions drawn from peer-reviewed sources:
 *   - Chenoweth & Hayes 2001 — P-burst threshold 2000ms, burst length baselines
 *   - Crossley et al. EDM 2024 — product/process ratio + RF top features
 *     ("Plagiarism Detection Using Keystroke Logs")
 *   - Leijten & Van Waes 2013 — revision distance, P/R-burst separation
 *   - Allen et al. EDM 2016 (ASU) — process variance; keystroke indices
 *     explain 76% of essay-quality variance ("{ENTER}ing the time series {SPACE}")
 *   - Wengelin 2006 — pause locations (within/between word/sentence/paragraph)
 *   - Roeser et al. 2021 — IKI mixture model; per-writer calibration ideal
 *
 * For Phase 2 we use the canonical 2000ms cognitive-pause threshold globally
 * (no per-writer calibration yet).
 */
import { Step, type StepMap } from '@tiptap/pm/transform'
import type { Node as PMNode, Schema } from '@tiptap/pm/model'
import type { ServerEvent, Source } from './api'
import { resolveReplayBase, type ReplaySnapshot } from './replayBase'

const COGNITIVE_PAUSE_MS = 2000
const ACTIVE_GAP_CAP_MS = 30_000

export type ParagraphMetrics = {
  idx: number
  from: number
  to: number
  text: string
  charCount: number
  keystrokeCount: number
  pasteEvents: number
  pasteCharsTotal: number
  pasteRatio: number
  revisionCount: number
  pausesPlanning: number
  ikiMean: number
  productProcessRatio: number
  activeMs: number
  largestSingleInsert: number
  detectionScore: number | null
  hasAttributedSource: boolean
  /** Atypicality bin 0..4. 0 = looks like fluent native typing, 4 = looks pasted/AI-like */
  bin: number
  /** Categorical anomaly badge (large paste landed here). */
  flag: boolean
}

type EventBucket = {
  events: Array<{
    ts: number
    source: string
    delta: number
    pastedTextLen: number | null
    detectionScore: number | null
  }>
}

function readFirstFrom(stepJson: unknown): number | null {
  if (!stepJson || typeof stepJson !== 'object') return null
  const obj = stepJson as Record<string, unknown>
  return typeof obj.from === 'number' ? obj.from : null
}

/**
 * Walk the doc and collect top-level block nodes (paragraphs, headings, lists,
 * blockquotes) — each becomes one entry in the heatmap. Tables/etc. are folded
 * into a single block at the top level.
 */
function collectTopLevelBlocks(doc: PMNode): Array<{ from: number; to: number; text: string }> {
  const blocks: Array<{ from: number; to: number; text: string }> = []
  doc.forEach((node, offset) => {
    const from = offset + 1
    const to = offset + node.nodeSize
    blocks.push({
      from,
      to,
      text: node.textContent,
    })
  })
  return blocks
}

/**
 * Reconstruct the final doc by replaying every event from the latest snapshot
 * (or empty doc) and apply each step. Returns the final doc plus a list of
 * step-maps so the caller can map any position forward to the final.
 */
function replayAll(
  schema: Schema,
  snapshots: ReplaySnapshot[],
  events: ServerEvent[],
): {
  finalDoc: PMNode
  stepMapsByEventIdx: Array<{ start: number; end: number }>
  allStepMaps: StepMap[]
} {
  // Start from the base snapshot (the one before the first event), so every
  // event replays forward and all position-mapping data is captured. When no
  // snapshot is that old, the base is chosen the same way the report and
  // playback choose it (replayBase.ts): empty document vs quiz anchor.
  let doc: PMNode = resolveReplayBase(schema, snapshots, events).doc

  const allStepMaps: StepMap[] = []
  const stepMapsByEventIdx: Array<{ start: number; end: number }> = events.map(() => ({
    start: 0,
    end: 0,
  }))

  for (let i = 0; i < events.length; i++) {
    const e = events[i]
    const start = allStepMaps.length
    if (Array.isArray(e.steps)) {
      for (const stepJson of e.steps as unknown[]) {
        try {
          const step = Step.fromJSON(schema, stepJson as Record<string, unknown>)
          const result = step.apply(doc)
          if (!result.failed && result.doc) {
            doc = result.doc
            allStepMaps.push(step.getMap())
          }
        } catch {
          /* skip bad step */
        }
      }
    }
    stepMapsByEventIdx[i] = { start, end: allStepMaps.length }
  }

  return { finalDoc: doc, stepMapsByEventIdx, allStepMaps }
}

/**
 * Atypicality bin from research-grounded signals:
 *   bin grows with pasteRatio (Crossley top feature),
 *   shrinks with revisionCount and pausesPlanning (Allen, Crossley).
 *   Attributed sources clamp the bin to <=1 — attribution downgrades severity
 *   per the "don't punish honesty" principle (Kritik / Cornell / NIU).
 */
function binAtypicality(m: Omit<ParagraphMetrics, 'bin' | 'flag'>): number {
  // Unmeasurable: paragraph predates our event log (snapshot-only) or doc-load
  // emits one bulk insert with no companion keystrokes. Stay silent.
  const totalEvents = m.keystrokeCount + m.pasteEvents
  if (totalEvents === 0) return 0
  if (m.pasteEvents === 0 && m.keystrokeCount <= 3 && m.charCount > 100) return 0

  let score = 0

  // Paste evidence is the load-bearing signal. Without it, fast confident
  // typists look like transcribers (Stanford / MIT Sloan false-positive
  // findings). We only allow bins >= 2 when paste signal is present.
  if (m.pasteRatio > 0.6) score += 4
  else if (m.pasteRatio > 0.3) score += 2
  else if (m.pasteRatio > 0.05) score += 1

  // High-confidence Sapling detection on a paste lives in this paragraph.
  if (m.detectionScore != null && m.detectionScore > 0.85) score += 2

  // Process-pattern signal acts as a tie-breaker only — and only for
  // substantial paragraphs.
  if (m.charCount > 300 && m.revisionCount === 0 && m.pausesPlanning === 0) {
    score += 1
  }

  // Attribution always downgrades to "noticed but not concerning" — the
  // "don't punish honesty" principle (Kritik / Cornell / NIU).
  if (m.hasAttributedSource) {
    score = Math.min(score, 1)
  }

  if (score >= 6) return 4
  if (score >= 4) return 3
  if (score >= 2) return 2
  if (score >= 1) return 1
  return 0
}

/** A step map's changed span in old positions, and its total size change. */
type MapExtent = { first: number; last: number; shift: number }

function extentOf(map: StepMap): MapExtent | null {
  let first = Infinity
  let last = -Infinity
  let shift = 0
  map.forEach((oldStart, oldEnd, newStart, newEnd) => {
    if (oldStart < first) first = oldStart
    if (oldEnd > last) last = oldEnd
    shift += (newEnd - newStart) - (oldEnd - oldStart)
  })
  return first === Infinity ? null : { first, last, shift }
}

/**
 * min{ p integer : map.map(p) >= t }. A step map's map() is non-decreasing
 * in p (left of its first changed range it is the identity, right of its
 * last one a constant shift, and inside each range it jumps forward), so
 * the answer is exact, found with map() itself. `mapLast` = map.map(x.last).
 */
function pullThreshold(map: StepMap, x: MapExtent, mapLast: number, t: number): number {
  if (t <= x.first) return t
  if (mapLast < t) return Math.max(x.last + 1, t - x.shift)
  // map(first - 1) = first - 1 < t, map(last) >= t: binary search between.
  let lo = x.first
  let hi = x.last
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2)
    if (map.map(mid) >= t) hi = mid
    else lo = mid + 1
  }
  return lo
}

/**
 * The final-document paragraph of each event's first-step position, mapped
 * forward through every step after the event's own (-1: outside every
 * paragraph). The same answer as mapping each position through all later
 * step maps, without that event x step loop: walking the log backwards,
 * each paragraph boundary is pulled back through one step map at a time, as
 * the smallest position at that moment that lands at or past it. Positions
 * that are not whole numbers (a malformed step) are mapped forward directly.
 */
function blockOfEvents(
  events: ServerEvent[],
  ranges: Array<{ start: number; end: number }>,
  maps: StepMap[],
  blocks: Array<{ from: number; to: number }>,
): number[] {
  // An event lands in paragraph b when its final position is in
  // [from_b, to_b]; the paragraphs tile [from_0, to_last] (to_b + 1 is
  // from_{b+1}). thresholds[k] = smallest position, at the current step,
  // whose final position is >= bounds[k].
  const B = blocks.length
  const out = new Array<number>(events.length).fill(-1)
  const firstFromOf = (e: ServerEvent): number =>
    Array.isArray(e.steps) && e.steps.length > 0 ? (readFirstFrom(e.steps[0]) ?? 0) : 0
  // The direct way: map forward through every later step, find the paragraph.
  const direct = (idx: number, firstFrom: number) => {
    let pos = firstFrom
    for (let i = ranges[idx].end; i < maps.length; i++) pos = maps[i].map(pos)
    for (let b = 0; b < B; b++) {
      if (pos >= blocks[b].from && pos <= blocks[b].to) { out[idx] = b; return }
    }
  }
  const extents = maps.map(extentOf)
  // A malformed step can apply with a fractional position, and the search
  // below is over whole positions: such a record is mapped the direct way.
  if (extents.some((x) => x != null && !(Number.isSafeInteger(x.first) && Number.isSafeInteger(x.last)))) {
    for (let idx = 0; idx < events.length; idx++) direct(idx, firstFromOf(events[idx]))
    return out
  }
  // An event lands in paragraph b when its final position is in
  // [from_b, to_b]; the paragraphs tile [from_0, to_last] (to_b + 1 is
  // from_{b+1}). thresholds[k] = smallest position, at the current step,
  // whose final position is >= bounds[k].
  const thresholds = [...blocks.map((b) => b.from), blocks[B - 1].to + 1]
  let at = maps.length
  for (let idx = events.length - 1; idx >= 0; idx--) {
    const end = ranges[idx].end
    while (at > end) {
      at -= 1
      const x = extents[at]
      if (!x) continue // changes no position
      // Thresholds are non-decreasing: the ones at or before the change stay.
      let k = 0
      while (k < thresholds.length && thresholds[k] <= x.first) k++
      if (k === thresholds.length) continue
      const map = maps[at]
      const mapLast = map.map(x.last)
      for (; k < thresholds.length; k++) thresholds[k] = pullThreshold(map, x, mapLast, thresholds[k])
    }
    const firstFrom = firstFromOf(events[idx])
    if (!Number.isSafeInteger(firstFrom)) { direct(idx, firstFrom); continue }
    if (firstFrom >= thresholds[B]) continue // past the last paragraph
    // Number of paragraph starts at or before the final position, minus one.
    let lo = 0
    let hi = B
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (thresholds[mid] <= firstFrom) lo = mid + 1
      else hi = mid
    }
    out[idx] = lo - 1
  }
  return out
}

export function computeParagraphMetrics(
  schema: Schema,
  snapshots: ReplaySnapshot[],
  events: ServerEvent[],
  sources: Source[] = [],
): ParagraphMetrics[] {
  if (events.length === 0) return []

  const { finalDoc, stepMapsByEventIdx, allStepMaps } = replayAll(schema, snapshots, events)
  const blocks = collectTopLevelBlocks(finalDoc)
  if (blocks.length === 0) return []

  // Which paragraph each event's first-step position ends up in, once every
  // step-map AFTER the event's own steps has moved it (the event's own steps
  // shouldn't move its own from-position). -1: outside any paragraph.
  const eventBlock = blockOfEvents(events, stepMapsByEventIdx, allStepMaps, blocks)

  // Bucket events by which paragraph contains their final position.
  const buckets: EventBucket[] = blocks.map(() => ({ events: [] }))
  for (let i = 0; i < events.length; i++) {
    const e = events[i]
    // A change the student's device could not upload (contract C5): it has
    // no steps and no time of its own in this paragraph's writing.
    if (typeof e.source === 'string' && e.source.startsWith('set_aside')) continue
    const blockIdx = eventBlock[i]
    if (blockIdx < 0) {
      // Position fell outside any paragraph (likely doc start/end). Skip.
      continue
    }
    buckets[blockIdx].events.push({
      ts: e.ts,
      source: e.source,
      delta: e.delta,
      pastedTextLen: (e.pastedTextLen as number | null | undefined) ?? null,
      detectionScore: (e.detectionScore as number | null | undefined) ?? null,
    })
  }

  // Compute metrics for each paragraph.
  return blocks.map((b, idx) => {
    const bucket = buckets[idx]
    const evs = bucket.events
    // Sort within bucket by ts for IKI computation (events arrive sorted globally but
    // mapping can move them; resort defensively).
    evs.sort((a, b2) => a.ts - b2.ts)

    let keystrokeCount = 0
    let pasteEvents = 0
    let pasteCharsTotal = 0
    let revisionCount = 0
    let pausesPlanning = 0
    let activeMs = 0
    let largestSingleInsert = 0
    let detectionScore: number | null = null
    const ikis: number[] = []
    let prevTs: number | null = null

    for (const e of evs) {
      const iki = prevTs != null ? e.ts - prevTs : null
      prevTs = e.ts
      if (iki != null) {
        ikis.push(iki)
        if (iki < ACTIVE_GAP_CAP_MS) activeMs += iki
      }
      if (e.source === 'input') {
        keystrokeCount += 1
        if (iki != null && iki >= COGNITIVE_PAUSE_MS) pausesPlanning += 1
        if (e.delta < 0) revisionCount += 1
      } else if (e.source === 'paste' || e.source === 'drop') {
        pasteEvents += 1
        const n = e.pastedTextLen ?? Math.max(0, e.delta)
        pasteCharsTotal += n
        if (n > largestSingleInsert) largestSingleInsert = n
        if (e.detectionScore != null) {
          detectionScore = detectionScore == null ? e.detectionScore : Math.max(detectionScore, e.detectionScore)
        }
      } else if (e.source === 'history') {
        // History undoes count toward revisions.
        revisionCount += 1
      }
      if (e.delta > largestSingleInsert) largestSingleInsert = Math.max(largestSingleInsert, e.delta)
    }

    const charCount = b.text.length
    const pasteRatio = charCount > 0 ? Math.min(1, pasteCharsTotal / charCount) : 0
    const ikiMean = ikis.length > 0 ? ikis.reduce((s, v) => s + v, 0) / ikis.length : 0
    const productProcessRatio =
      keystrokeCount > 0 ? Math.min(1, charCount / keystrokeCount) : 0

    // Did the student attribute a source whose paste fell in this paragraph?
    const hasAttributedSource = sources.some((s) => {
      if (s.pasteTs == null) return false
      return evs.some((e) => e.source === 'paste' && Math.abs(e.ts - s.pasteTs!) < 100)
    })

    const base: Omit<ParagraphMetrics, 'bin' | 'flag'> = {
      idx,
      from: b.from,
      to: b.to,
      text: b.text,
      charCount,
      keystrokeCount,
      pasteEvents,
      pasteCharsTotal,
      pasteRatio,
      revisionCount,
      pausesPlanning,
      ikiMean,
      productProcessRatio,
      activeMs,
      largestSingleInsert,
      detectionScore,
      hasAttributedSource,
    }
    return {
      ...base,
      bin: binAtypicality(base),
      flag: pasteEvents > 0 && pasteCharsTotal >= 200,
    }
  })
}
