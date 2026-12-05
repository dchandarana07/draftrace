/**
 * Why the recorder stopped for good, and what to tell the student.
 *
 * The recorder (src/hooks/useSessionRecorder.ts) treats 401/403/404/409 as
 * terminal: it stops sending, the editor goes read-only, and the unsent rows
 * stay in the browser's durable queue. Those four statuses cover very
 * different situations, and the old banner told everyone to reload — which
 * does nothing for a document that hit its recording limit, and can cost a
 * quiz student their attempt when their sign-in is gone (a fresh quiz
 * identity is a fresh attempt). The cause decides the advice.
 *
 * The server's bodies (server/lib/ingestQuota.ts SESSION_EVENT_LIMIT,
 * server/lib/assignmentGate.ts, server/routes/sessions.ts,
 * server/middleware/currentUser.ts, server/middleware/sameOrigin.ts) carry a
 * machine `code`; `api` attaches it to the thrown Error. Older errors without
 * one fall back to the message text.
 */

import { isSetAsideMarker } from './sessionMetrics'
import { clock, when as whenAt } from './dateFormat'

export type RecorderStopReason =
  /** 409 session_locked: this attempt was already submitted (another tab or device). */
  | 'submitted'
  /** 409 session_event_limit: the document is full; no retry can succeed. */
  | 'limit'
  /** 403 assignment_closed / deadline_passed: the window or the time limit ended. */
  | 'closed'
  /** 401: the browser is no longer signed in as this student. */
  | 'signed_out'
  /** 403 code_assignment: the assignment became a coding assignment (server/routes/sessions.ts). */
  | 'code_assignment'
  /** 404, 403 forbidden/cross_site, anything else terminal: not reachable as this account. */
  | 'unavailable'

export function classifyRecorderStop(err: unknown): RecorderStopReason {
  const e = (err ?? {}) as { message?: unknown; status?: unknown; code?: unknown }
  const message = typeof e.message === 'string' ? e.message : String(err ?? '')
  const statusMatch = /^(\d{3})\b/.exec(message)
  const status = typeof e.status === 'number' ? e.status : statusMatch ? Number(statusMatch[1]) : null
  const code = typeof e.code === 'string' ? e.code : null
  if (code === 'session_event_limit' || (status === 409 && /recording limit/i.test(message))) return 'limit'
  if (code === 'session_locked' || (status === 409 && /submitted|locked/i.test(message))) return 'submitted'
  if (code === 'assignment_closed' || code === 'deadline_passed'
    || (status === 403 && /closed|time is up/i.test(message))) return 'closed'
  if (status === 401) return 'signed_out'
  if (code === 'code_assignment' || (status === 403 && /coding assignment/i.test(message))) return 'code_assignment'
  return 'unavailable'
}

/**
 * A recorded tab departure or return (the recorder's 'blur' / 'focus'
 * attention events, no steps). Not something the student wrote: one left
 * unsent when the assignment closed means no writing is missing, so the
 * "changes did not reach the server" copy below counts only the others.
 * Set-aside markers are treated the same way.
 */
export function isAttentionOnly(ev: { source?: unknown; steps?: unknown } | null | undefined): boolean {
  if (!ev) return false
  // A set-aside marker (recorderQuarantine setAsideMarker) is not a change
  // either: it only says one was kept back, and the student is told about
  // that change by the set-aside notice already.
  if (isSetAsideMarker(ev)) return !Array.isArray(ev.steps) || ev.steps.length === 0
  if (ev.source !== 'blur' && ev.source !== 'focus') return false
  return !Array.isArray(ev.steps) || ev.steps.length === 0
}

export type RecorderStoppedCopy = {
  /** One short line for the save chip. */
  chip: string
  /** The banner text: what happened, whether work is safe, what to do. */
  message: string
  /** Offer "Reload page": only where a reload can actually help. */
  offerReload: boolean
  /** Offer "Check submission status" (the writing workspace only). */
  offerCheckSubmission: boolean
}

/**
 * Student-facing text for a stopped recorder. `where` picks the vocabulary:
 * the quiz page never talks about "recording" (a blind exercise does not
 * describe its mechanics) — it says "saving", like its save chip.
 */
