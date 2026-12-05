/**
 * Writes and reads of course_memberships (see the table's comment in
 * server/db/schema.ts and the rules in courseAccess.ts).
 *
 * `recordLaunchMembership` must be called ONLY after a launch has been
 * verified (LTI 1.1 signature + nonce, or LTI 1.3 id_token): it is the one
 * place course roles come from.
 */
import { and, eq, gte, inArray, sql } from 'drizzle-orm'
import { db, schema } from '../db/client'
import { membershipTtlMs, WRITE_ROLES } from './courseAccess'
import type { ContextRole } from './ltiRoles'

const MAX_CONTEXT_ID_CHARS = 255

/** Normalize what a launch says about its course; null when it names none. */
export function launchCourse(contextId: unknown, canvasCourseId: unknown): { contextId: string; canvasCourseId: number | null } | null {
  const ctx = typeof contextId === 'string' ? contextId.trim() : ''
  if (!ctx || ctx.length > MAX_CONTEXT_ID_CHARS) return null
  const course = Number(canvasCourseId)
  return { contextId: ctx, canvasCourseId: Number.isSafeInteger(course) && course > 0 ? course : null }
}

/**
 * Upsert this person's membership in the launch's course with the role the
 * launch carried for it (the latest launch wins: a demoted TA is demoted on
 * their next launch). A launch without a Canvas course id never erases one
 * an earlier launch recorded.
 */
export async function recordLaunchMembership(
  userId: string,
  course: { contextId: string; canvasCourseId: number | null },
  role: ContextRole,
): Promise<void> {
  await membershipUpsert(userId, course, role)
}

/** The upsert itself, unexecuted (its SQL is pinned in test/courseMembershipSql.test.ts). */
export function membershipUpsert(
  userId: string,
  course: { contextId: string; canvasCourseId: number | null },
  role: ContextRole,
) {
  const m = schema.courseMemberships
  const now = new Date()
  return db
    .insert(m)
    .values({ userId, contextId: course.contextId, canvasCourseId: course.canvasCourseId, role, lastLaunchAt: now })
    .onConflictDoUpdate({
      target: [m.userId, m.contextId],
      set: {
        role,
        lastLaunchAt: now,
        canvasCourseId: sql`coalesce(excluded.canvas_course_id, ${m.canvasCourseId})`,
      },
    })
}

/** Every course this person has launched from (any role; students' courses do not lapse). */
export async function coursesOf(
  userId: string,
  // Pass the open transaction when the caller holds a row lock, so the
  // lookup does not take a second pooled connection.
  dbx: Pick<typeof db, 'select'> = db,
): Promise<Array<{ contextId: string; canvasCourseId: number | null }>> {
  return dbx
    .select({ contextId: schema.courseMemberships.contextId, canvasCourseId: schema.courseMemberships.canvasCourseId })
    .from(schema.courseMemberships)
    .where(eq(schema.courseMemberships.userId, userId))
    .limit(500)
}

/** Canvas course ids this person currently teaches (fresh instructor memberships). */
export async function taughtCanvasCourses(userId: string, now = Date.now()): Promise<number[]> {
  const rows = await db
    .selectDistinct({ canvasCourseId: schema.courseMemberships.canvasCourseId })
    .from(schema.courseMemberships)
    .where(and(
      eq(schema.courseMemberships.userId, userId),
      inArray(schema.courseMemberships.role, [...WRITE_ROLES]),
      gte(schema.courseMemberships.lastLaunchAt, new Date(now - membershipTtlMs())),
    ))
    .limit(100)
  return rows.map((r) => Number(r.canvasCourseId)).filter((n) => Number.isSafeInteger(n) && n > 0)
}
