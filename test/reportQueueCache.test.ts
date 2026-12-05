/** The report's Previous/Next cache follows what the submissions list loaded. */
import { describe, expect, it } from 'vitest'
import {
  cachedReportQueue, invalidateReportQueue, patchReportQueuePolicy, primeReportQueue, queueAssignmentFor,
  reportQueuePosition,
} from '../src/components/ReportQueueNav'

type Rows = Parameters<typeof primeReportQueue>[1]
type Row = Rows['sessions'][number]
const row = (id: string, uncited: number, words: number, lastSeenAt: string): Row => ({
  id, title: id, startedAt: lastSeenAt, lastSeenAt, submittedAt: lastSeenAt, userHandle: id, userName: id,
  eventCount: 1, pasteCount: 0, lateEvents: 0, lateArrivals: 0, detectionScore: null, autoSubmitted: false,
  categoryWords: { typed: words }, categoryChars: { typed: 1000 * (1 - uncited), external_unattributed: 1000 * uncited },
  attempt: 1, attemptCount: 1,
})
// Review priority under the default policy: s2 (60% uncited), s3, s1. With a
// 150-word minimum, s2's 120 words get no band and it drops to the end.
const cls = (ids = ['s1', 's2', 's3']): Rows => ({
  sessions: [
    row('s1', 0, 300, '2026-11-01T10:00:00Z'),
    row('s2', 0.6, 120, '2026-11-02T10:00:00Z'),
    row('s3', 0.1, 300, '2026-11-03T10:00:00Z'),
  ].filter((r) => ids.includes(r.id)),
  policy: null,
})
const posOf = (id: string) => {
  const data = cachedReportQueue('A1')
  return data ? reportQueuePosition(data, '', id) : null
}

describe('report queue cache', () => {
  it('a list load replaces the queue, so a deleted attempt drops out', () => {
    primeReportQueue('A1', cls())
    expect(queueAssignmentFor('s2')).toBe('A1')
    expect(posOf('s3')).toMatchObject({ index: 1, total: 3, prev: 's2', next: 's1' })
    primeReportQueue('A1', cls(['s1', 's3']))
    expect(queueAssignmentFor('s2')).toBeNull()
    expect(posOf('s3')).toMatchObject({ index: 0, total: 2, prev: null, next: 's1' })
  })

  it('a policy save re-bands the cached queue for that assignment only', () => {
    primeReportQueue('A1', cls())
    expect(posOf('s2')).toMatchObject({ index: 0, total: 3 })
    patchReportQueuePolicy('B2', { minWords: 150 })
    expect(posOf('s2')).toMatchObject({ index: 0, total: 3 })
    patchReportQueuePolicy('A1', { minWords: 150 })
    expect(posOf('s2')).toMatchObject({ index: 2, total: 3, next: null })
  })

  it('invalidation forgets only the named assignment', () => {
    primeReportQueue('A1', cls())
    invalidateReportQueue('B2')
    expect(queueAssignmentFor('s1')).toBe('A1')
    invalidateReportQueue('A1')
    expect(queueAssignmentFor('s1')).toBeNull()
  })
})
