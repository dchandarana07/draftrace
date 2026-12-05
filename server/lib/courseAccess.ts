/**
 * Course-scoped access to assignments — the pure rules (no DB, unit-tested in
 * test/courseAccess.test.ts). assignmentAccess.ts loads the rows and asks
 * these functions; the instructor list uses the SQL twin in
 * assignmentAccess.ts (`accessibleAssignmentsWhere`), which must agree.
 *
 * Two kinds of assignment, two rules:
 *
 *   STANDALONE (created in DraftTrace: the "New quiz" dialog, or the API) —
 *   the creator's. `createdBy` is the grant, as before.
 *
 *   LMS-LINKED (any LTI or Canvas identifier: launch-materialized or synced
 *   from Canvas) — the COURSE's (one exception: a code-sign-in instructor,
 *   who can never launch, keeps the rows they created; see below). Every instructor and TA of that course may
 *   read it; only instructors may change it. `createdBy` on these rows is
 *   provenance only (whoever launched or synced first, often a student) and
 *   grants nothing. Course membership comes only from verified LTI launches
 *   (course_memberships), in that course, with the role the launch carried
 *   for that course — never from the host-wide `users.role`, which is
 *   rewritten by every launch from any course.
 *
 * A membership matches an assignment by LTI `context_id`, or by Canvas course
 * id (rows synced over the Canvas REST API carry only the course id).
 */
import type { ContextRole } from './ltiRoles'

export type AccessMode = 'read' | 'write'

export type AccessUser = { id: string; handle: string; role: string }

export type AccessAssignment = {
  createdBy: string
  ltiResourceLinkId?: string | null
  ltiContextId?: string | null
  canvasAssignmentId?: number | null
  canvasCourseId?: number | null
}

export type AccessMembership = {
  contextId: string
  canvasCourseId: number | null
  role: ContextRole | string
  lastLaunchAt: Date
}

/** Roles that may read a course's student work, and the ones that may also change settings. */
export const READ_ROLES: readonly ContextRole[] = ['instructor', 'ta']
export const WRITE_ROLES: readonly ContextRole[] = ['instructor']

const DAY_MS = 86_400_000
/**
 * LTI 1.1 never tells a tool that someone left a course, so a staff
 * membership lapses if that person has not launched from the course for this
 * long. Launching again restores it at once. Env: MEMBERSHIP_TTL_DAYS
 * (default 180, about a semester and a half).
 */
export function membershipTtlMs(env: Record<string, string | undefined> = process.env): number {
  const days = Number(env.MEMBERSHIP_TTL_DAYS)
  return (Number.isFinite(days) && days > 0 ? days : 180) * DAY_MS
}

/** Any LTI or Canvas identifier makes a row course-owned. A launch that carried
 *  no course id still leaves a resource-link id, and such a row is admin-only
 *  rather than its first launcher's. */
export function isLmsLinked(a: AccessAssignment): boolean {
  return a.ltiResourceLinkId != null || a.ltiContextId != null || a.canvasAssignmentId != null || a.canvasCourseId != null
}

/** Handle prefix of instructor accounts issued from the admin page (they sign
 *  in with a code; routes/instructor.ts). LTI identities are lti_* / lti13_*. */
export const CODE_SIGN_IN_HANDLE_PREFIX = 'instr_'

export function isCodeSignInInstructor(user: Pick<AccessUser, 'handle'>): boolean {
  return user.handle.startsWith(CODE_SIGN_IN_HANDLE_PREFIX)
}

/**
 * A course's row that no Canvas assignment and no launch link leads to any
 * more: it has the course's ids but neither a Canvas assignment id nor a
 * resource link. That happens when the Canvas assignment's id moves to
 * another row (a coding assignment set up for it, routes/lti.ts; or a claim
 * Canvas refused, lib/canvasSync.ts) while students' work keeps this one.
 * Its existing writers keep their work; nobody starts anything new in it.
 */
