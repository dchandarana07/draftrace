/**
 * Batch 5 report wording (track C2):
 *  - item 26: rounding never hides a category or erases another. A share
 *    above 0 that rounds to 0 reads "<1%"; a share that rounds to 100 beside
 *    another category reads ">99%". Headline, legend chips, donut title, the
 *    category table and the review-priority sentence all agree.
 *  - item 30: a departure with no measured time away (a reload, a closed tab)
 *    is never printed as "0ms away"; reloads are named.
 *  - item S (contract C5): changes the student's device set aside are named
 *    in the report's recording notice, calmly.
 */
import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { headline, InstructorReportHeader } from '../src/components/InstructorReportHeader'
import { deriveVerdict, sharePct, sharePctWords, DEFAULT_POLICY } from '../src/lib/verdict'
import { leftTabValue, replayNotice, setAsideCount } from '../src/components/reportEvidence'
import { CATEGORY_META, CATEGORY_ORDER, type Category } from '../src/lib/categories'
import { computeSessionMetrics } from '../src/lib/sessionMetrics'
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
  }
}
const session = computeSessionMetrics([])

describe('shares that round to 0 or 100 (item 26)', () => {
  it('sharePct', () => {
    expect(sharePct(0)).toBe('0')
    expect(sharePct(0.004)).toBe('<1')
    expect(sharePct(0.996)).toBe('>99')
    expect(sharePct(1)).toBe('100')
    expect(sharePct(0.5)).toBe('50')
    expect(sharePct(0.994)).toBe('99')
    // A caller's own rounding is respected.
    expect(sharePct(0.996, 100)).toBe('>99')
    expect(sharePct(0.004, 0)).toBe('<1')
    expect(sharePctWords(0.004)).toBe('under 1')
    expect(sharePctWords(0.996)).toBe('over 99')
  })

  it('a tiny uncited paste in typed text: the headline names both, neither as 100%', () => {
    // 720 typed characters and the 3-character paste "Nam" (the audit case).
    const line = headline(report({ typed: 720, external_unattributed: 3 }), session)
    expect(line).toMatch(/^>99% hand-typed · <1% uncited paste — /)
    expect(line).not.toMatch(/100%/)
  })

  it('a huge paste beside some typing: not "100% uncited paste"', () => {
    const r = report({ typed: 165, external_unattributed: 50_000 })
    const line = headline(r, session)
    expect(line).toMatch(/^<1% hand-typed · >99% uncited paste — /)
    const v = deriveVerdict(r, undefined, DEFAULT_POLICY)
    expect(v.rationale).toMatch(/^>99% of the text is uncited paste/)
  })

  it('99.6 / 0.4 and 0.2 / 99.8 splits', () => {
    expect(headline(report({ typed: 996, external_attributed: 4 }), session)).toMatch(/^>99% hand-typed · <1% cited paste/)
    expect(headline(report({ typed: 2, internal_ai: 998 }), session)).toMatch(/^<1% hand-typed · >99% from Ask AI/)
  })

  it('only one category: a plain 100%; an ordinary split rounds each share like the chips', () => {
    expect(headline(report({ typed: 900 }), session)).toMatch(/^100% hand-typed — /)
    // Each share rounded on its own (review follow-up): the headline, the
    // chips, the table and the verdict print one number per share, even when
    // the headline's integers then sum to 99.
    expect(headline(report({ typed: 333, external_unattributed: 333, external_attributed: 334 }), session))
      .toMatch(/^33% hand-typed · 33% cited paste · 33% uncited paste/)
  })

  it('legend chips, donut title and table say the same', () => {
    const html = renderToStaticMarkup(createElement(InstructorReportHeader, {
      report: report({ typed: 720, external_unattributed: 3 }), process: [], session,
    }))
    expect(html).toContain('&gt;99%</span>')
    expect(html).toContain('&lt;1%</span>')
    expect(html).toContain('over 99% of the text by characters')
    expect(html).toContain('under 1% of the text by characters')
    expect(html).not.toMatch(/>100%</)
  })
})

describe('Left the tab (item 30)', () => {
  it('never prints a zero time away', () => {
    expect(leftTabValue({ focusLosses: 0, awayMs: 0 })).toBe('never')
    // One reload, recorded by a build without the unload marker: no return.
    expect(leftTabValue({ focusLosses: 1, awayMs: 0 })).toBe('1×')
    expect(leftTabValue({ focusLosses: 1, awayMs: null })).toBe('1×')
    expect(leftTabValue({ focusLosses: 1, awayMs: 0, reloads: 1 })).toBe('1× (1 page reload)')
    expect(leftTabValue({ focusLosses: 3, awayMs: 125_000, reloads: 2 })).toBe('3× (2 page reloads) · 2m 5s away')
    expect(leftTabValue({ focusLosses: 2, awayMs: 400 })).toBe('2× · under 1s away')
    expect(leftTabValue({ focusLosses: 2, awayMs: 4_000, reloads: undefined })).toBe('2× · 4s away')
  })
})

describe('set-aside changes in the recording notice (item S, contract C5)', () => {
  const ev = (source: string) => ({ source })
  it('counts set-aside markers only', () => {
    expect(setAsideCount([ev('input'), ev('set_aside:too_large'), ev('set_aside:invalid'), ev('paste'), ev('blur')])).toBe(2)
    expect(setAsideCount([])).toBe(0)
  })
  it('says what is missing, calmly, and nothing when none is', () => {
    expect(replayNotice(0, null, 0)).toBeNull()
    expect(replayNotice(0, null)).toBeNull()
    expect(replayNotice(0, null, 1)?.setAside).toBe("1 change could not be uploaded from the student's device and is missing from this history. This is a recording problem, not evidence about the student.")
    const n = replayNotice(3, null, 4)
    expect(n?.setAside).toBe("4 changes could not be uploaded from the student's device and are missing from this history. This is a recording problem, not evidence about the student.")
    expect(n?.skipped).toMatch(/^3 recorded edit steps could not be replayed/)
    expect(replayNotice(5, null)?.setAside).toBeNull()
  })
})
