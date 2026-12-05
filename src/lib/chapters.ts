/**
 * Auto-detected replay chapters (Phase D) — "YouTube chapters" for the writing
 * process. We mark the high-signal moments an instructor would want to jump to:
 * the start, long pauses / resumptions (the writer left and came back), large
 * pastes, and large deletions. These are exactly the events that separate
 * authentic writing from transcription in the keystroke literature (Crossley
 * EDM 2024), so chapters double as evidence anchors, not just navigation.
 *
 * Guardrails borrowed from YouTube chapter conventions: always start at the
 * first event, and don't fragment the timeline — chapters closer than a minimum
 * spacing are de-duplicated.
 */
import type { ServerEvent } from './api'
import { fmtDuration } from './aggregate'

export type ChapterType = 'start' | 'resume' | 'paste' | 'delete'

export type Chapter = {
  /** Event index this chapter anchors to (seek target). */
  idx: number
  ts: number
  type: ChapterType
  label: string
  /** Optional secondary line (e.g. AI score on a paste). */
  detail?: string
  /** Raw magnitude for ranking when capping (gap ms for resume, chars for paste/delete). */
  mag: number
}

const LARGE_PASTE_CHARS = 60
const LARGE_DELETE_CHARS = 60
const RESUME_GAP_MS = 120_000 // >2 min away = a resumption
const MIN_SPACING_MS = 400 // only truly coincident chapters merge
const AI_FLAG = 0.85
const MAX_CHAPTERS = 60
const PRIORITY: Record<ChapterType, number> = { start: 0, resume: 1, delete: 2, paste: 3 }

export function detectChapters(events: ServerEvent[]): Chapter[] {
  if (events.length === 0) return []
  const candidates: Chapter[] = [
    { idx: 0, ts: events[0].ts, type: 'start', label: 'Start', mag: 0 },
  ]

  for (let i = 1; i < events.length; i++) {
    const e = events[i]
    const gap = e.ts - events[i - 1].ts
    if (gap >= RESUME_GAP_MS) {
      candidates.push({
        idx: i,
        ts: e.ts,
        type: 'resume',
        label: `Resumed after ${fmtDuration(gap)}`,
        mag: gap,
      })
    }
    // Prefer the actual pasted-text length over the nodeSize delta (which is
    // inflated by structural block tokens).
    const pasteChars = e.pastedTextLen ?? e.delta
    if ((e.source === 'paste' || e.source === 'drop') && pasteChars >= LARGE_PASTE_CHARS) {
      const score = e.detectionScore
      candidates.push({
        idx: i,
        ts: e.ts,
        type: 'paste',
        label: `Pasted ${pasteChars} chars`,
        detail: score != null && score >= AI_FLAG ? `AI ${Math.round(score * 100)}%` : undefined,
        mag: pasteChars,
      })
    } else if (e.delta <= -LARGE_DELETE_CHARS) {
      candidates.push({
        idx: i,
        ts: e.ts,
        type: 'delete',
        label: `Deleted ${Math.abs(e.delta)} chars`,
        mag: Math.abs(e.delta),
      })
    }
  }

  // De-dupe coincident chapters (e.g. the same event both ends a long gap and is
  // a big paste): keep the higher-priority signal rather than whichever came
  // first, so a paste is never dropped in favor of a resumption.
  candidates.sort((a, b) => a.idx - b.idx)
  const kept: Chapter[] = []
  for (const c of candidates) {
    const last = kept[kept.length - 1]
    const collides = last && (c.idx === last.idx || (c.idx !== 0 && c.ts - last.ts < MIN_SPACING_MS))
    if (collides) {
      if (PRIORITY[c.type] >= PRIORITY[last.type]) kept[kept.length - 1] = c
      continue
    }
    kept.push(c)
  }

  // Cap: if a session is enormous, keep start + the most significant by magnitude.
  if (kept.length > MAX_CHAPTERS) {
    const start = kept[0]
    const rest = kept
      .slice(1)
      .sort((a, b) => weight(b) - weight(a))
      .slice(0, MAX_CHAPTERS - 1)
      .sort((a, b) => a.idx - b.idx)
    return [start, ...rest]
  }
  return kept
}

function weight(c: Chapter): number {
  // Rank on the raw magnitude carried on the chapter, not digits scraped from the
  // formatted label (which concatenated minutes+seconds into a meaningless number).
  // pastes (esp. AI-flagged) and big deletes rank above plain resumptions.
  if (c.type === 'paste') return c.mag + (c.detail ? 100000 : 50000)
  if (c.type === 'delete') return c.mag + 20000
  return Math.round(c.mag / 1000) // resume: seconds
}

/** Index into `chapters` for the chapter the playhead is currently within. */
export function currentChapter(chapters: Chapter[], idx: number): number {
  let cur = -1
  for (let i = 0; i < chapters.length; i++) {
    if (chapters[i].idx <= idx) cur = i
    else break
  }
  return cur
}