export function isDetachedCourseRow(a: AccessAssignment & { mode?: string | null }): boolean {
  return isLmsLinked(a) && a.canvasAssignmentId == null && a.ltiResourceLinkId == null && a.mode !== 'code'
}

export function membershipMatches(m: Pick<AccessMembership, 'contextId' | 'canvasCourseId'>, a: AccessAssignment): boolean {
  return (a.ltiContextId != null && m.contextId === a.ltiContextId) ||
    (a.canvasCourseId != null && m.canvasCourseId != null && Number(m.canvasCourseId) === Number(a.canvasCourseId))
}

export function membershipFresh(m: Pick<AccessMembership, 'lastLaunchAt'>, now: number, ttlMs = membershipTtlMs()): boolean {
  return now - new Date(m.lastLaunchAt).getTime() <= ttlMs
}

/**
 * May this instructor-page user read (or change) this assignment's data?
 * `isAdminUser` is the host admin (sees everything). The caller has already
 * required `users.role === 'instructor'`; this repeats it so a student can
 * never pass through any path that forgets.
 */
export function canAccessAssignment(
  user: AccessUser,
  isAdminUser: boolean,
  a: AccessAssignment,
  memberships: readonly AccessMembership[],
  mode: AccessMode,
  now = Date.now(),
  ttlMs = membershipTtlMs(),
): boolean {
  if (user.role !== 'instructor') return false
  if (isAdminUser) return true
  if (!isLmsLinked(a)) return a.createdBy === user.id
  // A code-sign-in instructor can never launch, so has no memberships. Rows
  // they created that carry LMS ids came from the pre-course-access Canvas
  // sync (their own quiz adopted by title, or a course they synced): they
  // stay theirs. Launch-made rows are never created by a code identity, so
  // this does not bring back first-launcher ownership.
  if (isCodeSignInInstructor(user) && a.createdBy === user.id) return true
  const roles: readonly string[] = mode === 'write' ? WRITE_ROLES : READ_ROLES
  return memberships.some((m) => roles.includes(m.role) && membershipFresh(m, now, ttlMs) && membershipMatches(m, a))
}

/**
 * Should the student assignment home list this assignment? Students see a
 * course's assignments once a launch has shown they belong to the course
 * (any role, no staleness limit: a student's own course does not expire),
 * and always see any assignment they already have an attempt on, so their
 * own work never disappears from their list. Standalone assignments have no
 * roster, so they are reached by their link, not listed to everyone.
 */
export function studentListsAssignment(
  a: AccessAssignment,
  memberships: readonly Pick<AccessMembership, 'contextId' | 'canvasCourseId'>[],
  hasAttempt: boolean,
): boolean {
  if (hasAttempt) return true
  if (!isLmsLinked(a)) return false
  return memberships.some((m) => membershipMatches(m, a))
}

/** Handle prefix of the anonymous public-demo identities (routes/demo.ts). */
export const GUEST_HANDLE_PREFIX = 'guest-'

/** Handle prefix of the identities a quiz link or a coding-assignment link
 *  mints for someone with no course account (routes/quiz.ts, routes/code.ts). */
export const LINK_HANDLE_PREFIX = 'quiz-'

/**
 * Is this an identity no launch can ever have placed in a course: a demo
 * guest, or a quiz/code-link identity without an LMS account? Such an
 * identity never has a course membership, so "no memberships recorded"
 * proves nothing about it. An LTI launch replaces the link cookie before it
 * redirects to the assignment, so a student who launched in this same
 * cookie jar never arrives with one. A tab outside the Canvas frame can (a
 * browser that partitions the frame's cookies, then "Full view"); it gets
 * LINK_IDENTITY_REFUSAL, which says so.
 */
export function isLinkOnlyIdentity(user: { handle: string; ltiUserId?: string | null }): boolean {
  if (user.handle.startsWith(GUEST_HANDLE_PREFIX)) return true
  return user.handle.startsWith(LINK_HANDLE_PREFIX) && !user.ltiUserId
}

