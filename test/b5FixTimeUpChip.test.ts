/** Review follow-up (item 29): timeUp is inferred from timing, so a Submit
 *  pressed in the last seconds before the limit reads the same. The report
 *  said so; the roster chip's tooltip stated it as fact. Both now carry the
 *  same caveat. */
import { describe, expect, it } from 'vitest'
import { attemptStatus, sealedChip, TIME_UP_CAVEAT } from '../src/lib/instructorUi'

describe('"time ran out" is hedged everywhere', () => {
  it('roster chip title', () => {
    expect(sealedChip({ autoSubmitted: false, timeUp: true }).title).toContain(TIME_UP_CAVEAT)
  })
  it('report status detail', () => {
    const at = '2026-11-20T15:00:00.000Z'
    const s = attemptStatus(
      { submittedAt: at, deadlineAt: at, timeUp: true } as Parameters<typeof attemptStatus>[0],
      { autoSubmitted: false } as Parameters<typeof attemptStatus>[1],
    )
    expect(s.detail).toContain(TIME_UP_CAVEAT)
  })
})
