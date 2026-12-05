/**
 * One Canvas assignment, two rows: a coding assignment and a writing one.
 *
 * How it happens: the instructor's first launch of a Canvas link could not be
 * tied to the Canvas assignment (Canvas did not confirm the course), so the
 * launch made a row for the link alone, and the instructor set that row up as
 * a coding assignment (routes/code.ts). Later a sync, which knows the Canvas
 * assignment but not the link, stored the same assignment as a writing row.
 * Launches of the link keep the coding row (routes/lti.ts, keepCode), but the
 * class would see both on its assignment list.
 *
 * settleCodeDuplicate, called by such a launch, leaves the class one row
 * where it can do so without deleting anything recorded:
 *   - The writing row has no session at all and nothing else names it (no
 *     metrics rows, no audit row of a deletion, no coding config or attempt):
 *     it is removed, and the coding row takes its Canvas assignment id, Canvas
 *     course id and due date. One transaction.
 *   - It has any session, whatever the session holds (work, a blank editor
 *     open now, or one only opened and closed), or something else names it:
 *     both rows stay, no session moves or is deleted. The Canvas assignment
 *     id moves to the coding row, where the Canvas link and every later sync
 *     and launch lead; the writing row keeps its course, so its writers and
 *     the course staff keep it. Without a Canvas assignment or link it is a
 *     detached course row (courseAccess.ts isDetachedCourseRow): it is listed
 *     only to students who have a session in it, those sessions take more
 *     writing as before, and no new session starts in it (routes/sessions.ts,
 *     routes/assignments.ts). Nothing removes it later: recorded data is only
 *     ever deleted by staff (lib/dataDeletion.ts).
 *
 * Until a launch of the link settles them, the class sees both rows. The sync
 * cannot tell which Canvas assignment a coding row's link is (its title is the
 * instructor's own), so it does not try (lib/canvasSync.ts).
 */
import { eq, sql } from 'drizzle-orm'
import { db, schema } from '../db/client'

export type SettleOutcome = 'merged' | 'detached' | 'unchanged'

export async function settleCodeDuplicate(
  codeId: string,
  writingId: string,
  course: { contextId: string | null; canvasCourseId: number | null },
): Promise<SettleOutcome> {
  if (codeId === writingId) return 'unchanged'
  return db.transaction(async (tx) => {
    // Both rows locked, in id order (two launches settling at once queue up),
    // and everything checked again under the locks.
    const rows = new Map<string, typeof schema.assignments.$inferSelect>()
    for (const id of [codeId, writingId].sort()) {
      const [r] = await tx.select().from(schema.assignments).where(eq(schema.assignments.id, id)).for('update').limit(1)
      if (r) rows.set(id, r)
    }
    const code = rows.get(codeId)
    const writing = rows.get(writingId)
    if (!code || !writing) return 'unchanged'
    if (code.mode !== 'code' || code.canvasAssignmentId != null) return 'unchanged'
    if (writing.mode === 'code' || writing.mode === 'quiz' || writing.entryToken || writing.canvasAssignmentId == null) return 'unchanged'
    // Both rows must be this course's: the same context, or (a synced writing
    // row without one) the Canvas course confirmed for it.
    const sameCourse = (writing.ltiContextId != null && writing.ltiContextId === code.ltiContextId && writing.ltiContextId === course.contextId) ||
      (writing.ltiContextId == null && course.canvasCourseId != null && writing.canvasCourseId != null && Number(writing.canvasCourseId) === course.canvasCourseId)
    if (!sameCourse) return 'unchanged'
    const canvas = {
      canvasAssignmentId: writing.canvasAssignmentId,
      canvasCourseId: writing.canvasCourseId ?? code.canvasCourseId,
      dueAt: writing.dueAt,
      ...(code.ltiContextId == null && writing.ltiContextId != null ? { ltiContextId: writing.ltiContextId } : {}),
    }
    // The writing row's own lock keeps new sessions out (session creation takes it first).
    if (!(await referenced(tx, writing.id))) {
      await tx.delete(schema.assignments).where(eq(schema.assignments.id, writing.id))
      await tx.update(schema.assignments).set(canvas).where(eq(schema.assignments.id, code.id))
      return 'merged'
    }
    // Any session, or anything else that names the row: it stays, with everything in it, and keeps its course.
    await tx.update(schema.assignments).set({ canvasAssignmentId: null }).where(eq(schema.assignments.id, writing.id))
    await tx.update(schema.assignments).set(canvas).where(eq(schema.assignments.id, code.id))
    return 'detached'
  })
}

/** Whether anything names this assignment row: a writing session (any, whatever
 *  it holds), metrics rows, the audit row of a deletion, or a coding config or
 *  attempt. Only a row with none of these may be removed. */
async function referenced(tx: Pick<typeof db, 'execute'>, assignmentId: string): Promise<boolean> {
  const r = await tx.execute(sql`select (
    exists (select 1 from ${schema.sessions} where ${schema.sessions.assignmentId} = ${assignmentId})
    or exists (select 1 from ${schema.sessionMetrics} where ${schema.sessionMetrics.assignmentId} = ${assignmentId})
    or exists (select 1 from ${schema.sessionCategoryMetrics} where ${schema.sessionCategoryMetrics.assignmentId} = ${assignmentId})
    or exists (select 1 from ${schema.dataDeletions} where ${schema.dataDeletions.assignmentId} = ${assignmentId})
    or exists (select 1 from ${schema.codeConfigs} where ${schema.codeConfigs.assignmentId} = ${assignmentId})
    or exists (select 1 from ${schema.codeAttempts} where ${schema.codeAttempts.assignmentId} = ${assignmentId})
  ) as referenced`)
  return (r.rows[0] as { referenced: boolean }).referenced === true
}