/** Does this assignment carry a course key a membership could be checked against? */
export function hasCourseKey(a: AccessAssignment): boolean {
  return a.ltiContextId != null || a.canvasCourseId != null
}

/**
 * Could this membership be the assignment's course? Unlike membershipMatches
 * (which grants), this only answers "is it certainly another course?", so an
 * unknown counts as a yes. A membership recorded without a Canvas course id
 * (an LTI 1.3 launch with no canvas_course_id custom field, or a 1.1 launch
 * Canvas could not confirm) may well be the course of any row that carries
 * a Canvas course id: LTI 1.3 binds by the Canvas assignment id alone, and
 * nothing here proves its context id is the one a 1.1 launch stamped on the
 * row. Only a context mismatch on a row WITHOUT a Canvas course id (a row a
 * launch made), or two different Canvas course ids, is certain.
 */
export function membershipMayBeCourse(m: Pick<AccessMembership, 'contextId' | 'canvasCourseId'>, a: AccessAssignment): boolean {
  if (membershipMatches(m, a)) return true
  return m.canvasCourseId == null && a.canvasCourseId != null
}

/**
 * Should a NEW writing attempt in this assignment be refused for this person?
 * Built so an honest student is never refused:
 *
 *  - Anyone with an attempt in it already (resumed or submitted, writing or
 *    coding: the caller looks in both) may start another: a launch binds a
 *    person to a row they have work in.
 *  - Standalone rows are reached by their link and are not refused here.
 *  - An anonymous demo guest, or a quiz/code-link identity with no LMS
 *    account (isLinkOnlyIdentity), never starts work in a course's
 *    assignment. A quiz link mints such an identity for anyone, so without
 *    this it could join any course's roster by the assignment id.
 *  - A course row with no course key (a launch without context_id) records
 *    no membership for anyone, so there is nothing to check against.
 *  - A person with no recorded memberships at all is not refused: a launch
 *    without context_id records none, and memberships were not recorded
 *    before the table existed.
 *  - Otherwise refuse only when EVERY recorded membership is certainly
 *    another course (membershipMayBeCourse). Every verified launch records
 *    its membership before it redirects to the assignment, so a student
 *    who came from their course always matches.
 *
 * Returns the refusal kind, or null to allow.
 */
export function newAttemptRefusal(
  a: AccessAssignment,
  user: Pick<AccessUser, 'handle'> & { ltiUserId?: string | null },
  memberships: readonly Pick<AccessMembership, 'contextId' | 'canvasCourseId'>[] | null,
  hasAttempt: boolean,
): 'guest' | 'link' | 'not_in_course' | null {
  if (hasAttempt || !isLmsLinked(a)) return null
  if (user.handle.startsWith(GUEST_HANDLE_PREFIX)) return 'guest'
  if (isLinkOnlyIdentity(user)) return 'link'
  if (!hasCourseKey(a) || !memberships || memberships.length === 0) return null
  return memberships.some((m) => membershipMayBeCourse(m, a)) ? null : 'not_in_course'
}

/** What a student sees when newAttemptRefusal refuses (403). */
/** The refusal for a guest or quiz/code-link identity. Usually a tab that
 *  holds an older link sign-in (for example "Full view" opened from inside
 *  Canvas in a browser that keeps the Canvas frame's sign-in separate), so it
 *  says what happened rather than telling the student to do what they did. */
export const LINK_IDENTITY_REFUSAL = {
  error: "This tab is signed in from an earlier quiz or guest link, not from your course, so it can't start this assignment. Go back to the assignment inside Canvas; your work there is not affected.",
  code: 'not_in_course',
} as const

export const NOT_IN_COURSE = {
  error: 'Open this assignment from your course in Canvas.',
  code: 'not_in_course',
} as const
