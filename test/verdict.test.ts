import { describe, it, expect } from 'vitest'
import { deriveVerdict } from '../src/lib/verdict'
import { CATEGORY_ORDER } from '../src/lib/categories'
import type { InstructorReport } from '../src/lib/instructorReport'

/** Build a minimal InstructorReport with given per-category char shares. */
function report(totalWords: number, pcts: Partial<Record<string, number>>): InstructorReport {
  return {
    totalWords,
    categories: CATEGORY_ORDER.map((key) => ({
      key,
      label: key,
      color: '#000',
      words: Math.round(totalWords * (pcts[key] ?? 0)),
      chars: Math.round(1000 * (pcts[key] ?? 0)),
      sentences: 0,
      pct: pcts[key] ?? 0,
    })),
  } as unknown as InstructorReport
}

describe('deriveVerdict (advisory)', () => {
  it('insufficient signal under the word floor', () => {
    expect(deriveVerdict(report(20, { typed: 1 })).verdict).toBe('insufficient')
  })
  it('mostly typed → likely original', () => {
    expect(deriveVerdict(report(300, { typed: 0.95, external_unattributed: 0.05 })).verdict).toBe('fully_human')
  })
  it('some uncited paste → borderline', () => {
    expect(deriveVerdict(report(300, { typed: 0.85, external_unattributed: 0.12 })).verdict).toBe('borderline')
  })
  it('moderate uncited paste → likely copied', () => {
    expect(deriveVerdict(report(300, { typed: 0.7, external_unattributed: 0.3 })).verdict).toBe('likely_copied')
  })
  it('majority uncited paste → copied', () => {
    expect(deriveVerdict(report(300, { typed: 0.4, external_unattributed: 0.6 })).verdict).toBe('copied')
  })
  it('disclosed AI use is NOT penalized — the integrity axis is uncited paste, not AI', () => {
    // Heavy sanctioned Ask-AI + cited paste, negligible uncited → stays "original"
    const v = deriveVerdict(report(300, { internal_ai: 0.5, external_attributed: 0.2, typed: 0.25, external_unattributed: 0.05 }))
    expect(v.verdict).toBe('fully_human')
    expect(v.tone).toBe('good')
  })
})
