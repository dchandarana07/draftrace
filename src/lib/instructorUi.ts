/**
 * Pure decisions behind the instructor screens — no React, no fetch — so the
 * wording each state gets is testable without a browser or a database.
 */
import { when as whenAt } from './dateFormat'


// ── Assignment list: publish state, availability, student link ─────────────

export type AssignmentControlFields = {
  id: string
  mode?: string | null
  entryToken?: string | null
  published: string | null
  unlockAt?: string | null
  lockAt?: string | null
  canvasAssignmentId?: number | null
}

/** Only an explicit 'false' is unpublished — the same rule as the server's
 *  windowState. A null (older / Canvas-launched rows) counts as published. */
export function isPublished(a: Pick<AssignmentControlFields, 'published'>): boolean {
  return a.published !== 'false'
}

/** The anonymous student entry link. Quizzes and coding assignments have one. */
export function quizLink(origin: string, a: Pick<AssignmentControlFields, 'mode' | 'entryToken'>): string | null {
  if (!a.entryToken || (a.mode !== 'quiz' && a.mode !== 'code')) return null
  return `${origin}/${a.mode === 'code' ? 'c' : 'q'}/${a.entryToken}`
}

/** Whether a Canvas sync rewrites this row's `published` from Canvas. It
 *  does for Canvas-linked writing assignments and quizzes. It does not for a
 *  coding assignment: server/lib/canvasSync.ts copies only the Canvas ids and
 *  the due date onto a code row, so DraftTrace owns its publish state. */
export function publishSyncedFromCanvas(a: Pick<AssignmentControlFields, 'mode' | 'canvasAssignmentId'>): boolean {
  return a.canvasAssignmentId != null && a.mode !== 'code'
}

/** Publish state is editable here unless Canvas owns it: a Canvas sync
 *  rewrites `published` on a Canvas-linked writing row, so a local toggle
 *  would be silently undone. A coding assignment's is always set here. */
export function canTogglePublish(a: Pick<AssignmentControlFields, 'id' | 'canvasAssignmentId'> & { mode?: string | null }): boolean {
  return a.id !== 'unassigned' && !publishSyncedFromCanvas(a)
}

/** A short line beside the state chip, or null. A Canvas-linked coding
 *  assignment that is unpublished here stays shut even when it is published
 *  in Canvas, and instructors expect Canvas to open it. */
export function publishNote(a: Pick<AssignmentControlFields, 'mode' | 'canvasAssignmentId' | 'published'>): string | null {
  if (a.mode === 'code' && a.canvasAssignmentId != null && !isPublished(a)) {
    return 'Publishing in Canvas does not open it here. Publish it here too.'
  }
  return null
}

/** The tooltip suffix on the state chip, only where Canvas really sets it. */
export function publishChipSuffix(a: Pick<AssignmentControlFields, 'id' | 'mode' | 'canvasAssignmentId'>): string {
  return a.id !== 'unassigned' && publishSyncedFromCanvas(a) ? ' Publish state for this assignment is managed in Canvas.' : ''
}

export type Availability = {
  state: 'unpublished' | 'locked_until' | 'closed' | 'open'
  label: string
  /** What a student who opens the link sees right now. */
  detail: string
}

/** Mirrors server/lib/assignmentGate.ts windowState: unpublished wins over the
 *  window, so an unpublished quiz stays shut even after its open time. */
export function availability(
  a: Pick<AssignmentControlFields, 'published' | 'unlockAt' | 'lockAt'>,
  now: number = Date.now(),
): Availability {
  const unlock = a.unlockAt ? new Date(a.unlockAt).getTime() : null
  const lock = a.lockAt ? new Date(a.lockAt).getTime() : null
  const when = (ms: number) => whenAt(ms, now)
  if (!isPublished(a)) {
    return {
      state: 'unpublished',
      label: 'Unpublished',
      detail: 'Students cannot start. It stays closed until you publish it, whatever the open time says.',
    }
  }
  if (unlock != null && unlock > now) {
    return { state: 'locked_until', label: `Opens ${when(unlock)}`, detail: 'Published. Students see a waiting screen until the open time.' }
  }
  if (lock != null && lock < now) {
    return { state: 'closed', label: `Closed ${when(lock)}`, detail: 'Published, but the close time has passed. Students can no longer start.' }
  }
  return {
    state: 'open',
    label: lock != null ? `Open until ${when(lock)}` : 'Open',
    detail: 'Published and open. Students can start now.',
  }
}

// ── Unpublish confirmation ─────────────────────────────────────────────────

