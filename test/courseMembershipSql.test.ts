/**
 * The SQL behind course-scoped access, rendered without a database: the list
 * predicate must compare the membership's course keys to the ASSIGNMENT's
 * (qualified on both sides, or it would compare a column with itself), and
 * the launch upsert must key on (user_id, context_id) and never erase a known
 * Canvas course id.
 */
import { describe, expect, it, vi } from 'vitest'
import { PgDialect } from 'drizzle-orm/pg-core'

vi.mock('../server/db/client', async () => {
  const schema = await import('../server/db/schema')
  const { drizzle } = await import('drizzle-orm/node-postgres')
  return { schema, db: drizzle.mock({ schema }) }
})

const user = { id: '00000000-0000-4000-8000-0000000000aa', handle: 'lti_t', role: 'instructor' }

describe('course access SQL', () => {
  it('list predicate: standalone rows by creator, LMS rows by a fresh staff membership in the same course', async () => {
    const { accessibleAssignmentsWhere } = await import('../server/lib/assignmentAccess')
    const now = Date.parse('2026-11-17T00:00:00Z')
    const q = new PgDialect().sqlToQuery(accessibleAssignmentsWhere(user, 'read', now))
    const text = q.sql.replace(/\s+/g, ' ')
    expect(text).toContain('"course_memberships"."context_id" = "assignments"."lti_context_id"')
    expect(text).toContain('"course_memberships"."canvas_course_id" = "assignments"."canvas_course_id"')
    expect(text).toContain('"assignments"."created_by" = $')
    expect(text).toContain('"course_memberships"."user_id" = $')
    expect(q.params).toContain(user.id)
    expect(q.params).toEqual(expect.arrayContaining(['instructor', 'ta']))
    expect(q.params).toContain(new Date(now - 180 * 86_400_000).toISOString())
    const write = new PgDialect().sqlToQuery(accessibleAssignmentsWhere(user, 'write', now))
    expect(write.params).toContain('instructor')
    expect(write.params).not.toContain('ta')
    expect(new PgDialect().sqlToQuery(accessibleAssignmentsWhere({ ...user, role: 'student' })).sql).toBe('false')
  })

  it('launch upsert keys on (user_id, context_id) and keeps a known Canvas course id', async () => {
    const { membershipUpsert } = await import('../server/lib/courseMembership')
    const q = membershipUpsert(user.id, { contextId: 'ctx-A', canvasCourseId: null }, 'ta').toSQL()
    const text = q.sql.replace(/\s+/g, ' ')
    expect(text).toMatch(/on conflict \("user_id","context_id"\) do update set/i)
    expect(text).toContain('coalesce(excluded.canvas_course_id, "course_memberships"."canvas_course_id")')
    expect(text).toContain('"role" = $')
    expect(text).toContain('"last_launch_at" = $')
  })
})
