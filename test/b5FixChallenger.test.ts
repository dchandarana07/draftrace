import { describe, expect, it } from 'vitest'
import { bandPct, DEFAULT_POLICY, deriveVerdict, reviewBand, sharePct } from '../src/lib/verdict'
import { rowVerdict } from '../src/lib/submissionsList'
import { LINK_IDENTITY_REFUSAL, NOT_IN_COURSE } from '../server/lib/courseAccess'

describe('uncited share printed beside its band', () => {
  it('never prints a share on the wrong side of a band threshold', () => {
    for (const [share, text] of [[0.496, 'just under 50'], [0.196, 'just under 20'], [0.076, 'just under 8'], [0.5, '50'], [0.2, '20'], [0.08, '8'], [0.33, '33']] as const) {
      expect(bandPct(share, DEFAULT_POLICY)).toBe(text)
    }
  })
  it('agrees with the band for every share in 0.1% steps', () => {
    for (let i = 1; i < 1000; i++) {
      const share = i / 1000
      const t = bandPct(share, DEFAULT_POLICY)
      const band = reviewBand(share, DEFAULT_POLICY)
      const printed = t.startsWith('just under') ? Number(t.slice(11)) - 0.5 : t === '<1' ? 0.5 : t === '>99' ? 99.5 : Number(t)
      expect(reviewBand(printed / 100, DEFAULT_POLICY), `${share} -> ${t}`).toBe(band)
    }
  })
  it('keeps the <1 and >99 rule away from thresholds', () => {
    expect(bandPct(0.004, DEFAULT_POLICY)).toBe('<1')
    expect(bandPct(0.996, DEFAULT_POLICY)).toBe(sharePct(0.996))
  })
  it('the submissions list prints the same text and the report rationale uses it', () => {
    const words = { typed: 400, external_unattributed: 200 }
    const v = rowVerdict(words, { typed: 504, external_unattributed: 496 }, DEFAULT_POLICY)
    expect(v.uncitedText).toBe('just under 50')
    expect(rowVerdict(words, { typed: 1000, external_unattributed: 0 }, DEFAULT_POLICY).uncitedText).toBeNull()
    const r = deriveVerdict({ categories: [{ key: 'external_unattributed', pct: 0.496, words: 300 }, { key: 'typed', pct: 0.504, words: 300 }], totalWords: 600 } as never, undefined, DEFAULT_POLICY)
    expect(r.rationale).toContain('just under 50% of the text is uncited paste')
  })
})

describe('link-identity refusal wording', () => {
  it('shares the not_in_course code but says what happened', () => {
    expect(LINK_IDENTITY_REFUSAL.code).toBe(NOT_IN_COURSE.code)
    expect(LINK_IDENTITY_REFUSAL.error).toMatch(/earlier quiz or guest link/)
    expect(LINK_IDENTITY_REFUSAL.error).not.toBe(NOT_IN_COURSE.error)
  })
})