/** Tooltip on the Unpublish button (shared by quizzes and writing
 *  assignments, hence "may"). A writing assignment's session open uses the
 *  strict gate, so a student who reloads cannot get back in; a quiz attempt
 *  already under way does resume (quizAttemptAccess). */
export const UNPUBLISH_TOOLTIP =
  'Stop new students from starting. Pages already open keep recording; a student who reloads may not be able to continue until you publish again.'

/** A coding attempt already under way is not affected by unpublishing: its
 *  entry route reopens it in any window state (routes/code.ts), and its event
 *  and submit gates use the 'grace' mode, which ignores publish state. Its
 *  own time limit and the close time still apply. */
export const UNPUBLISH_TOOLTIP_CODE =
  'Stop new students from starting. Students who already started can keep working and submit.'

export function unpublishTooltip(mode?: string | null): string {
  return mode === 'code' ? UNPUBLISH_TOOLTIP_CODE : UNPUBLISH_TOOLTIP
}

/** The Unpublish confirmation. It must not promise more than the server does:
 *  event ingestion and submit of an existing attempt pass the 'grace' gate
 *  while unpublished, but /start (quiz) and session open (assignment) use the
 *  'strict' gate. A QUIZ attempt already under way is the exception: /start
 *  resumes it while unpublished (quizAttemptAccess in server/lib/
 *  assignmentGate.ts), before its own deadline and the closing time, so a
 *  reloaded quiz page continues. A writing assignment's does not. */
export function unpublishConfirmText(a: { title: string; mode?: string | null; inProgress: number }): string {
  const head = `Unpublish “${a.title}”? Students will not be able to start until you publish it again.`
  if (a.inProgress <= 0) return head
  const n = a.inProgress
  if (a.mode === 'code') {
    const has = `${n} student${n === 1 ? ' has an attempt' : 's have attempts'} in progress.`
    return `${head} ${has} Their work keeps being recorded, and they can reopen it and submit, within any time limit and before the assignment closes. Only new attempts are stopped.`
  }
  const who = `${n} student${n === 1 ? ' is' : 's are'} still working.`
  const open = ' Their writing keeps being recorded and they can submit as long as their page stays open, but Ask AI and adding sources stop.'
  const reload = a.mode === 'quiz'
    ? ' Anyone whose page reloads can continue their attempt and submit within their own time limit and before the quiz closes; their quiz clock keeps running.'
    : ' Anyone who reloads or leaves the page may not be able to get back in until you publish again.'
  return `${head} ${who}${open}${reload}`
}

// ── New-quiz form validation ───────────────────────────────────────────────

export type QuizFormInput = {
  title: string
  questions: string[]
  timeLimit: string
  wordTarget: string
  /** datetime-local values ('' = not set) */
  unlockAt: string
  lockAt: string
}

/** First problem with the form in plain language, or null when it can be sent.
 *  Limits match parseAssignmentBody on the server. */
export function validateQuizForm(f: QuizFormInput): string | null {
  if (!f.title.trim()) return 'Give the quiz a title.'
  if (f.title.trim().length > 300) return 'The title is too long (300 characters at most).'
  const qs = f.questions.map((q) => q.trim()).filter(Boolean)
  if (qs.length === 0) return 'Add at least one question.'
  if (qs.length > 20) return 'A quiz can have at most 20 questions.'
  if (!f.timeLimit.trim()) return 'Set a time limit. A quiz needs one so it can submit itself when time runs out.'
  const t = Number(f.timeLimit)
  if (!Number.isInteger(t) || t < 1 || t > 480) return 'The time limit must be a whole number of minutes between 1 and 480.'
  if (f.wordTarget.trim()) {
    const w = Number(f.wordTarget)
    if (!Number.isInteger(w) || w < 1 || w > 50_000) return 'The word target must be a whole number between 1 and 50,000, or left blank.'
  }
  const unlock = f.unlockAt ? new Date(f.unlockAt).getTime() : null
  const lock = f.lockAt ? new Date(f.lockAt).getTime() : null
  if (unlock != null && Number.isNaN(unlock)) return 'The open time is not a valid date.'
  if (lock != null && Number.isNaN(lock)) return 'The close time is not a valid date.'
  if (unlock != null && lock != null && lock <= unlock) return 'The close time must be after the open time.'
  return null
}

// ── Report: is this attempt final? ─────────────────────────────────────────

/** How long after an assignment's close time edits and a submit of an
 *  attempt already under way are still accepted. The same value as the
 *  server's LATE_WRITE_GRACE_MS (server/lib/assignmentGate.ts); a test pins
 *  them together. The student page uses it to say until when they can still
 *  submit. */
