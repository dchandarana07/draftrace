/** Which channel an attention event was recorded on must be kept per event:
 *  a tab opened before the 2026-11-18 build keeps recording one unmarked
 *  stream (tab hidden or window focus loss) after the deploy, so a date cut
 *  cannot separate the measures. The server keeps the client's marker
 *  (detection_payload.attention: 'visibility' | 'window') on blur/focus
 *  events only, and drops anything else without refusing the batch. */
import { describe, expect, it, vi } from 'vitest'
import { eventShapeProblem } from '../src/lib/recorderQuarantine'

vi.mock('../server/db/client', () => ({ db: {}, pool: {} }))
const { storedEventMeta } = await import('../server/routes/sessions')

describe('attention marker at ingest', () => {
  it('keeps attention: visibility on blur and focus events', () => {
    expect(storedEventMeta({ source: 'blur', attention: 'visibility' })).toEqual({ attention: 'visibility' })
    expect(storedEventMeta({ source: 'focus', attention: 'visibility' })).toEqual({ attention: 'visibility' })
  })
  it('keeps attention: window (window focus lost while the tab stayed visible) apart from visibility', () => {
    expect(storedEventMeta({ source: 'blur', attention: 'window' })).toEqual({ attention: 'window' })
    expect(storedEventMeta({ source: 'focus', attention: 'window' })).toEqual({ attention: 'window' })
  })
  it('older builds (no marker) stay null', () => {
    expect(storedEventMeta({ source: 'blur' })).toBeNull()
  })
  it('drops the marker on any other event, and any other value, never refusing', () => {
    expect(storedEventMeta({ source: 'input', attention: 'visibility' })).toBeNull()
    expect(storedEventMeta({ source: 'input', attention: 'window' })).toBeNull()
    expect(storedEventMeta({ source: 'blur', attention: 'Window' })).toBeNull()
    expect(storedEventMeta({ source: 'focus', attention: 'tab' })).toBeNull()
    expect(storedEventMeta({ source: 'blur', attention: { evil: 1 } })).toBeNull()
    expect(storedEventMeta({ source: 'blur', attention: null })).toBeNull()
  })
  it('the per-event validation that can 400 a batch never looks at the marker', () => {
    const ev = { ts: 1_790_000_000_000, source: 'blur', delta: 0, steps: [], clientSeq: 4 }
    for (const attention of ['visibility', 'window', 'something-new', 42, { evil: 1 }, null, undefined]) {
      expect(eventShapeProblem({ ...ev, attention })).toBeNull()
    }
  })
  it('still keeps historyDir as before', () => {
    expect(storedEventMeta({ source: 'history', historyDir: 'undo' })).toEqual({ historyDir: 'undo' })
  })
})
