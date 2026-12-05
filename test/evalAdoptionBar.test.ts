/**
 * scripts/eval/detectors.ts reports alternative Flag A pause votes. Its
 * protocol is "select on the development split, confirm on the evaluation
 * split", so the adoption bar must not look at evaluation-split groups: they
 * are confirmation columns only. The report header must also tie its counts
 * to the input data by digest, not only to the source files.
 */
import { describe, expect, it } from 'vitest'
import { ADOPTION_GROUPS, meetsAdoptionBar, digestLine } from '../scripts/eval/adoption'
import { advisoryCount, formatAdvisoryCount } from '../scripts/stress/lib/advisoryCounts'

describe('Flag A candidate adoption bar', () => {
  it('evaluation-split groups are confirmation columns, never part of the bar', () => {
    const kinds = Object.fromEntries(ADOPTION_GROUPS.map((g) => [g.name, g.kind]))
    expect(kinds['KUPA copy, dev']).toBe('select')
    expect(kinds['KUPA copy, eval']).toBe('confirm')
    expect(kinds['KUPA essays, eval']).toBe('confirm')
    expect(kinds['KUPA essays, dev']).toBe('guard')
    expect(kinds['classroom']).toBe('guard')
    // the selectors route rows by split
    const essayEval = ADOPTION_GROUPS.find((g) => g.name === 'KUPA essays, eval')!
    expect(essayEval.sel({ cohort: 'KUPA essay task (adapter)', role: 'honest', split: 'evaluation' })).toBe(true)
    expect(essayEval.sel({ cohort: 'KUPA essay task (adapter)', role: 'honest', split: 'development' })).toBe(false)
  })
  it('a worse result on an evaluation split does not change the decision; a worse guard group does', () => {
    const base = [
      { kind: 'select' as const, candidate: 70, shipped: 65 },
      { kind: 'guard' as const, candidate: 0, shipped: 0 },
      { kind: 'confirm' as const, candidate: 3, shipped: 0 },
      { kind: 'report' as const, candidate: 9, shipped: 7 },
    ]
    expect(meetsAdoptionBar(base)).toBe(true)
    expect(meetsAdoptionBar([...base, { kind: 'guard', candidate: 1, shipped: 0 }])).toBe(false)
    expect(meetsAdoptionBar([{ kind: 'select', candidate: 65, shipped: 65 }])).toBe(false)
  })
  it('input digests are printed beside source hashes, 12 hex characters each', () => {
    const line = digestLine('Input digests', { kupa_task1: 'a'.repeat(64), classroom: 'b'.repeat(64) })
    expect(line).toBe(`Input digests (sha256, first 12): kupa_task1 ${'a'.repeat(12)}; classroom ${'b'.repeat(12)}.`)
    expect(digestLine('Input digests', {})).toBe('Input digests (sha256, first 12): none found.')
  })
})

describe('stress-run advisory counts', () => {
  it('report fires over assessed recipes and state the abstentions', () => {
    const rows = [
      { flaggedCopy: false, flaggedScript: false, assessedCopy: true, assessedScript: true },
      { flaggedCopy: false, flaggedScript: false, assessedCopy: false, assessedScript: true },
      { flaggedCopy: true, flaggedScript: false, assessedCopy: true, assessedScript: false },
    ]
    expect(advisoryCount(rows, 'copy')).toEqual({ n: 3, assessed: 2, fired: 1 })
    expect(advisoryCount(rows, 'script')).toEqual({ n: 3, assessed: 2, fired: 0 })
    expect(formatAdvisoryCount(advisoryCount(rows, 'copy'))).toBe('**1/2** assessed (3 recipes; 1 abstained)')
    expect(formatAdvisoryCount({ n: 25, assessed: 25, fired: 25 })).toBe('**25/25** assessed (25 recipes; none abstained)')
  })
})
