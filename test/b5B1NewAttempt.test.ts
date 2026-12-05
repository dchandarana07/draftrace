/** Batch 5, item 7: someone a launch never showed to be in a course (an
 *  anonymous demo guest, or a student of another course given the link)
 *  could start an attempt in that course's assignment by its id, and so join
 *  its roster, exports and class statistics. A NEW attempt in a course row
 *  is now refused for them. The rule is built so an honest student is never
 *  refused: these tests walk every way one reaches the two creation routes. */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { membershipMayBeCourse, newAttemptRefusal } from '../server/lib/courseAccess'

type Row = Record<string, unknown>
const state = vi.hoisted(() => ({
  assignment: null as Record<string, unknown> | null,
  draft: null as Record<string, unknown> | null,
  prior: null as Record<string, unknown> | null,
  /** an earlier coding attempt by this person on the same row */
  priorCode: null as Record<string, unknown> | null,
  memberships: [] as Record<string, unknown>[],
  froms: [] as unknown[],
  inserts: [] as unknown[],
}))

vi.mock('../server/db/client', async () => {
  const schema = await import('../server/db/schema')
  // Answers by table and by what is selected, not by call order, so the
  // test does not depend on how many lookups an unrelated helper makes.
  const answer = (q: { table: unknown; fields: Record<string, unknown> | undefined; insert: boolean }): Row[] => {
    if (q.insert) return [{ id: 's-new', userId: 'u1', assignmentId: state.assignment?.id, submittedAt: null }]
    if (q.table === schema.assignments) return state.assignment ? [state.assignment] : []
    if (q.table === schema.courseMemberships) return state.memberships
    if (q.table === schema.codeAttempts) return state.priorCode ? [state.priorCode] : []
    if (q.table === schema.sessions) {
      if (!q.fields) return state.draft ? [state.draft] : []
      if ('n' in q.fields) return [{ n: 1 }]
      return state.prior ? [state.prior] : []
    }
    return []
  }
  const chain = (q: { table: unknown; fields: Record<string, unknown> | undefined; insert: boolean }): unknown => new Proxy({}, {
    get: (_t, key) => key === 'then'
      ? (ok: (v: unknown) => unknown) => Promise.resolve(answer(q)).then(ok)
      : (...args: unknown[]) => {
          if (key === 'from') { q.table = args[0]; state.froms.push(args[0]) }
          return chain(q)
        },
  })
  const db = {
    select: (fields?: Record<string, unknown>) => chain({ table: null, fields, insert: false }),
    insert: (t: unknown) => { state.inserts.push(t); return chain({ table: t, fields: undefined, insert: true }) },
    update: () => chain({ table: 'update', fields: undefined, insert: false }),
    transaction: async (cb: (tx: unknown) => unknown) => cb(db),
    execute: async () => ({ rows: [] }),
  }
  return { schema, pool: {}, db }
})

type Layer = { route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: (...a: unknown[]) => unknown }> } }
type Res = { statusCode: number; body: any }

async function call(path: '/assignment/:assignmentId' | '/', user: Row, body: Row = {}): Promise<Res> {
  const router = (await import('../server/routes/sessions')).default as unknown as { stack: Layer[] }
  const route = router.stack.find((l) => l.route?.path === path && l.route.methods.post)!.route!
  const res = {
    statusCode: 200, body: undefined as unknown,
    status(n: number) { this.statusCode = n; return this },
    json(b: unknown) { this.body = b; return this },
  }
  await route.stack.at(-1)!.handle({ params: { assignmentId: A_ID }, body, user }, res, () => {})
  return res as Res
}

const A_ID = '11111111-1111-4111-8111-111111111111'
const base = {
  id: A_ID, title: 'Course B essay', mode: null, entryToken: null, published: 'true', unlockAt: null, lockAt: null, dueAt: null,
  aiEnabled: true, aiLevel: 'coach', timeLimitMin: null, createdBy: 'someone',
  ltiResourceLinkId: 'rl-1', ltiContextId: 'ctx-B', canvasAssignmentId: 501, canvasCourseId: 77,
}
/** A Canvas-synced row no launch has stamped with its context yet. */
const syncedOnly = { ...base, ltiResourceLinkId: null, ltiContextId: null }
/** A row a launch without context_id made: no course key. */
const noCourseKey = { ...base, ltiContextId: null, canvasAssignmentId: null, canvasCourseId: null }
const standalone = { ...base, ltiResourceLinkId: null, ltiContextId: null, canvasAssignmentId: null, canvasCourseId: null }

const student = { id: 'u1', handle: 'lti_s_abc', role: 'student', noticeVersionAcked: null }
const guest = { id: 'g1', handle: 'guest-abc123', role: 'student', noticeVersionAcked: null }
/** What POST /api/quiz/:token/leave or /enter, or a code link, mints for anyone. */
const linkUser = { id: 'q1', handle: 'quiz-abc123', role: 'student', ltiUserId: null, noticeVersionAcked: null }
const NEW_SESSION = { id: 's-new', userId: 'u1', assignmentId: A_ID, submittedAt: null }

