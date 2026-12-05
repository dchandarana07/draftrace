/** The submissions list row and the report give the same composition
 *  numbers for the same attempt: both are shares of CHARACTERS, the basis of
 *  the report's chips and donut (instructorReport.ts pct), the review band
 *  and its policy thresholds (verdict.ts), and typeflow.csv pct_*. The list
 *  bar used to be by words, so a quiz attempt read 59/41 in the list and
 *  53/47 in its report (24 and 17 words; 127 and 111 characters). */
import { describe, expect, it } from 'vitest'
import { rowComposition, rowVerdict } from '../src/lib/submissionsList'
import { DEFAULT_POLICY, sharePct } from '../src/lib/verdict'

describe('list composition bar basis', () => {
  it('prints the report\'s character shares, not word shares (the quiz walkthrough attempt)', () => {
    const row = { categoryWords: { typed: 24, external_unattributed: 17 }, categoryChars: { typed: 127, external_unattributed: 111 } }
    const v = rowVerdict(row.categoryWords, row.categoryChars, DEFAULT_POLICY)
    const c = rowComposition(row, v)!
    // What the report header prints for the same attempt: sharePct(chars / totalChars).
    const report = (n: number) => sharePct(n / 238)
    expect([report(127), report(111)]).toEqual(['53', '47'])
    expect(c.summary).toBe('By characters: Typed 53% · Uncited paste 47%')
    expect(c.segments.map((s) => [s.category, s.share])).toEqual([['typed', 127 / 238], ['external_unattributed', 111 / 238]])
  })

  it('agrees with the uncited label beside it, including next to a band threshold', () => {
    // Shaped like the writing walkthrough row (59 and 18 words: 77/23 by
    // words) whose label read "21% uncited" by characters.
    const maya = { categoryWords: { typed: 59, external_unattributed: 18 }, categoryChars: { typed: 434, external_unattributed: 116 } }
    const v = rowVerdict(maya.categoryWords, maya.categoryChars, DEFAULT_POLICY)
    expect(v.uncitedText).toBe('21')
    expect(rowComposition(maya, v)!.summary).toBe('By characters: Typed 79% · Uncited paste 21%')
    // 19.6% rounds to 20 but is under the 20% band: the label says "just
    // under 20", and the bar's tooltip must not say 20.
    const edge = { categoryWords: { typed: 100, external_unattributed: 30 }, categoryChars: { typed: 804, external_unattributed: 196 } }
    const ve = rowVerdict(edge.categoryWords, edge.categoryChars, DEFAULT_POLICY)
    expect(ve.uncitedText).toBe('just under 20')
    expect(rowComposition(edge, ve)!.summary).toBe('By characters: Typed 80% · Uncited paste just under 20%')
  })

  it('a real share never prints as 0% or 100%, like the report', () => {
    const row = { categoryWords: { typed: 500, external_attributed: 1 }, categoryChars: { typed: 2995, external_attributed: 5 } }
    const c = rowComposition(row, rowVerdict(row.categoryWords, row.categoryChars, DEFAULT_POLICY))!
    expect(c.summary).toBe('By characters: Typed >99% · Cited paste <1%')
  })

  it('draws nothing when there are no category rows or no characters', () => {
    const v = { uncitedText: null }
    expect(rowComposition({ categoryWords: null, categoryChars: null }, v)).toBeNull()
    expect(rowComposition({ categoryWords: { typed: 3 }, categoryChars: { typed: 0 } }, v)).toBeNull()
  })
})
