import { Step } from '@tiptap/pm/transform'
import type { Node as PMNode, Schema } from '@tiptap/pm/model'
import type { ServerEvent } from './api'
import { EMPTY_DOC, resolveReplayBase, type ReplaySnapshot } from './replayBase'

export type { ReplaySnapshot }

export type ReplayResult = {
  doc: PMNode
  /**
   * Position after the last applied step — where the student's cursor would
   * have ended up. Null if no events applied (e.g., before the first event).
   */
  cursorPos: number | null
  /**
   * If the LAST event applied (i.e., events[targetIdx]) was a paste/drop,
   * the [from, to] range of the inserted slice. Used to flash-highlight.
   */
  lastPasteRange: { from: number; to: number } | null
}

function readStepFrom(stepJson: unknown): number | null {
  if (!stepJson || typeof stepJson !== 'object') return null
  const obj = stepJson as Record<string, unknown>
  if (typeof obj.from === 'number') return obj.from
  return null
}

/**
 * Reconstruct the document at a given event index: start from the session's
 * replay base (resolveReplayBase — the same base the report uses), or from the
 * latest snapshot at or before events[targetIdx].ts when that is a safe
 * shortcut, then apply every later event's steps up to and including
 * `targetIdx`.
 *
 * Pass `targetIdx = -1` to get the doc before any events have happened.
 *
 * Returns the reconstructed doc, the cursor position after the last applied
 * step, and a paste-range if the last event was a paste/drop (for flashing).
 */
export function computeDocAt(
  schema: Schema,
  snapshots: ReplaySnapshot[],
  events: ServerEvent[],
  targetIdx: number,
  snapshotContentById?: Map<string, unknown>,
): ReplayResult {
  if (targetIdx < 0) {
    return { doc: schema.nodeFromJSON(EMPTY_DOC), cursorPos: null, lastPasteRange: null }
  }
  const target = events[targetIdx]
  if (!target) return { doc: schema.nodeFromJSON(EMPTY_DOC), cursorPos: null, lastPasteRange: null }

  // The base is the one every replay of this session uses (replayBase.ts).
  // When a snapshot is at or before the first event, the latest snapshot at
  // or before the target is a safe shortcut: snapshots on the events' own
  // clock hold exactly the events before them. Otherwise (no base snapshot,
  // or a cross-clock quiz anchor) a later snapshot may be the anchor sitting
  // between events, so the only shortcuts are snapshots the replay from the
  // chosen base reproduced exactly.
  const base = resolveReplayBase(schema, snapshots, events, snapshotContentById)
  let doc: PMNode = base.doc
  let startIdx = 0
  if (base.fallback) {
    for (const v of base.verified) {
      // keep the target event itself in the replay: it sets the cursor and
      // the paste flash
      if (v.after > targetIdx) break
      doc = v.doc
      startIdx = v.after
    }
  } else {
    let shortcut: ReplaySnapshot | undefined
    for (const s of snapshots) {
      if (s.ts <= target.ts) shortcut = s
      else break
    }
    if (shortcut && shortcut !== base.snapshot) {
      try {
        doc = schema.nodeFromJSON(snapshotContentById?.get(shortcut.id) ?? shortcut.content ?? EMPTY_DOC)
      } catch {
        doc = schema.nodeFromJSON(EMPTY_DOC)
      }
    }
    if (shortcut) {
      startIdx = events.length
      for (let i = 0; i < events.length; i++) {
        if (events[i].ts > shortcut.ts) {
          startIdx = i
          break
        }
      }
    }
  }

  let cursorPos: number | null = null
  let lastPasteRange: ReplayResult['lastPasteRange'] = null

  for (let i = startIdx; i <= targetIdx; i++) {
    const e = events[i]
    if (!Array.isArray(e.steps)) continue
    const beforeDoc = doc
    const beforeSize = doc.content.size
    let appliedAny = false
    let firstFrom: number | null = null
    for (const stepJson of e.steps as unknown[]) {
      if (firstFrom === null) firstFrom = readStepFrom(stepJson)
      try {
        const step = Step.fromJSON(schema, stepJson as Record<string, unknown>)
        const result = step.apply(doc)
        if (result.failed) continue
        if (result.doc) {
          doc = result.doc
          appliedAny = true
        }
      } catch {
        /* skip bad step */
      }
    }
    if (appliedAny) {
      // The cursor lands at the from of the first step plus net size change
      // (insertions push it forward, deletions pull it back).
      const sizeDelta = doc.content.size - beforeSize
      const base = firstFrom ?? 0
      cursorPos = Math.max(0, Math.min(doc.content.size, base + Math.max(0, sizeDelta)))
      if ((e.source === 'paste' || e.source === 'drop') && i === targetIdx && sizeDelta > 0) {
        lastPasteRange = { from: base, to: base + sizeDelta }
      }
    }
    void beforeDoc
  }

  return { doc, cursorPos, lastPasteRange }
}
