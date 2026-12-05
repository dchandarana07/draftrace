/** Replay-based observations, not an authorship/copying classifier.
 * Counts changed text, never net nodeSize deltas. No text leaves this module.
 */
import { Step } from '@tiptap/pm/transform'
import type { Node as PMNode, Schema } from '@tiptap/pm/model'
import type { ServerEvent } from './api'
import { hasSequenceRegression } from './typingCadence'
import { isSetAsideMarker } from './sessionMetrics'

export const WRITING_PROCESS_VERSION = 'revision-observations-v1'
const DELETE_RUN_GAP_MS = 2000
const PAUSE_MS = 2000
const BREAK_MS = 180000
export type RevisionScope = 'single_character' | 'single_fragment' | 'multiword' | 'paragraph_boundary' | 'multiple_regions'
export type RevisionObservation = {
  firstTs: number
  lastTs: number
  transactions: number
  removedChars: number
  insertedChars: number
  scope: RevisionScope
  kind: 'deletion_run' | 'replacement'
  /** A return to an earlier position relative to the preceding input endpoint. */
  earlierText: boolean
}
export type WritingProcess = {
  version: typeof WRITING_PROCESS_VERSION
  status: 'observed' | 'partial' | 'unavailable'
  coverage: { events: number; replayedEvents: number; inputEvents: number; replayedInputEvents: number; failedEventIndex: number | null }
  reason?: 'invalid_timestamps' | 'multiple_sessions' | 'noncausal_order' | 'invalid_initial_document' | 'replay_failed' | 'no_input' | 'final_document_mismatch'
  insertedChars: number
  removedChars: number
  replacementTransactions: number
  historyTransactions: number
  revisions: Record<RevisionScope, number>
  revisionEpisodes: number
  earlierTextEpisodes: number
  pauses: { count: number; beforeWord: number; withinWord: number; beforeSentence: number; beforeParagraph: number }
  /** Bounded examples contain counts and times, not student text. */
  examples: RevisionObservation[]
}

function scopeOf(text: string): RevisionScope {
  if (text.includes('\n')) return 'paragraph_boundary'
  if (/\S\s+\S/u.test(text)) return 'multiword'
  if ([...text].length === 1) return 'single_character'
  return 'single_fragment'
}

/** Events must be in their recorded causal order. initialDoc is the document
 * immediately BEFORE the first event; never pass a later snapshot here.
 * A failed event invalidates later positional observations, so stop there.
 */
