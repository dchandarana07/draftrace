/**
 * The copy-typing advisory chip and its tone step. deriveVerdict
 * (src/lib/verdict.ts) attaches the chip when Flag A fires and moves the
 * banner tone by at most one step, good -> watch only; InstructorReportHeader
 * renders whatever chips it returns. The review band itself never changes.
 */
import { describe, expect, it } from 'vitest'
import { deriveVerdict, DEFAULT_POLICY } from '../src/lib/verdict'
import { CATEGORY_ORDER } from '../src/lib/categories'
import type { InstructorReport } from '../src/lib/instructorReport'
import type { TypeDetection, TypeFlag } from '../src/lib/typeDetection'

function report(totalWords: number, uncited: number): InstructorReport {
  return {
    totalWords,
    categories: CATEGORY_ORDER.map((key) => ({
      key, label: key, color: '#000', sentences: 0, words: 0, chars: 0,
      pct: key === 'external_unattributed' ? uncited : key === 'typed' ? 1 - uncited : 0,
    })),
  } as unknown as InstructorReport
}
const flag = (fired: boolean): TypeFlag => ({ score: fired ? 0.6 : 0, fired, features: {} })
const td = (copy: boolean, scripted = false): TypeDetection => ({ copyTyping: flag(copy), scripted: flag(scripted) })

describe('copy-typing chip and tone step', () => {
  it('a Flag A fire on a low-uncited-paste submission attaches the chip and steps good to watch', () => {
    const base = deriveVerdict(report(400, 0))
    const v = deriveVerdict(report(400, 0), td(true))
    expect(base.tone).toBe('good')
    expect(v.verdict).toBe(base.verdict)
    expect(v.label).toBe(base.label)
    expect(v.tone).toBe('watch')
    expect(v.typeAdvisory?.copyTyping?.kind).toBe('copy_typing')
    expect(v.typeAdvisory?.scripted).toBeUndefined()
  })
  it('the chip wording is hedged: names innocent explanations and does not claim copying', () => {
    const chip = deriveVerdict(report(400, 0), td(true)).typeAdvisory!.copyTyping!
    expect(chip.title).toBe('Review recorded pauses and edits')
    expect(chip.body).toMatch(/experimental/i)
    expect(chip.body).toMatch(/Prepared writing and transcription of personal notes/)
    expect(chip.body).toMatch(/cannot establish copying or original composition/)
    expect(chip.body).not.toMatch(/\b(copied|cheat|plagiar)/i)
  })
  it('never raises watch or concern, and never lowers them', () => {
    for (const uncited of [0.1, 0.3, 0.6]) {
      const base = deriveVerdict(report(400, uncited))
      const v = deriveVerdict(report(400, uncited), td(true))
      expect(['watch', 'concern']).toContain(base.tone)
      expect(v.tone).toBe(base.tone)
      expect(v.verdict).toBe(base.verdict)
      expect(v.typeAdvisory?.copyTyping).toBeDefined()
    }
  })
  it('both advisories together are still a single tone step', () => {
    const v = deriveVerdict(report(400, 0), td(true, true))
    expect(v.tone).toBe('watch')
    expect(v.typeAdvisory?.copyTyping).toBeDefined()
    expect(v.typeAdvisory?.scripted).toBeDefined()
  })
  it('no fire, no chip and no tone change', () => {
    const v = deriveVerdict(report(400, 0), td(false))
    expect(v.tone).toBe('good')
    expect(v.typeAdvisory).toBeUndefined()
  })
  it('below the word floor the verdict is insufficient and carries no chip', () => {
    const v = deriveVerdict(report(DEFAULT_POLICY.minWords - 1, 0), td(true))
    expect(v.verdict).toBe('insufficient')
    expect(v.tone).toBe('neutral')
    expect(v.typeAdvisory).toBeUndefined()
  })
})
