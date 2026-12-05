import { and, eq, or, sql, type SQL } from 'drizzle-orm'
import { db, schema } from '../db/client'
import { isAdmin } from '../middleware/currentUser'
import { canAccessAssignment, isCodeSignInInstructor, isLmsLinked, membershipTtlMs, READ_ROLES, WRITE_ROLES, type AccessMode } from './courseAccess'
import type { ContextRole } from './ltiRoles'

type Identity = { id: string; handle: string; role: string }

/**
 * May this instructor-page user read (mode 'read', the default) or change
 * (mode 'write') this assignment's data? Standalone assignments belong to
 * their creator; LMS-linked ones to their course's instructors (write) and
 * TAs (read), as recorded by LTI launches. Rules: server/lib/courseAccess.ts.
 * The list twin is `accessibleAssignmentsWhere` below; they must agree.
 */
export async function ownsAssignment(user: Identity, assignmentId: string | null, mode: AccessMode = 'read'): Promise<boolean> {
  if (user.role !== 'instructor') return false
  if (isAdmin(user)) return true
  if (!assignmentId) return false
  const [a] = await db.select({
    createdBy: schema.assignments.createdBy,
    ltiResourceLinkId: schema.assignments.ltiResourceLinkId,
    ltiContextId: schema.assignments.ltiContextId,
    canvasAssignmentId: schema.assignments.canvasAssignmentId,
    canvasCourseId: schema.assignments.canvasCourseId,
  }).from(schema.assignments).where(eq(schema.assignments.id, assignmentId)).limit(1)
  if (!a) return false
  if (!isLmsLinked(a)) return canAccessAssignment(user, false, a, [], mode)
  const courseKeys = [
    a.ltiContextId != null ? eq(schema.courseMemberships.contextId, a.ltiContextId) : undefined,
    a.canvasCourseId != null ? eq(schema.courseMemberships.canvasCourseId, a.canvasCourseId) : undefined,
  ].filter((c): c is SQL => !!c)
  // A row with no course key (a launch that carried no context) is admin-only,
  // except to a code-sign-in instructor who created it (canAccessAssignment).
  if (courseKeys.length === 0) return canAccessAssignment(user, false, a, [], mode)
  const memberships = await db.select({
    contextId: schema.courseMemberships.contextId,
    canvasCourseId: schema.courseMemberships.canvasCourseId,
    role: schema.courseMemberships.role,
    lastLaunchAt: schema.courseMemberships.lastLaunchAt,
  }).from(schema.courseMemberships)
    .where(and(eq(schema.courseMemberships.userId, user.id), or(...courseKeys)))
    .limit(20)
  return canAccessAssignment(user, false, a, memberships, mode)
}

export async function canReadSession(user: Identity, session: { userId: string; assignmentId: string | null }): Promise<boolean> {
  return session.userId === user.id || ownsAssignment(user, session.assignmentId, 'read')
}

/**
 * SQL twin of `ownsAssignment` for list queries over `assignments` (callers
 * handle the admin case). Same rules, same TTL and role lists; the pair is
 * checked for agreement against a real database in test/accessAiDatabase.test.ts
 * ("the list query agrees with ownsAssignment"; needs
 * DRAFTTRACE_ACCESS_TEST_URL, set in CI), and the rendered SQL in test/courseMembershipSql.test.ts and
 * test/courseAccessCodeSignInSql.test.ts.
 */
export function accessibleAssignmentsWhere(user: Identity, mode: AccessMode = 'read', now = Date.now()): SQL {
  const a = schema.assignments
  const m = schema.courseMemberships
  if (user.role !== 'instructor') return sql`false`
  const since = new Date(now - membershipTtlMs()).toISOString()
  const roles = (mode === 'write' ? WRITE_ROLES : READ_ROLES) as readonly ContextRole[]
  // Own rows: standalone ones, or any a code-sign-in instructor created
  // (canAccessAssignment explains why).
  const ownRows = isCodeSignInInstructor(user)
    ? sql`${a.createdBy} = ${user.id}`
    : sql`(${a.ltiResourceLinkId} is null and ${a.ltiContextId} is null and ${a.canvasAssignmentId} is null
      and ${a.canvasCourseId} is null and ${a.createdBy} = ${user.id})`
  return sql`(
    ${ownRows}
    or exists (
      select 1 from ${m}
      where ${m.userId} = ${user.id}
        and ${m.role} in (${sql.join(roles.map((r) => sql`${r}`), sql`, `)})
        and ${m.lastLaunchAt} >= ${since}::timestamptz
        and ((${a.ltiContextId} is not null and ${m.contextId} = ${a.ltiContextId})
          or (${a.canvasCourseId} is not null and ${m.canvasCourseId} = ${a.canvasCourseId}))
    )
  )`
}