export function computeWritingProcess(schema: Schema, all: ServerEvent[], opts?: { initialDoc?: unknown; finalDoc?: unknown }): WritingProcess {
  // Set-aside markers (a change that could not be uploaded) are not writing.
  const events = all.filter((e) => !isSetAsideMarker(e))
  const result: WritingProcess = {
    version: WRITING_PROCESS_VERSION, status: 'unavailable',
    coverage: { events: events.length, replayedEvents: 0, inputEvents: events.filter(e => e.source === 'input').length, replayedInputEvents: 0, failedEventIndex: null },
    insertedChars: 0, removedChars: 0, replacementTransactions: 0, historyTransactions: 0,
    revisions: { single_character: 0, single_fragment: 0, multiword: 0, paragraph_boundary: 0, multiple_regions: 0 },
    revisionEpisodes: 0, earlierTextEpisodes: 0,
    pauses: { count: 0, beforeWord: 0, withinWord: 0, beforeSentence: 0, beforeParagraph: 0 }, examples: [],
  }
  if (events.some(e => !Number.isFinite(e.ts))) { result.reason = 'invalid_timestamps'; return result }
  if (new Set(events.map(e => e.sessionId)).size > 1) { result.reason = 'multiple_sessions'; return result }
  if (events.some((e, i) => i > 0 && e.ts < events[i - 1].ts)) { result.reason = 'noncausal_order'; return result }
  // Sequence numbers order events only within one tab (a reload draws a new
  // random base), so a lower number after a reload is not a contradiction.
  if (hasSequenceRegression(events)) { result.reason = 'noncausal_order'; return result }
  let doc: PMNode
  try { doc = schema.nodeFromJSON(opts?.initialDoc ?? { type: 'doc', content: [{ type: 'paragraph' }] }); doc.check() }
  catch { result.reason = 'invalid_initial_document'; return result }
  let previousInput: { ts: number; endpoint: number } | null = null
  let pending: { observation: RevisionObservation; text: string; from: number } | null = null
  const flush = () => {
    if (!pending) return
    const observation = { ...pending.observation, scope: pending.observation.scope === 'multiple_regions' ? 'multiple_regions' : scopeOf(pending.text) }
    result.revisions[observation.scope]++
    result.revisionEpisodes++
    result.earlierTextEpisodes += Number(observation.earlierText)
    if (result.examples.length < 12) result.examples.push(observation)
    pending = null
  }
  for (let i = 0; i < events.length; i++) {
    const e = events[i]
    // Attention markers have no document effects but break pause/run continuity.
    if ((e.source === 'blur' || e.source === 'focus') && Array.isArray(e.steps) && e.steps.length === 0) {
      flush(); previousInput = null; result.coverage.replayedEvents++; continue
    }
    const before = doc
    const changes: Array<{ from: number; to: number; end: number; removed: string; inserted: string }> = []
    let failed = !Array.isArray(e.steps)
    try {
      for (const raw of Array.isArray(e.steps) ? e.steps : []) {
        const step = Step.fromJSON(schema, raw)
        const applied = step.apply(doc)
        if (applied.failed || !applied.doc) { failed = true; break }
        const next = applied.doc
        step.getMap().forEach((from, to, start, end) => {
          const removed = doc.textBetween(from, to, '\n')
          const inserted = next.textBetween(start, end, '\n')
          // Formatting-only replacements do not represent textual revision.
          if (removed !== inserted) changes.push({ from, to, end, removed, inserted })
        })
        doc = next
      }
    } catch { failed = true }
    // No steps with a nonzero delta cannot reconstruct a real document edit.
    if (Array.isArray(e.steps) && !e.steps.length && e.delta !== 0) failed = true
    if (failed) {
      doc = before; flush(); result.reason = 'replay_failed'; result.coverage.failedEventIndex = i; break
    }
    result.coverage.replayedEvents++
    if (e.source !== 'input') {
      flush(); previousInput = null
      if (e.source === 'history') result.historyTransactions++
      continue
    }
    result.coverage.replayedInputEvents++
    const removed = changes.map(c => c.removed).filter(Boolean).join('\n')
    const inserted = changes.map(c => c.inserted).join('')
    result.insertedChars += changes.reduce((n, c) => n + [...c.inserted].length, 0)
    result.removedChars += changes.reduce((n, c) => n + [...c.removed].length, 0)
    const first = changes[0]
    if (first && previousInput) {
      const gap = e.ts - previousInput.ts
      if (gap >= PAUSE_MS && gap < BREAK_MS) {
        const position = before.resolve(first.from)
        const left = before.textBetween(Math.max(position.start(), first.from - 128), first.from, '\n')
        const key = position.parentOffset === 0 ? 'beforeParagraph' : /[.!?]["')\]]*\s*$/u.test(left) ? 'beforeSentence' : /\s$/u.test(left) ? 'beforeWord' : 'withinWord'
        result.pauses.count++; result.pauses[key]++
      }
    }
    const earlierText = Boolean(first && previousInput && first.to < previousInput.endpoint)
    if (removed) {
      const isReplacement = inserted.length > 0
      if (isReplacement) result.replacementTransactions++
      const contiguous = pending && !isReplacement && changes.length === 1 && pending.observation.kind === 'deletion_run' && e.ts - pending.observation.lastTs <= DELETE_RUN_GAP_MS && (first.to === pending.from || first.from === pending.from)
      if (contiguous && pending) {
        pending.text = first.to === pending.from ? removed + pending.text : pending.text + removed
        pending.from = first.from
        pending.observation.lastTs = e.ts
        pending.observation.transactions++
        pending.observation.removedChars += [...removed].length
      } else {
        flush()
        pending = { text: removed, from: first.from, observation: {
          firstTs: e.ts, lastTs: e.ts, transactions: 1, removedChars: changes.reduce((n,c) => n + [...c.removed].length, 0),
          insertedChars: [...inserted].length, scope: changes.filter(c => c.removed).length > 1 ? 'multiple_regions' : scopeOf(removed), kind: isReplacement ? 'replacement' : 'deletion_run', earlierText,
        } }
        // Multiple mapped spans are separate regions, not a contiguous run.
        if (isReplacement || changes.length !== 1) flush()
      }
    } else flush()
    previousInput = first ? { ts: e.ts, endpoint: changes[changes.length - 1].end } : null
  }
  flush()
  result.status = result.coverage.replayedInputEvents ? (result.reason ? 'partial' : 'observed') : 'unavailable'
  if (!result.reason && !result.coverage.replayedInputEvents) result.reason = 'no_input'
  if (!result.reason && opts?.finalDoc != null) {
    let matches = false
    try { matches = doc.eq(schema.nodeFromJSON(opts.finalDoc)) } catch { /* unverified final document */ }
    if (!matches) {
      result.status = 'unavailable'; result.reason = 'final_document_mismatch'
      result.insertedChars = result.removedChars = result.replacementTransactions = result.historyTransactions = 0
      result.revisionEpisodes = result.earlierTextEpisodes = 0
      for (const key of Object.keys(result.revisions) as RevisionScope[]) result.revisions[key] = 0
      result.pauses = { count: 0, beforeWord: 0, withinWord: 0, beforeSentence: 0, beforeParagraph: 0 }
      result.examples = []
    }
  }
  return result
}