async function setup(o: {
  assignment: Row
  /** unsubmitted draft the open route resumes */
  draft?: Row | null
  /** any earlier attempt (the new-attempt check's lookup) */
  prior?: Row | null
  priorCode?: Row | null
  memberships?: Row[]
}) {
  const { schema } = await import('../server/db/client')
  state.assignment = o.assignment
  state.draft = o.draft ?? null
  state.prior = o.prior ?? null
  state.priorCode = o.priorCode ?? null
  state.memberships = o.memberships ?? []
  return schema
}

beforeEach(() => { state.froms = []; state.inserts = [] })

describe('the rule (pure)', () => {
  const a = { createdBy: 'x', ltiResourceLinkId: 'rl', ltiContextId: 'ctx-B', canvasAssignmentId: 5, canvasCourseId: 77 }
  it('allows course members by context or by Canvas course id, and anyone with an attempt', () => {
    expect(newAttemptRefusal(a, student, [{ contextId: 'ctx-B', canvasCourseId: null }], false)).toBeNull()
    expect(newAttemptRefusal(a, student, [{ contextId: 'other-ctx', canvasCourseId: 77 }], false)).toBeNull()
    expect(newAttemptRefusal(a, student, [{ contextId: 'ctx-A', canvasCourseId: 12 }], true)).toBeNull()
    expect(newAttemptRefusal(a, guest, null, true)).toBeNull()
  })
  it('allows a person with no recorded memberships, and rows with no course key', () => {
    expect(newAttemptRefusal(a, student, [], false)).toBeNull()
    expect(newAttemptRefusal({ ...a, ltiContextId: null, canvasCourseId: null }, student, [{ contextId: 'ctx-A', canvasCourseId: 12 }], false)).toBeNull()
    expect(newAttemptRefusal({ createdBy: 'x' }, student, [{ contextId: 'ctx-A', canvasCourseId: 12 }], false)).toBeNull()
  })
  it('an unknown Canvas course id on the membership is not proof of another course', () => {
    const synced = { ...a, ltiContextId: null }
    expect(membershipMayBeCourse({ contextId: 'ctx-13', canvasCourseId: null }, synced)).toBe(true)
    expect(newAttemptRefusal(synced, student, [{ contextId: 'ctx-13', canvasCourseId: null }], false)).toBeNull()
    // Also when the row has a context: an LTI 1.3 launch binds by the Canvas
    // assignment id alone, and its context id is not proven to be the one
    // a 1.1 launch stamped.
    expect(newAttemptRefusal(a, student, [{ contextId: 'ctx-13', canvasCourseId: null }], false)).toBeNull()
    // Known and different: certainly another course.
    expect(newAttemptRefusal(synced, student, [{ contextId: 'ctx-A', canvasCourseId: 12 }], false)).toBe('not_in_course')
  })
  it('refuses a member of other courses only, and a demo guest', () => {
    expect(newAttemptRefusal(a, student, [{ contextId: 'ctx-A', canvasCourseId: 12 }], false)).toBe('not_in_course')
    // A row a launch made (context only): a different context is certain.
    expect(newAttemptRefusal({ ...a, canvasAssignmentId: null, canvasCourseId: null }, student, [{ contextId: 'ctx-A', canvasCourseId: null }], false)).toBe('not_in_course')
    expect(newAttemptRefusal(a, guest, null, false)).toBe('guest')
    expect(newAttemptRefusal({ ...a, ltiContextId: null, canvasCourseId: null }, guest, null, false)).toBe('guest')
    // A standalone assignment is reached by its link: never refused here.
    expect(newAttemptRefusal({ createdBy: 'x' }, guest, null, false)).toBeNull()
  })
  it('refuses a quiz/code-link identity on a course row, even with no memberships (review: item 7 bypass)', () => {
    expect(newAttemptRefusal(a, linkUser, [], false)).toBe('link')
    expect(newAttemptRefusal({ ...a, ltiContextId: null, canvasCourseId: null }, linkUser, [], false)).toBe('link')
    // Its own earlier work there, and standalone rows, are unaffected.
    expect(newAttemptRefusal(a, linkUser, [], true)).toBeNull()
    expect(newAttemptRefusal({ createdBy: 'x' }, linkUser, [], false)).toBeNull()
    // An LTI student with no recorded memberships keeps the allowance.
    expect(newAttemptRefusal(a, { handle: 'lti_s_abc', ltiUserId: 'lti-1' }, [], false)).toBeNull()
    expect(newAttemptRefusal(a, { handle: 'lti13_s_abc', ltiUserId: 'k' }, [], false)).toBeNull()
  })
})

