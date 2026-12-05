/**
 * Item 24 (contract C2), the report side: the status reads the assignment's
 * close time from the detail response, and a report that is not final
 * decides what to do with a newer copy (ignore / hold behind Refresh /
 * replace the report).
 */
import { describe, expect, it } from 'vitest'
import { detailFingerprint, liveRefreshAction, statusInput, type LiveDetail } from '../src/components/reportEvidence'
import { attemptStatus, LATE_WRITE_GRACE_MS } from '../src/lib/instructorUi'

const T0 = Date.parse('2026-11-20T15:00:00Z')
function detail(over: Partial<LiveDetail> & { events?: LiveDetail['events'] } = {}): LiveDetail {
  return {
    session: { submittedAt: null, deadlineAt: null },
    submission: null,
    events: [{ id: 1, ts: T0 - 60_000 }, { id: 2, ts: T0 - 30_000 }],
    snapshots: [{}], sources: [], chatMessages: [],
    assignmentLockAt: null,
    ...over,
  }
}

describe('the report status reads the close time from the detail (item 24)', () => {
  const closed = detail({ assignmentLockAt: new Date(T0).toISOString() })
  it('after the close plus the grace: closed, never "will change as they keep working"', () => {
    const s = attemptStatus(statusInput(closed), closed.submission, T0 + LATE_WRITE_GRACE_MS + 1_000)
    expect(s.final).toBe(true)
    expect(s.detail).not.toMatch(/keep working/)
    expect(s.detail).toMatch(/^Not submitted\. The assignment closed on /)
  })
  it('during the grace: not final, and says so without "keep working"', () => {
    const s = attemptStatus(statusInput(closed), closed.submission, T0 + 60_000)
    expect(s.final).toBe(false)
    expect(s.detail).not.toMatch(/keep working/)
  })
  it('a lock time on the session itself (older shape) is read too', () => {
    const d = detail({ session: { submittedAt: null, assignmentLockAt: new Date(T0).toISOString() } })
    expect(statusInput(d).assignmentLockAt).toBe(new Date(T0).toISOString())
  })
  it('no lock time: in progress as before', () => {
    expect(attemptStatus(statusInput(detail()), null, T0).kind).toBe('in_progress')
  })
})

describe('a newer copy while the report is not final', () => {
  const now = T0
  const loaded = detail()
  it('nothing the report shows changed: ignored', () => {
    expect(liveRefreshAction(loaded, detail(), now)).toBe('ignore')
    expect(detailFingerprint(loaded)).toBe(detailFingerprint(detail()))
  })
  it('more writing, still not final: held behind Refresh', () => {
    const more = detail({ events: [...loaded.events, { id: 3, ts: T0 - 1_000 }] })
    expect(liveRefreshAction(loaded, more, now)).toBe('hold')
  })
  it('submitted since: replaces the report', () => {
    const done = detail({ session: { submittedAt: new Date(T0).toISOString() }, submission: { autoSubmitted: false } })
    expect(liveRefreshAction(loaded, done, now)).toBe('apply')
  })
  it('the assignment closed while open: the last draft replaces the report', () => {
    const more = detail({ events: [...loaded.events, { id: 3, ts: T0 - 1_000 }] })
    expect(liveRefreshAction(loaded, more, now, true)).toBe('apply')
    expect(liveRefreshAction(loaded, detail(), now, true)).toBe('ignore')
  })
})
