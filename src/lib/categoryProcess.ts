/**
 * Per-category PROCESS metrics — the professor's core argument made concrete:
 * a whole-document WPM or active-time is meaningless because typing and
 * pasting are different physical activities. Every process metric here is
 * computed WITHIN one category, so "43 wpm typed" and "3 pastes × ~900 chars"
 * never blur into one number. This is also the defensibility layer: when the
 * headline donut is challenged, these distributions are the answer.
 *
 * Event→category attribution:
 *   input  → typed              ai → internal_ai
 *   paste/drop → external_(un)attributed via the source join
 *   history/format → not attributed (they don't produce category work)
 * Inter-event time (<30s) is credited to the category of the event that ends
 * the interval; deletions are credited to the category of the DELETED text.
 */
import type { ServerEvent, Source } from './api'
import type { DeletionRun } from './provenance'
import { isSetAsideMarker } from './sessionMetrics'
import {
  CATEGORY_ORDER,
  categorize,
  categorizeDeletion,
  countWords,
  type Category,
  type CategoryTotals,
} from './categories'

const ACTIVE_GAP_CAP_MS = 30_000
const PLANNING_PAUSE_MS = 2_000

export type CategoryProcess = {
  category: Category
  words: number
  sentences: number
  /** Deleted content that belonged to this category. */
  deletedWords: number
  deletedPassages: number
  /** Typed only: recorded input events. */
  keystrokes: number
  /** Time credited to producing this category's content. */
  activeMs: number
  /** Typed only: words per active minute within the category. */
  wpm: number | null
  /** Typed only: ≥2s pauses before continuing to type. */
  planningPauses: number
  /** Insertion events (pastes / drops / AI inserts) in this category. */
  insertions: number
  /** Mean insertion size in chars (pastes/AI), null when none. */
  avgInsertChars: number | null
}

function eventCategory(e: ServerEvent, sources: Source[]): Category | null {
  if (e.source === 'input') return 'typed'
  if (e.source === 'ai') return 'internal_ai'
  if (e.source === 'paste' || e.source === 'drop') {
    return categorize('paste', e.ts, sources)
  }
  return null // history/format/unknown produce no category work
}

export function computeCategoryProcess(
  events: ServerEvent[],
  deletionRuns: DeletionRun[],
  totals: CategoryTotals,
  sources: Source[],
): CategoryProcess[] {
  const acc = new Map<
    Category,
    {
      keystrokes: number
      activeMs: number
      planningPauses: number
      insertions: number
      insertChars: number
      deletedWords: number
      deletedPassages: number
    }
  >()
  for (const c of CATEGORY_ORDER) {
    acc.set(c, {
      keystrokes: 0,
      activeMs: 0,
      planningPauses: 0,
      insertions: 0,
      insertChars: 0,
      deletedWords: 0,
      deletedPassages: 0,
    })
  }

  // Set-aside markers (a change that could not be uploaded) are not writing:
  // no category work, and no step in the active-time chain.
  const sorted = events.filter((e) => !isSetAsideMarker(e)).sort((a, b) => a.ts - b.ts)
  let prevTs: number | null = null
  for (const e of sorted) {
    const cat = eventCategory(e, sources)
    const iki = prevTs != null ? e.ts - prevTs : null
    prevTs = e.ts
    if (!cat) continue
    const a = acc.get(cat)!
    if (iki != null && iki < ACTIVE_GAP_CAP_MS) a.activeMs += iki
    if (cat === 'typed') {
      a.keystrokes += 1
      if (iki != null && iki >= PLANNING_PAUSE_MS && iki < ACTIVE_GAP_CAP_MS) a.planningPauses += 1
    } else {
      a.insertions += 1
      a.insertChars += e.pastedTextLen ?? Math.max(0, e.delta)
    }
  }

  for (const run of deletionRuns) {
    const a = acc.get(categorizeDeletion(run, sources))!
    a.deletedWords += countWords(run.text)
    a.deletedPassages += 1
  }

  return CATEGORY_ORDER.map((category) => {
    const a = acc.get(category)!
    const words = totals[category]?.words ?? 0
    const activeMin = a.activeMs / 60_000
    return {
      category,
      words,
      sentences: totals[category]?.sentences ?? 0,
      deletedWords: a.deletedWords,
      deletedPassages: a.deletedPassages,
      keystrokes: a.keystrokes,
      activeMs: a.activeMs,
      wpm: category === 'typed' && activeMin > 0.5 ? Math.round(words / activeMin) : null,
      planningPauses: a.planningPauses,
      insertions: a.insertions,
      avgInsertChars: a.insertions > 0 ? Math.round(a.insertChars / a.insertions) : null,
    }
  })
}