describe.each(['/assignment/:assignmentId', '/'] as const)('POST %s', { timeout: 60_000 }, (path) => {
  const body = path === '/' ? { assignmentId: A_ID } : {}
  // POST / never resumes: it has no draft lookup.
  const draftFor = (d: Row | null) => (path === '/' ? null : d)
  const open = async (user: Row, o: Parameters<typeof setup>[0]) => {
    const schema = await setup({ ...o, draft: draftFor(o.draft ?? null) })
    const res = await call(path, user, body)
    return { res, schema }
  }

  it('refuses a demo guest a new attempt in a course row, without a membership lookup', async () => {
    const { res, schema } = await open(guest, { assignment: base })
    expect(res.statusCode).toBe(403)
    // A guest is told its tab holds a link sign-in, not to "open it from Canvas".
    expect(res.body).toEqual({ error: expect.stringContaining('earlier quiz or guest link'), code: 'not_in_course' })
    expect(state.inserts).not.toContain(schema.sessions)
    expect(state.froms).not.toContain(schema.courseMemberships)
  })

  it('refuses a quiz/code-link identity a new attempt in a course row, without a membership lookup', async () => {
    for (const assignment of [base, syncedOnly, noCourseKey]) {
      state.froms = []; state.inserts = []
      const { res, schema } = await open(linkUser, { assignment, memberships: [] })
      expect(res.statusCode).toBe(403)
      expect(res.body.code).toBe('not_in_course')
      expect(state.inserts).not.toContain(schema.sessions)
      expect(state.froms).not.toContain(schema.courseMemberships)
    }
  })

  it('a quiz/code-link identity still starts work in a standalone assignment', async () => {
    const { res } = await open(linkUser, { assignment: standalone })
    expect(res.statusCode).toBe(200)
  })

  it('refuses a student whose memberships are all other courses', async () => {
    const { res, schema } = await open(student, { assignment: base, memberships: [{ contextId: 'ctx-A', canvasCourseId: 12 }] })
    expect(res.statusCode).toBe(403)
    expect(res.body.code).toBe('not_in_course')
    expect(state.inserts).not.toContain(schema.sessions)
  })

  it('a student launched from the course (context id) starts an attempt', async () => {
    const { res, schema } = await open(student, { assignment: base, memberships: [{ contextId: 'ctx-B', canvasCourseId: null }] })
    expect(res.statusCode).toBe(200)
    expect(state.inserts).toContain(schema.sessions)
  })

  it('a synced row known only by Canvas course id: a confirmed member starts an attempt', async () => {
    const { res } = await open(student, { assignment: syncedOnly, memberships: [{ contextId: 'ctx-B', canvasCourseId: 77 }] })
    expect(res.statusCode).toBe(200)
  })

  it('an LTI 1.3 member with no Canvas course id on record is not refused on a Canvas row', async () => {
    for (const assignment of [syncedOnly, base]) {
      const { res } = await open(student, { assignment, memberships: [{ contextId: 'ctx-13', canvasCourseId: null }] })
      expect(res.statusCode).toBe(200)
    }
  })

  it('refuses another course\'s student on a row a launch made (context only)', async () => {
    const launchMade = { ...base, canvasAssignmentId: null, canvasCourseId: null }
    const { res } = await open(student, { assignment: launchMade, memberships: [{ contextId: 'ctx-A', canvasCourseId: null }] })
    expect(res.statusCode).toBe(403)
  })

  it('a student with no recorded memberships (a launch without context_id) is not refused', async () => {
    const { res } = await open(student, { assignment: base, memberships: [] })
    expect(res.statusCode).toBe(200)
  })

  it('a student with an earlier, submitted attempt starts another', async () => {
    const { res, schema } = await open(student, {
      assignment: base, prior: { id: 's-old' }, memberships: [{ contextId: 'ctx-A', canvasCourseId: 12 }],
    })
    expect(res.statusCode).toBe(200)
    expect(state.froms).not.toContain(schema.courseMemberships)
  })

  it('a student with an earlier coding attempt on this row starts a writing attempt (any attempt binds, writing or coding)', async () => {
    const { res, schema } = await open(student, {
      assignment: base, priorCode: { id: 'c-old' }, memberships: [{ contextId: 'ctx-A', canvasCourseId: 12 }],
    })
    expect(res.statusCode).toBe(200)
    expect(state.froms).not.toContain(schema.courseMemberships)
  })

  it('rows with no course key and standalone rows run no extra lookup', async () => {
    for (const assignment of [noCourseKey, standalone]) {
      state.froms = []
      const { res, schema } = await open(student, { assignment })
      expect(res.statusCode).toBe(200)
      expect(state.froms).not.toContain(schema.courseMemberships)
    }
  })

  if (path === '/assignment/:assignmentId') {
    it('resuming a draft is never refused, for anyone, and asks nothing more', async () => {
      for (const user of [student, guest]) {
        state.froms = []; state.inserts = []
        const { res, schema } = await open(user, {
          assignment: base, draft: { ...NEW_SESSION, id: 's-draft', userId: user.id }, memberships: [{ contextId: 'ctx-A', canvasCourseId: 12 }],
        })
        expect(res.statusCode).toBe(200)
        expect(res.body).toMatchObject({ created: false })
        expect(state.froms).not.toContain(schema.courseMemberships)
        expect(state.inserts).not.toContain(schema.sessions)
      }
    })
  }
})
