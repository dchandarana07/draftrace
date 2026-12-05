/**
 * Student-facing assignments: what's published, when it's open, and where MY
 * work on it stands. The student home is assignment-first (Turnitin-style):
 * see the assignment list, click in to start/resume — never a bare editor
 * wondering where the submission goes.
 */
import { Router } from 'express'
import { and, desc, eq, ne, or, isNull, asc, sql, inArray } from 'drizzle-orm'
import { db, schema } from '../db/client'
import { requireUser } from '../middleware/currentUser'
import { isDetachedCourseRow, studentListsAssignment } from '../lib/courseAccess'
import { coursesOf } from '../lib/courseMembership'
import { sessionsWithWork } from '../lib/writingWork'
// Availability logic lives in lib/assignmentGate (DB-free, shared with the
// session write gates and unit-testable). Re-exported for existing importers.
import { windowState } from '../lib/assignmentGate'
import { normalizeAiLevel } from '../../src/lib/aiLevel'

const router = Router()

export { windowState, type AssignmentWindowState } from '../lib/assignmentGate'

/**
 * GET /api/assignments/mine — published assignments + my attempts on each.
 * Unpublished assignments are invisible to students by definition, except a
 * coding assignment the student already has an attempt on (it can continue).
 *
 * Scoped to the student (lib/courseAccess.ts studentListsAssignment): a
 * course's assignments are listed to the people an LTI launch has shown
 * belong to that course, plus any assignment this student already has an
 * attempt on, so their own work never drops off the list. Standalone
 * assignments have no roster and are reached by their link, not listed to
 * every signed-in identity on the host.
 */