export const LATE_WRITE_GRACE_MS = 15 * 60_000

export type AttemptStatus = {
  kind:
    | 'submitted'
    | 'time_up'
    | 'auto_submitted'
    | 'auto_submitted_incomplete'
    | 'closed_unsubmitted'
    | 'in_progress'
    | 'awaiting_seal'
  /** Same vocabulary as the submissions list. */
  label: string
  detail: string
  /** False while the student can still change the text. */
  final: boolean
  tone: 'good' | 'watch' | 'neutral'
}

/** The deadline sweeper seals an attempt whose replay keeps skipping steps
 *  after a few retries, and marks it autoSubmitted + replayMismatch. (For a
 *  student-pressed submission replayMismatch means something else — the
 *  replay differs from the submitted text — and is not this state.) Read
 *  defensively: older payloads do not carry replayMismatch. */
export function isIncompleteAutoSeal(
  submission: { autoSubmitted?: boolean | null; replayMismatch?: boolean | null } | null | undefined,
): boolean {
  return !!submission?.autoSubmitted && submission.replayMismatch === true
}

export const AUTO_SEAL_INCOMPLETE_LABEL = 'Auto-submitted from an incomplete record'
export const TIME_UP_LABEL = 'Handed in automatically when time ran out'
/** timeUp is read from timing alone (lib/submitTrigger.ts): a Submit the
 *  student pressed just before the limit is counted the same way. */
export const TIME_UP_CAVEAT = 'A Submit pressed in the last few seconds looks the same here.'

const ms = (iso: string | null | undefined): number | null => {
  if (!iso) return null
  const t = new Date(iso).getTime()
  return Number.isFinite(t) ? t : null
}

/** True when an attempt was never submitted and its assignment closed more
 *  than LATE_WRITE_GRACE_MS ago: the server takes no more edits, so what is
 *  recorded is the last draft. Not for a timed attempt whose own deadline has
 *  passed (the deadline sweeper still seals that one). Read defensively:
 *  older servers send no assignmentLockAt. */
export function isClosedUnsubmitted(
  row: { submittedAt: string | null; deadlineAt?: string | null; assignmentLockAt?: string | null },
  now: number = Date.now(),
): boolean {
  if (row.submittedAt) return false
  const lock = ms(row.assignmentLockAt)
  if (lock == null || now <= lock + LATE_WRITE_GRACE_MS) return false
  const deadline = ms(row.deadlineAt)
  return !(deadline != null && deadline <= now)
}

/** Roster status chip for a sealed row. */
export function sealedChip(row: { autoSubmitted?: boolean | null; replayMismatch?: boolean | null; timeUp?: boolean | null }): {
  label: string
  title: string | undefined
  tone: 'auto' | 'incomplete' | 'submitted' | 'time'
} {
  if (isIncompleteAutoSeal(row)) {
    return {
      label: 'auto-sealed · incomplete',
      title: 'Time ran out and the student never pressed Submit. Some recorded steps could not be replayed, so the sealed text may be missing edits. This alone is not evidence about the student — check the recorded events before grading.',
      tone: 'incomplete',
    }
  }
  if (row.autoSubmitted) {
    return {
      label: 'auto-sealed',
      title: 'Time ran out — sealed automatically from the recorded writing; the student never pressed Submit.',
      tone: 'auto',
    }
  }
  if (row.timeUp === true) {
    return {
      label: 'time ran out',
      title: `${TIME_UP_LABEL}. The quiz page handed in the student's writing at the time limit. ${TIME_UP_CAVEAT}`,
      tone: 'time',
    }
  }
  return { label: 'submitted', title: undefined, tone: 'submitted' }
}

/** Roster chip for a row nobody submitted. */
export function unsubmittedChip(
  row: { submittedAt: string | null; deadlineAt?: string | null; assignmentLockAt?: string | null },
  now: number = Date.now(),
): { label: string; title: string | undefined; closed: boolean } {
  if (isClosedUnsubmitted(row, now)) {
    const at = whenAt(row.assignmentLockAt as string, now)
    return {
      label: 'not submitted · closed',
      title: `Not submitted. The assignment closed on ${at}; this is the last draft recorded.`,
      closed: true,
    }
  }
  return { label: 'in progress', title: undefined, closed: false }
}

