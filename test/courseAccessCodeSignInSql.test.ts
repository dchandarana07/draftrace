/**
 * The list twin (accessibleAssignmentsWhere) and ownsAssignment must agree on
 * the code-sign-in rule: a code-sign-in instructor's own rows count whether or
 * not they carry LMS ids; anyone else's own rows count only when standalone.
 * Rendered without a database, and ownsAssignment run against a scripted db.
 */
import { describe, expect, it, vi } from 'vitest'
import { PgDialect } from 'drizzle-orm/pg-core'

const fake = vi.hoisted(() => ({ batches: [] as unknown[][] }))
vi.mock('../server/db/client', async () => {
  const schema = await import('../server/db/schema')
  const chain = (): unknown => new Proxy({}, {
    get: (_t, key) => key === 'then'
      ? (ok: (v: unknown) => unknown) => Promise.resolve(fake.batches.shift() ?? []).then(ok)
      : () => chain(),
  })
  return { schema, pool: {}, db: { select: () => chain() } }
})

const code = { id: '00000000-0000-4000-8000-0000000000c1', handle: 'instr_abc', role: 'instructor' }
const lti = { id: '00000000-0000-4000-8000-0000000000c2', handle: 'lti_t_1234567', role: 'instructor' }

describe('code-sign-in creator rule, list twin and single check', () => {
  it('the list predicate drops the standalone-only condition for a code-sign-in instructor only', async () => {
    const { accessibleAssignmentsWhere } = await import('../server/lib/assignmentAccess')
    const own = (u: typeof code) => new PgDialect().sqlToQuery(accessibleAssignmentsWhere(u, 'write')).sql.replace(/\s+/g, ' ')
    const forCode = own(code)
    const forLti = own(lti)
    expect(forCode).toMatch(/^\( "assignments"\."created_by" = \$1 or exists/)
    expect(forLti).toContain('"assignments"."lti_resource_link_id" is null')
    expect(forLti).toContain('"assignments"."canvas_assignment_id" is null')
  })

  it('ownsAssignment grants a code-sign-in creator their LMS-linked row, with or without a course key', async () => {
    const { ownsAssignment } = await import('../server/lib/assignmentAccess')
    fake.batches = [[{ createdBy: code.id, ltiResourceLinkId: null, ltiContextId: null, canvasAssignmentId: 900, canvasCourseId: 101 }], []]
    expect(await ownsAssignment(code, 'a', 'write')).toBe(true)
    fake.batches = [[{ createdBy: code.id, ltiResourceLinkId: 'rl', ltiContextId: null, canvasAssignmentId: null, canvasCourseId: null }]]
    expect(await ownsAssignment(code, 'a', 'read')).toBe(true)
    fake.batches = [[{ createdBy: 'someone', ltiResourceLinkId: null, ltiContextId: null, canvasAssignmentId: 900, canvasCourseId: 101 }], []]
    expect(await ownsAssignment(code, 'a', 'read')).toBe(false)
    fake.batches = [[{ createdBy: lti.id, ltiResourceLinkId: 'rl', ltiContextId: 'ctx', canvasAssignmentId: null, canvasCourseId: null }], []]
    expect(await ownsAssignment(lti, 'a', 'read')).toBe(false)
  })
})
