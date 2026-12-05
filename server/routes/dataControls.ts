/**
 * Staff controls over stored student data (mounted under /api/instructor).
 *
 *   DELETE /api/instructor/sessions/:id            one writing attempt
 *   DELETE /api/instructor/code-attempts/:id       one coding attempt
 *   DELETE /api/instructor/assignments/:id/data    every attempt on an assignment,
 *                                                  writing and coding alike
 *
 * Coding data can be deleted only when the server's CODE_DELETION_ENABLED=1
 * (dataDeletion.ts codeDeletionEnabled). Otherwise the coding-attempt delete is
 * refused, and so is the assignment delete when the assignment has any coding
 * attempt (whole, under the row locks): 409 `code_deletion_off`, nothing deleted.
 *
 * Authorization is the write rule for the assignment (ownsAssignment in
 * 'write' mode: the assignment's instructor, or the admin). A course's TAs can
 * read the data but not delete it (server/lib/courseAccess.ts). An attempt
 * outside any assignment is the admin's alone. Students can never call these.
 * The rules for what may be deleted, the cascade and the audit trail live in
 * server/lib/dataDeletion.ts, the same for both kinds of attempt.
 */
import { Router } from 'express'
import { eq } from 'drizzle-orm'
import { db, schema } from '../db/client'
import { requireInstructor } from '../middleware/currentUser'
import { ownsAssignment } from '../lib/assignmentAccess'
import { requireUuidParams } from '../lib/requestValidation'
import { CODE_DELETION_OFF, codeDeletionEnabled, deleteStudentData, type DeletionOutcome } from '../lib/dataDeletion'

const router = Router()
requireUuidParams(router, 'id')

/** Deleting changes the assignment's data, so it needs write access; a
 *  course's TAs (read-only) get a plain explanation instead. */
async function denyDelete(req: import('express').Request, res: import('express').Response, assignmentId: string | null): Promise<boolean> {
  if (await ownsAssignment(req.user!, assignmentId, 'write')) return false
  if (await ownsAssignment(req.user!, assignmentId, 'read')) {
    res.status(403).json({ error: "Only this course's instructors can delete its records.", code: 'read_only' })
    return true
  }
  res.status(403).json({ error: 'You can only delete records from assignments you teach.', code: 'not_your_assignment' })
  return true
}

function reply(res: import('express').Response, outcome: DeletionOutcome) {
  if (!outcome.ok) { res.status(outcome.status).json(outcome.body); return }
  res.json({ ok: true, sessions: outcome.sessions, attempts: outcome.attempts, users: outcome.users })
}

router.delete('/sessions/:id', requireInstructor, async (req, res) => {
  const sid = String(req.params.id)
  if (process.env.DEMO_SESSION_ID && sid === process.env.DEMO_SESSION_ID) {
    res.status(409).json({ error: 'The public demo record cannot be deleted here.', code: 'demo_session' })
    return
  }
  const [s] = await db.select({ assignmentId: schema.sessions.assignmentId })
    .from(schema.sessions).where(eq(schema.sessions.id, sid)).limit(1)
  if (!s) { res.status(404).json({ error: 'This record no longer exists.', code: 'not_found' }); return }
  if (await denyDelete(req, res, s.assignmentId)) return
  reply(res, await deleteStudentData({ kind: 'session', sessionId: sid }, req.user!))
})

router.delete('/code-attempts/:id', requireInstructor, async (req, res) => {
  // Off unless CODE_DELETION_ENABLED=1 (dataDeletion.ts): refused before anything is looked up.
  if (!codeDeletionEnabled()) { reply(res, CODE_DELETION_OFF); return }
  const id = String(req.params.id)
  const [a] = await db.select({ assignmentId: schema.codeAttempts.assignmentId })
    .from(schema.codeAttempts).where(eq(schema.codeAttempts.id, id)).limit(1)
  if (!a) { res.status(404).json({ error: 'This record no longer exists.', code: 'not_found' }); return }
  if (await denyDelete(req, res, a.assignmentId)) return
  reply(res, await deleteStudentData({ kind: 'code_attempt', attemptId: id }, req.user!))
})

router.delete('/assignments/:id/data', requireInstructor, async (req, res) => {
  const aid = String(req.params.id)
  const [a] = await db.select({ id: schema.assignments.id })
    .from(schema.assignments).where(eq(schema.assignments.id, aid)).limit(1)
  if (!a) { res.status(404).json({ error: 'Assignment not found.', code: 'not_found' }); return }
  if (await denyDelete(req, res, aid)) return
  reply(res, await deleteStudentData({ kind: 'assignment', assignmentId: aid }, req.user!))
})

export default router
