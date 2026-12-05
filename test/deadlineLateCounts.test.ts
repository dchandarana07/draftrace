/** The two late counts the ingest route computes for a timed attempt, and the
 *  student they must not misdescribe: a device clock that runs ahead (its
 *  events "carry a time after the deadline" while they reach the server well
 *  before it), attention events on a tab that waits after time-up, and a
 *  closed-lid drain (arrived late, written in time). */
import { describe, expect, it } from 'vitest'
import { DEADLINE_WRITE_GRACE_MS, lateCounts } from '../server/lib/assignmentGate'

const deadline = new Date('2026-11-18T10:00:00Z')
const at = (minutes: number) => deadline.getTime() + minutes * 60_000
const input = (minutes: number) => ({ ts: at(minutes), source: 'input' })

describe('late counts for a timed attempt', () => {
  it('a device clock 5 minutes fast, writing live up to the bell, is never written-late', () => {
    // Typed at real 9:59, stamped 10:04 (fast), reaching the server at 9:59.
    const c = lateCounts(deadline, [input(4), input(4.9)], 2, at(-1))
    expect(c.lateStamped).toBe(0)
    expect(c.lateArrived).toBe(0)
    expect(c.clockAheadMs).toBeGreaterThanOrEqual(5 * 60_000 - 1)
  })

  it('a closed-lid drain arrives late but was written in time', () => {
    const c = lateCounts(deadline, [input(-3), input(-1)], 2, at(9))
    expect(c).toMatchObject({ lateStamped: 0, lateArrived: 2 })
  })

  it('editing after time is up, stamped and delivered late, is counted as stamped and arrived late', () => {
    const c = lateCounts(deadline, [input(5), input(6)], 2, at(6.1))
    expect(c).toMatchObject({ lateStamped: 2, lateArrived: 2 })
  })

  it('attention events of a tab waiting after time-up are not edits', () => {
    const c = lateCounts(deadline, [{ ts: at(5), source: 'blur' }, { ts: at(6), source: 'focus' }], 2, at(6.1))
    expect(c.lateStamped).toBe(0)
  })

  it('untimed sessions count nothing', () => {
    expect(lateCounts(null, [input(100)], 1, at(100))).toEqual({ lateStamped: 0, lateArrived: 0, clockAheadMs: 0 })
  })

  it('uses the same +2 minute cutoff as the submit grace', () => {
    expect(DEADLINE_WRITE_GRACE_MS).toBe(120_000)
    expect(lateCounts(deadline, [input(2)], 1, at(2)).lateStamped).toBe(0)
    expect(lateCounts(deadline, [input(2.01)], 1, at(2.01)).lateStamped).toBe(1)
  })
})
