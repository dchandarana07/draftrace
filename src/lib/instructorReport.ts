/**
 * DraftTrace instructor report model.
 *
 * The headline artifact is the CATEGORY SPLIT — how much of the final document
 * is typed / internal AI / attributed paste / unattributed paste (+ an honest
 * residual) — counted in real words and sentences from the provenance spans
 * (not a chars/5 estimate), plus total insertion/deletion volume.
 *
 * Design decision (2026-06): Ownership and Effort scores are gone; whole-doc
 * rate aggregates (WPM etc.) are gone from the headline — rates only mean
 * something inside a single category, so they live in the per-category metric
 * blocks instead.
 */
import type { ProvenanceResult } from './provenance'
import type { Source } from './api'
import {
  CATEGORY_META,
  CATEGORY_ORDER,
  computeCategoryTotals,
  categorizeDeletion,
  countWords,
  refineSpans,
  type Category,
} from './categories'
import { coalesceDeletions } from './provenance'

export type CategoryStat = {
  key: Category
  label: string
  short: string
  color: string
  chars: number
  words: number
  sentences: number
  /** Fraction of total final-doc characters (0..1). */
  pct: number
}

export type InstructorReport = {
  totalChars: number
  totalWords: number
  totalSentences: number
  /** All five rows, in severity order; zero rows included (honest zeros). */
  categories: CategoryStat[]
  /** Total deleted volume + per-category-of-deleted-content split (chars). */
  deletions: {
    runs: number
    chars: number
    words: number
    byCategory: Record<Category, number>
  }
  /** Everything that was ever inserted ≈ final + deleted (derived). */
  insertedChars: number
  insertedWords: number
}

export function buildInstructorReport(
  provenance: ProvenanceResult | null,
  sources: Source[],
  opts: { excludeTexts?: string[] } = {},
): InstructorReport {
  const empty: InstructorReport = {
    totalChars: 0,
    totalWords: 0,
    totalSentences: 0,
    categories: CATEGORY_ORDER.map((key) => ({
      key,
      label: CATEGORY_META[key].label,
      short: CATEGORY_META[key].short,
      color: CATEGORY_META[key].color,
      chars: 0,
      words: 0,
      sentences: 0,
      pct: 0,
    })),
    deletions: { runs: 0, chars: 0, words: 0, byCategory: emptyByCategory() },
    insertedChars: 0,
    insertedWords: 0,
  }
  if (!provenance) return empty

  const spans = refineSpans(provenance.spans, provenance.liveMetas, sources)
  const totals = computeCategoryTotals(spans, sources, opts)
  const totalChars = CATEGORY_ORDER.reduce((n, c) => n + totals[c].chars, 0)
  const totalWords = CATEGORY_ORDER.reduce((n, c) => n + totals[c].words, 0)
  const totalSentences = CATEGORY_ORDER.reduce((n, c) => n + totals[c].sentences, 0)

  const categories: CategoryStat[] = CATEGORY_ORDER.map((key) => ({
    key,
    label: CATEGORY_META[key].label,
    short: CATEGORY_META[key].short,
    color: CATEGORY_META[key].color,
    chars: totals[key].chars,
    words: totals[key].words,
    sentences: totals[key].sentences,
    pct: totalChars > 0 ? totals[key].chars / totalChars : 0,
  }))

  const runs = coalesceDeletions(provenance.deletions)
  const byCategory = emptyByCategory()
  let deletedChars = 0
  let deletedWords = 0
  for (const run of runs) {
    const cat = categorizeDeletion(run, sources)
    byCategory[cat] += run.chars
    deletedChars += run.chars
    deletedWords += countWords(run.text)
  }

  return {
    totalChars,
    totalWords,
    totalSentences,
    categories,
    deletions: { runs: runs.length, chars: deletedChars, words: deletedWords, byCategory },
    insertedChars: totalChars + deletedChars,
    insertedWords: totalWords + deletedWords,
  }
}

function emptyByCategory(): Record<Category, number> {
  const out = {} as Record<Category, number>
  for (const c of CATEGORY_ORDER) out[c] = 0
  return out
}

// re-export for header components that need the palette
export { CATEGORY_META, CATEGORY_ORDER }
export type { Category }
