/** Review follow-up: the headline used sum-to-100 rounding while the legend
 *  chips, the table, the donut and the verdict rounded each share on its
 *  own, so one report could print "33% uncited paste" in the headline and
 *  34% in the chip and the verdict, or "<1% from Ask AI" beside a 1% chip.
 *  Every surface now prints the same number for a share. */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { headline, InstructorReportHeader } from '../src/components/InstructorReportHeader'
import { computeSessionMetrics } from '../src/lib/sessionMetrics'
import { CATEGORY_META, CATEGORY_ORDER, type Category } from '../src/lib/categories'
import { deriveVerdict, DEFAULT_POLICY, sharePct } from '../src/lib/verdict'
import type { InstructorReport } from '../src/lib/instructorReport'

function report(chars: Partial<Record<Category, number>>): InstructorReport {
  const total = CATEGORY_ORDER.reduce((n, k) => n + (chars[k] ?? 0), 0)
  const categories = CATEGORY_ORDER.map((key) => {
    const c = chars[key] ?? 0
    return { key, label: CATEGORY_META[key].label, short: CATEGORY_META[key].short, color: CATEGORY_META[key].color, chars: c, words: Math.round(c / 5), sentences: c > 0 ? 1 : 0, pct: total > 0 ? c / total : 0 }
  })
  const totalWords = categories.reduce((n, c) => n + c.words, 0)
  return {
    totalChars: total, totalWords, totalSentences: 1, categories,
    deletions: { runs: 0, chars: 0, words: 0, byCategory: Object.fromEntries(CATEGORY_ORDER.map((k) => [k, 0])) as Record<Category, number> },
    insertedChars: total, insertedWords: totalWords,
  } as unknown as InstructorReport
}
const session = computeSessionMetrics([])

describe('one number per share across the report', () => {
  it('33.5 / 33.5 / 33: the headline, the chip and the verdict agree on uncited paste', () => {
    const r = report({ typed: 335, external_unattributed: 335, external_attributed: 330 })
    const line = headline(r, session)
    const uncited = sharePct(335 / 1000)
    expect(line).toContain(`${uncited}% uncited paste`)
    expect(deriveVerdict(r, undefined, DEFAULT_POLICY).rationale).toMatch(new RegExp(`^${uncited}% of the text is uncited paste`))
    const html = renderToStaticMarkup(createElement(InstructorReportHeader, { report: r, process: [], session }))
    expect(html).toContain(`${uncited}% of the text by characters`)
  })

  it('a small Ask AI share is the same in the headline and its chip', () => {
    const r = report({ typed: 497, external_unattributed: 497, internal_ai: 6 })
    const line = headline(r, session)
    expect(line).toContain(`${sharePct(0.006)}% from Ask AI`)
    expect(line).not.toContain('<1% from Ask AI')
  })
})