/**
 * What the report says about whether this attempt is final.
 *
 * `session` takes two optional fields from the instructor detail response
 * (server-derived, absent on older servers): `assignmentLockAt`, the
 * assignment's close time, and `timeUp`, true when a timed attempt was
 * handed in at its time limit without the sweeper. Pass them in with the
 * session: attemptStatus({ ...detail.session, assignmentLockAt, timeUp }, ...).
 */
export function attemptStatus(
  session: {
    submittedAt: string | null
    deadlineAt?: string | null
    assignmentLockAt?: string | null
    timeUp?: boolean | null
  },
  submission: { autoSubmitted?: boolean | null; replayMismatch?: boolean | null } | null,
  now: number = Date.now(),
): AttemptStatus {
  const at = (iso: string) => whenAt(iso, now)
  if (session.submittedAt) {
    if (isIncompleteAutoSeal(submission)) {
      return {
        kind: 'auto_submitted_incomplete',
        label: AUTO_SEAL_INCOMPLETE_LABEL,
        detail: `Time ran out and the student never pressed Submit. The deadline sweeper sealed this attempt on ${at(session.submittedAt)}, but some recorded steps could not be replayed, so the sealed text may be missing edits the student made. This alone is not evidence about the student. Check the recorded events before grading.`,
        final: true,
        tone: 'watch',
      }
    }
    if (submission?.autoSubmitted) {
      return {
        kind: 'auto_submitted',
        label: 'Auto-submitted at the deadline',
        detail: `Time ran out and the student never pressed Submit. Sealed automatically from the recorded writing on ${at(session.submittedAt)}.`,
        final: true,
        tone: 'watch',
      }
    }
    if (session.timeUp === true) {
      return {
        kind: 'time_up',
        label: TIME_UP_LABEL,
        detail: `The quiz page handed in the student's writing when the time limit ran out, on ${at(session.submittedAt)}. ${TIME_UP_CAVEAT}`,
        final: true,
        tone: 'neutral',
      }
    }
    return {
      kind: 'submitted',
      label: 'Submitted',
      detail: `The student submitted this attempt on ${at(session.submittedAt)}.`,
      final: true,
      tone: 'good',
    }
  }
  const deadline = ms(session.deadlineAt)
  if (deadline != null && deadline <= now) {
    return {
      kind: 'awaiting_seal',
      label: 'Time is up — not sealed yet',
      detail: `The deadline passed on ${at(session.deadlineAt as string)} and nothing was submitted. The attempt is sealed automatically shortly after the deadline; until then late-arriving edits can still land, so this report is not final.`,
      final: false,
      tone: 'neutral',
    }
  }
  if (isClosedUnsubmitted(session, now)) {
    return {
      kind: 'closed_unsubmitted',
      label: 'Not submitted — assignment closed',
      detail: `Not submitted. The assignment closed on ${at(session.assignmentLockAt as string)}; this is the last draft recorded.`,
      // The server takes no more edits for it, so the text cannot change.
      final: true,
      tone: 'neutral',
    }
  }
  const lock = ms(session.assignmentLockAt)
  const closing = lock != null && lock <= now
  return {
    kind: 'in_progress',
    label: 'In progress — not final',
    detail: closing
      ? `The student has not submitted. The assignment closed on ${at(session.assignmentLockAt as string)}. Edits and a submit can still arrive until ${whenAt(lock + LATE_WRITE_GRACE_MS, now)}, so this report is not final yet.`
      : 'The student has not submitted. This report shows the writing recorded so far and will change as they keep working.' +
        (deadline != null ? ` Time runs out ${at(session.deadlineAt as string)}.` : ''),
    final: false,
    tone: 'neutral',
  }
}

// ── Report: the attribution empty state ────────────────────────────────────

/** What the Attribution section may truthfully say when there are no pastes. */
export function noPasteMessage(counts: { events: number; aiInserts: number }): { text: string; clean: boolean } {
  if (counts.events === 0) return { text: 'No writing activity was recorded for this attempt, so there is nothing to attribute.', clean: false }
  if (counts.aiInserts > 0) {
    const n = counts.aiInserts
    return { text: `No pastes recorded. ${n} Ask AI insert${n === 1 ? ' is' : 's are'} listed under Ask AI.`, clean: false }
  }
  return { text: 'No pastes or Ask AI inserts were recorded in this attempt.', clean: true }
}

// ── Access states ──────────────────────────────────────────────────────────

/** api.ts throws `"<status> <detail>"`. A 401 means the sign-in is gone
 *  (expired cookie, or a revoked instructor code). */
export function isSignedOutError(message: string): boolean {
  return /^401\b/.test(message)
}