router.get('/mine', requireUser, async (req, res) => {
  // Anonymous quiz identities have no assignment list; timed quizzes are
  // reached only by their entry link, never listed (their title/instructions
  // would otherwise leak to every signed-in student on the host).
  if (req.user!.handle.startsWith('quiz-')) { res.json({ assignments: [] }); return }

  const mySessions = await db
    .select({
      id: schema.sessions.id,
      assignmentId: schema.sessions.assignmentId,
      title: schema.sessions.title,
      startedAt: schema.sessions.startedAt,
      lastSeenAt: schema.sessions.lastSeenAt,
      submittedAt: schema.sessions.submittedAt,
    })
    .from(schema.sessions)
    .where(eq(schema.sessions.userId, req.user!.id))
    .orderBy(asc(schema.sessions.startedAt))
  const attempted = new Set(mySessions.flatMap((s) => (s.assignmentId ? [s.assignmentId] : [])))
  // Coding assignments (routes/code.ts) have attempts of their own.
  const myCode = await db
    .select({
      id: schema.codeAttempts.id,
      assignmentId: schema.codeAttempts.assignmentId,
      startedAt: schema.codeAttempts.startedAt,
      lastSeenAt: schema.codeAttempts.lastSeenAt,
      submittedAt: schema.codeAttempts.submittedAt,
    })
    .from(schema.codeAttempts)
    .where(eq(schema.codeAttempts.userId, req.user!.id))
    .orderBy(asc(schema.codeAttempts.startedAt))
  const attemptedCode = new Set(myCode.map((c) => c.assignmentId))
  const courses = await coursesOf(req.user!.id)
  const contextIds = [...new Set(courses.map((c) => c.contextId))]
  const canvasCourseIds = [...new Set(courses.flatMap((c) => (c.canvasCourseId != null ? [Number(c.canvasCourseId)] : [])))]

  const candidates = await db
    .select()
    .from(schema.assignments)
    .where(and(
      or(
        isNull(schema.assignments.published),
        ne(schema.assignments.published, 'false'),
        // A coding attempt in progress stays reachable when its assignment is
        // unpublished (paused) afterwards: its entry page lets it continue.
        inArray(schema.assignments.id, [...attemptedCode]),
      ),
      // Timed writing quizzes are reached by their link only. Coding
      // assignments are listed like writing ones; opening one goes through
      // the course hand-off (GET /api/code/lms/open/:id), so it works inside
      // the Canvas frame too.
      or(isNull(schema.assignments.mode), ne(schema.assignments.mode, 'quiz')),
      or(
        inArray(schema.assignments.id, [...attempted, ...attemptedCode]),
        inArray(schema.assignments.ltiContextId, contextIds),
        inArray(schema.assignments.canvasCourseId, canvasCourseIds),
      ),
    ))
    .orderBy(
      sql`${schema.assignments.dueAt} asc nulls last`,
      desc(schema.assignments.createdAt),
    )
  // A course row its Canvas assignment moved away from (a coding assignment took it;
  // lib/codeDuplicate.ts) is listed only to students with work in it: one who only opened it
  // keeps that blank session (nothing is deleted) but is pointed at the coding assignment alone.
  const detached = candidates.filter((a) => isDetachedCourseRow(a) && attempted.has(a.id)).map((a) => a.id)
  const workIn = new Set(detached.length ? (await db
    .select({ assignmentId: schema.sessions.assignmentId })
    .from(schema.sessions)
    .where(and(eq(schema.sessions.userId, req.user!.id), inArray(schema.sessions.assignmentId, detached), sessionsWithWork(schema.sessions.assignmentId))))
    .map((r) => r.assignmentId) : [])
  const assignments = candidates.filter((a) =>
    // A coding assignment counts only coding attempts: a writing session opened before setup
    // made it one is kept (routes/code.ts) but is not an attempt at it.
    studentListsAssignment(a, courses, a.mode === 'code' ? attemptedCode.has(a.id) : attempted.has(a.id) || attemptedCode.has(a.id)) &&
    (!isDetachedCourseRow(a) || workIn.has(a.id)))

  const byAssignment = new Map<string, typeof mySessions>()
  for (const s of mySessions) {
    if (!s.assignmentId) continue
    const list = byAssignment.get(s.assignmentId) ?? []
    list.push(s)
    byAssignment.set(s.assignmentId, list)
  }

  res.json({
    assignments: assignments.map((a) => a.mode === 'code' ? codeItem(a) : ({
      kind: 'writing' as const,
      id: a.id,
      title: a.title,
      instructions: a.instructions,
      dueAt: a.dueAt,
      unlockAt: a.unlockAt,
      lockAt: a.lockAt,
      aiEnabled: a.aiEnabled,
      aiLevel: normalizeAiLevel(a.aiLevel),
      state: windowState(a),
      // Attempts in chronological order; attempt N = index + 1.
      attempts: (byAssignment.get(a.id) ?? []).map((s, i) => ({
        sessionId: s.id,
        attempt: i + 1,
        startedAt: s.startedAt,
        lastSeenAt: s.lastSeenAt,
        submittedAt: s.submittedAt,
      })),
    })),
  })

  /** A coding assignment's card. Its instructions follow the entry page's rule
   *  (routes/code.ts): held back until it opens, and on a timed one until the
   *  attempt starts, since its clock starts then. One attempt per student. */
  function codeItem(a: typeof candidates[number]) {
    const attempts = myCode.filter((c) => c.assignmentId === a.id)
    const state = windowState(a)
    const withheld = attempts.length === 0 && (a.timeLimitMin != null || state !== 'open')
    return {
      kind: 'code' as const,
      id: a.id,
      title: a.title,
      instructions: withheld ? null : a.instructions,
      dueAt: a.dueAt,
      unlockAt: a.unlockAt,
      lockAt: a.lockAt,
      timeLimitMin: a.timeLimitMin,
      aiEnabled: false,
      aiLevel: normalizeAiLevel(a.aiLevel),
      state,
      attempts: attempts.map((c, i) => ({
        sessionId: c.id,
        attempt: i + 1,
        startedAt: c.startedAt,
        lastSeenAt: c.lastSeenAt,
        submittedAt: c.submittedAt,
      })),
    }
  }
})

export default router
