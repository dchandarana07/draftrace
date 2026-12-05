import { describe, expect, it } from 'vitest'
import { DeadlineSweepSchedule } from '../server/lib/deadlineSweepSchedule'

describe('deadline sweep failure scheduling', () => {
  it('advances past failed attempts and retries them after bounded backoff', () => {
    const schedule = new DeadlineSweepSchedule()
    schedule.finish('a', 'failed', 0)
    expect(schedule.cursor).toBe('a')
    expect(schedule.blocked(29_999)).toEqual(['a'])
    expect(schedule.blocked(30_000)).toEqual([])
    schedule.finish('a', 'failed', 30_000)
    expect(schedule.blocked(89_999)).toEqual(['a'])
    expect(schedule.blocked(90_000)).toEqual([])
    schedule.finish('a', 'sealed', 90_000)
    expect(schedule.blocked(0)).toEqual([])
  })
  it('caps retained failures and backoff duration while preserving traversal', () => {
    const schedule = new DeadlineSweepSchedule()
    for (let i = 0; i < 1010; i++) schedule.finish(String(i), 'failed', 0)
    expect(schedule.blocked(0)).toHaveLength(1000)
    expect(schedule.cursor).toBe('1009')
    for (let i = 0; i < 20; i++) schedule.finish('poison', 'failed', 0)
    expect(schedule.blocked(899_999)).toContain('poison')
    expect(schedule.blocked(900_000)).not.toContain('poison')
  })
})