/** What the signed-out notice may offer. /api/auth/admin-login answers a raw
 *  JSON 404 when ADMIN_LOGIN_TOKEN is not configured (a Canvas-only
 *  deployment), and instructor codes cannot work there either, so the code
 *  button is shown only once the server confirms code sign-in is on. While
 *  that is unknown (null: pending, or the check could not reach the server)
 *  the copy names both paths without claiming which one this server has. */
export function signedOutCopy(codeSignIn: boolean | null): {
  main: string
  codeButton: boolean
  hint: string | null
} {
  if (codeSignIn === true) {
    return {
      main: 'This page is for instructors. Sign in with the sign-in code your administrator gave you. If your code was replaced or revoked, ask them for a new one.',
      codeButton: true,
      hint: 'Using DraftTrace through Canvas? Open it from your Canvas course instead — that signs you in automatically.',
    }
  }
  if (codeSignIn === null) {
    return {
      main: 'This page is for instructors. Open DraftTrace from your Canvas course, or from the sign-in link your administrator gave you. If you were signed in before, that sign-in has ended.',
      codeButton: false,
      hint: null,
    }
  }
  return {
    main: 'This page is for instructors. Open DraftTrace from your Canvas course to sign in — that signs you in automatically. If you were signed in before, that sign-in has ended.',
    codeButton: false,
    hint: null,
  }
}

/** Read the code sign-in flag: from /api/auth/me when the server reports it,
 *  otherwise by asking the sign-in form itself (a plain GET with no token
 *  only renders the form or 404s; it never signs anyone in). */
export async function detectCodeSignIn(
  fetchImpl: typeof fetch,
  me: () => Promise<{ codeSignIn?: boolean }>,
): Promise<boolean | null> {
  try {
    const r = await me()
    if (typeof r.codeSignIn === 'boolean') return r.codeSignIn
  } catch { /* fall through to the probe */ }
  try {
    const res = await fetchImpl('/api/auth/admin-login', {
      method: 'GET',
      credentials: 'same-origin',
      headers: { Accept: 'text/html' },
    })
    if (res.ok) return true
    // Only the route's own "not found" means disabled; a 5xx or a proxy
    // error says nothing either way.
    return res.status === 404 ? false : null
  } catch {
    return null
  }
}

/** Where the writing submissions page sends an instructor whose assignment
 *  turned out to be a coding one: the server refuses the writing list and
 *  exports for it with 409 code 'code_assignment'. Null for any other error.
 *  Reads the machine code api.ts attaches, never the message text. */
export function codeAssignmentRedirect(err: unknown, assignmentId: string | null | undefined): string | null {
  if (!assignmentId || assignmentId === 'unassigned') return null
  const code = (err as { code?: unknown } | null)?.code
  return code === 'code_assignment' ? `/instructor/code/${encodeURIComponent(assignmentId)}` : null
}

/** Terse server error strings, as the API sends them, and what an instructor
 *  should read instead. Exact matches only: a server message that is already
 *  a sentence passes through unchanged. */
const TERSE_ERRORS: Record<string, string> = {
  'not your assignment': 'You do not have access to this assignment. It belongs to another instructor or course.',
  'not logged in': 'Your sign-in has expired. Sign in again, then try once more.',
  'sign in required': 'Your sign-in has expired. Sign in again, then try once more.',
  'instructor only': 'This needs an instructor account.',
  'admin only': 'Only an administrator can do this.',
  'session not found': 'This attempt could not be found. It may have been deleted.',
  'assignment not found': 'This assignment could not be found. It may have been deleted.',
  'assignmentId required': 'No assignment was chosen.',
}

/** Strip the leading HTTP status from an api.ts error for display, and
 *  replace the server's terse codes with plain sentences. */
export function friendlyError(message: string): string {
  const status = /^(\d{3})\b/.exec(message)?.[1]
  const rest = message.replace(/^\d{3}\s*/, '').trim()
  if (TERSE_ERRORS[rest]) return TERSE_ERRORS[rest]
  if (rest) return rest
  if (status && status.startsWith('5')) return `The server had a problem (error ${status}). Try again in a moment.`
  return 'Something went wrong.'
}

// ── Instructor accounts (admin) ────────────────────────────────────────────

/** The re-issue confirmation. The server ends every session the account has
 *  open (server/routes/instructor.ts, POST /accounts/:id/reissue raises the
 *  session epoch), so an active instructor is signed out everywhere. */
export function reissueConfirmText(active: boolean): string {
  return active
    ? 'Their current code stops working and they are signed out on every browser right away, so they will need the new code to sign back in. Their assignments and student data are kept.'
    : 'This restores their access.'
}
