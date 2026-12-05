/**
 * A stopped recorder must tell the student the truth about the cause. The old
 * banner said "reload this page" for every terminal response — useless for a
 * document that hit its recording limit (a 409 that no retry can clear), and
 * on a quiz with a lost sign-in a reload mints a new identity and attempt.
 * The errors below are built from the server's own response bodies.
 */
import { describe, expect, it, vi } from 'vitest'
vi.mock('../server/db/client', () => ({ db: {} }))
import { SESSION_EVENT_LIMIT } from '../server/lib/ingestQuota'
import { assignmentWriteBlock, deadlineBlock } from '../server/lib/assignmentGate'
import { classifyRecorderStop, recorderStoppedCopy, type RecorderStopReason } from '../src/lib/recorderStopped'

/** What src/lib/api.ts `http` throws for a non-OK JSON response. */
const apiError = (status: number, body: { error?: string; code?: string }) =>
  Object.assign(new Error(`${status} ${body.error ?? JSON.stringify(body)}`), { status, code: body.code })
/** The same error from an older client build that carried no code. */
const bareError = (status: number, body: { error?: string }) => new Error(`${status} ${body.error ?? ''}`)

const closedBody = assignmentWriteBlock({ published: 'true', unlockAt: null, lockAt: new Date(Date.now() - 24 * 3_600_000) }, 'grace')!.body as { error: string; code: string }
const deadlineBody = deadlineBlock(new Date(Date.now() - 24 * 3_600_000), 'ingest')!.body as { error: string; code: string }
const sealedBody = { error: 'session already submitted — this attempt is locked. Start a new attempt to keep working.', code: 'session_locked' }

describe('classifyRecorderStop', () => {
  const cases: Array<[string, number, { error?: string; code?: string }, RecorderStopReason]> = [
    ['recording limit', 409, SESSION_EVENT_LIMIT, 'limit'],
    ['already submitted', 409, sealedBody, 'submitted'],
    ['assignment closed', 403, closedBody, 'closed'],
    ['quiz deadline', 403, deadlineBody, 'closed'],
    ['signed out', 401, { error: 'not logged in' }, 'signed_out'],
    ['not this account', 403, { error: 'forbidden' }, 'unavailable'],
    ['cross-site refusal', 403, { error: 'cross-site request refused', code: 'cross_site' }, 'unavailable'],
    ['session gone', 404, { error: 'session not found' }, 'unavailable'],
    ['now a coding assignment', 403, { error: 'This is a coding assignment. Open it from your course or its link.', code: 'code_assignment' }, 'code_assignment'],
  ]
  it.each(cases)('%s (with code)', (_name, status, body, reason) => {
    expect(classifyRecorderStop(apiError(status, body))).toBe(reason)
  })
  it.each(cases)('%s (message only)', (_name, status, body, reason) => {
    expect(classifyRecorderStop(bareError(status, body))).toBe(reason)
  })
  it('the two 409s are told apart', () => {
    expect(classifyRecorderStop(apiError(409, SESSION_EVENT_LIMIT))).not.toBe(classifyRecorderStop(apiError(409, sealedBody)))
  })
  it('anything unrecognised is "unavailable", never a throw', () => {
    expect(classifyRecorderStop(undefined)).toBe('unavailable')
    expect(classifyRecorderStop('boom')).toBe('unavailable')
  })
})

describe('recorderStoppedCopy', () => {
  const reasons: RecorderStopReason[] = ['submitted', 'limit', 'closed', 'signed_out', 'code_assignment', 'unavailable']
  it('a document whose assignment became a coding assignment says so and where to go, not "reload"', () => {
    const c = recorderStoppedCopy('code_assignment', 'document')
    expect(c.message).toBe('This assignment is now a coding assignment, so this document can no longer be saved and is now read-only. '
      + 'Reloading will not change this. What you wrote here is only in this browser. Download your text to keep a copy, then open the coding assignment from your course.')
    expect([c.chip, c.offerReload, c.offerCheckSubmission]).toEqual(['Now a coding assignment', false, false])
  })
  it('never tells a student to reload when reloading cannot help', () => {
    for (const where of ['document', 'quiz'] as const) {
      const limit = recorderStoppedCopy('limit', where)
      expect(limit.offerReload).toBe(false)
      expect(limit.message).toMatch(/Reloading will not change this/)
      expect(limit.message).toMatch(/instructor/)
      expect(recorderStoppedCopy('closed', where).offerReload).toBe(false)
      expect(recorderStoppedCopy('signed_out', where).offerReload).toBe(false)
    }
    // A quiz reload after a lost sign-in can start a fresh attempt: the copy
    // puts the download first and says so.
    expect(recorderStoppedCopy('signed_out', 'quiz').message).toMatch(/first.*may start a new attempt/)
  })
  it('always offers a way to keep the text', () => {
    for (const reason of reasons) {
      expect(recorderStoppedCopy(reason, 'document').message).toMatch(/Download your text/)
      expect(recorderStoppedCopy(reason, 'quiz').message).toMatch(/Download your answers/)
    }
  })
  it('a submitted document points at the submission, not a reload', () => {
    const c = recorderStoppedCopy('submitted', 'document')
    expect(c.offerCheckSubmission).toBe(true)
    expect(c.offerReload).toBe(false)
  })
  it('the quiz copy never describes recording (blind-quiz vocabulary)', () => {
    for (const reason of reasons) {
      const c = recorderStoppedCopy(reason, 'quiz')
      expect(`${c.chip} ${c.message}`).not.toMatch(/record/i)
    }
  })
})