export function recorderStoppedCopy(
  reason: RecorderStopReason, where: 'document' | 'quiz',
  /** Changes still waiting to be sent when the recorder stopped
   *  (recording.pendingChangeCount(): edits only, not tab departures and
   *  returns). Only the 'closed' copy uses it: "everything
   *  saved before then is kept" is true, but must not read as if the unsent
   *  changes were among it. */
  unsent = 0,
): RecorderStoppedCopy {
  const quiz = where === 'quiz'
  const notSent = unsent > 0
    ? ` ${unsent === 1 ? 'One change' : `${unsent} changes`} made in this browser ${quiz ? 'had not been saved when time ran out' : 'had not reached the server when the assignment closed'}; ${unsent === 1 ? 'it is' : 'they are'} still on your screen and kept in this browser, but not in ${quiz ? 'your saved answers' : 'your writing history'}.`
    : ''
  const keep = quiz ? 'Download your answers to keep a copy' : 'Download your text to keep a copy'
  switch (reason) {
    case 'submitted':
      return quiz
        ? {
          chip: 'Already submitted',
          message: 'This quiz attempt has already been submitted, so it can no longer be changed. '
            + `${keep}, then reload this page: it confirms your answers are in and lets you download what was submitted.`,
          offerReload: true,
          offerCheckSubmission: false,
        }
        : {
          chip: 'Already submitted',
          message: 'This attempt has already been submitted (perhaps from another tab or device), so it can '
            + `no longer be changed and is now read-only. ${keep} of what is on screen, then check the submission status.`,
          offerReload: false,
          offerCheckSubmission: true,
        }
    case 'limit':
      return {
        chip: quiz ? 'Not saving — limit reached' : 'Recording limit reached',
        message: quiz
          ? 'This quiz has reached its size limit, so new changes cannot be saved and editing is paused. '
            + `Reloading will not change this. ${keep}, and tell your instructor. Changes not yet saved stay in this browser.`
          : 'This document has reached its recording limit, so new changes cannot be recorded and it is now read-only. '
            + `Reloading will not change this. ${keep}, and contact your instructor. Changes not yet sent stay in this browser.`,
        offerReload: false,
        offerCheckSubmission: false,
      }
    case 'closed':
      return {
        chip: quiz ? 'Time is up' : 'Assignment closed',
        message: quiz
          ? `Time is up for this attempt, so new changes cannot be saved. What was saved before then is kept.${notSent} `
            + `${keep}.`
          : 'This assignment has closed, so new changes cannot be saved and the document is now read-only. '
            + `Everything saved before then is kept.${notSent} ${keep}, and contact your instructor if you need more time.`,
        offerReload: false,
        offerCheckSubmission: false,
      }
    case 'signed_out':
      return quiz
        ? {
          chip: 'Not saving — signed out',
          message: 'This browser is no longer signed in to your quiz, so new changes cannot be saved and editing is paused. '
            + `${keep} first. Reloading may start a new attempt, so tell your instructor what happened.`,
          offerReload: false,
          offerCheckSubmission: false,
        }
        : {
          chip: 'Not saving — signed out',
          message: 'You have been signed out, so new changes cannot be saved and the document is now read-only. '
            + `${keep}, then open DraftTrace again from your course page.`,
          offerReload: false,
          offerCheckSubmission: false,
        }
    case 'code_assignment':
      return {
        chip: 'Now a coding assignment',
        message: `This assignment is now a coding assignment, so ${quiz ? 'new changes cannot be saved here and editing is paused' : 'this document can no longer be saved and is now read-only'}. `
          + `Reloading will not change this. ${quiz ? 'Your answers here are' : 'What you wrote here is'} only in this browser. ${keep}, then open the coding assignment from your course.`,
        offerReload: false,
        offerCheckSubmission: false,
      }
    case 'unavailable':
    default:
      return {
        chip: 'Not saving',
        message: (quiz
          ? 'This quiz attempt is no longer available to this browser, so new changes cannot be saved and editing is paused. '
          : 'This document is no longer available to your account, so new changes cannot be saved and it is now read-only. ')
          + `${keep} first, then reload the page.`,
        offerReload: true,
        offerCheckSubmission: !quiz,
      }
  }
}

/**
 * Opening a writing document whose assignment has since become a coding assignment
 * (useWorkspaceSession): the server takes nothing more for it, so retrying cannot help.
 */
export const CODE_ASSIGNMENT_OPEN_COPY =
  'This assignment is now a coding assignment, so this document can no longer be saved and writing is paused. '
  + 'What you wrote here is only in this browser: download the copy below, then open the coding assignment from your course.'

/**
 * Opening a writing document whose assignment closed while this browser
 * still held changes the server never received (useWorkspaceSession). The
 * server refuses them now, so retrying cannot help unless the instructor
 * reopens or extends the assignment; the student is told what happened and
 * where the changes are, not to check their connection.
 */
export function closedWithUnsentCopy(unsent: number, since: number | null, now = Date.now()): string {
  const what = unsent === 1 ? 'One change' : unsent > 1 ? `${unsent} changes` : 'Some changes'
  const it = unsent === 1 ? 'it' : 'them'
  let when = ''
  if (since !== null && Number.isFinite(since)) {
    const at = new Date(since)
    const sameDay = at.toDateString() === new Date(now).toDateString()
    when = ` after ${sameDay ? clock(at) : whenAt(at, now)}`
  }
  return `This assignment has closed. ${what} made in this browser${when} did not reach the server before it closed, `
    + `so ${unsent === 1 ? 'it is' : 'they are'} not in your writing history. ${unsent === 1 ? 'It is' : 'They are'} kept in this browser: `
    + `download the copy below to keep ${it}, and contact your instructor if you need more time. `
    + 'Writing is paused here; Retry checks again, for example after your instructor reopens the assignment.'
}
