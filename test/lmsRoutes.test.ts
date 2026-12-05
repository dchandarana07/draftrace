/**
 * Route-level scoping with a by-table stub db (each query returns its table's
 * rows whatever the WHERE clause), so these tests pin the JS-side decisions:
 * the student list's per-row filter and canvas-sync's course authorization.
 * The SQL filters themselves are exercised in test/accessAiDatabase.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => {
  process.env.CANVAS_BASE_URL = 'https://canvas.test'
  process.env.CANVAS_API_TOKEN = 'synthetic-token'
  return {
    sessions: [] as Array<Record<string, unknown>>,
    memberships: [] as Array<Record<string, unknown>>,
    assignments: [] as Array<Record<string, unknown>>,
    inserts: [] as unknown[],
  }
})
vi.mock('../server/db/client', async () => {
  const schema = await import('../server/db/schema')
  const rowsFor = (table: unknown) =>
    table === schema.sessions ? state.sessions
      : table === schema.courseMemberships ? state.memberships
        : table === schema.assignments ? state.assignments
          : []
  const query = (onRun: (table: unknown) => unknown) => {
    let table: unknown
    const q: Record<string, unknown> = new Proxy({}, {
      get: (_t, key) => {
        if (key === 'then') return (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) => Promise.resolve(onRun(table)).then(ok, bad)
        if (key === 'from') return (t: unknown) => { table = t; return q }
        if (key === 'values') return (v: unknown) => { state.inserts.push(v); return q }
        return () => q
      },
    })
    return q
  }
  const db = {
    select: () => query(rowsFor),
    selectDistinct: () => query(rowsFor),
    insert: () => query(() => []),
    update: () => query(() => []),
  }
  return { db, schema, pool: {} }
})
vi.mock('../server/lib/heavy', () => ({ runHeavy: vi.fn() }))

type Router = { stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: (...a: unknown[]) => unknown }> } }> }
async function invoke(routerPath: string, method: string, path: string, user: Record<string, unknown>, body: unknown = {}) {
  const router = (await import(routerPath)).default as unknown as Router
  const route = router.stack.find((l) => l.route?.path === path && l.route.methods[method])!.route!
  const res = { statusCode: 200, body: undefined as unknown, status(n: number) { this.statusCode = n; return this }, json(b: unknown) { this.body = b; return this }, setHeader() {} }
  await route.stack.at(-1)!.handle({ method: method.toUpperCase(), params: {}, query: {}, body, user }, res, () => {})
  return res as { statusCode: number; body: Record<string, unknown> }
}

const fetched: string[] = []
beforeEach(() => {
  state.sessions = []
  state.memberships = []
  state.assignments = []
  state.inserts = []
  fetched.length = 0
  vi.stubGlobal('fetch', async (u: string) => { fetched.push(String(u)); return new Response('[]', { status: 200 }) })
})

// The first call in each block imports a whole router and its server modules:
// quick alone, past 5 s under a full parallel run.
const ROUTE_TEST_TIMEOUT = 30_000

describe('GET /api/assignments/mine is scoped to the student', { timeout: ROUTE_TEST_TIMEOUT }, () => {
  const student = { id: 'stu', handle: 'lti_stu', role: 'student' }
  const row = (id: string, extra: Record<string, unknown>) => ({
    id, title: id, instructions: null, dueAt: null, unlockAt: null, lockAt: null, aiEnabled: true, published: null, mode: null, createdBy: 'x', ...extra,
  })
  it('lists my courses’ assignments and anything I attempted, not other courses’ or other standalone ones', async () => {
    state.memberships = [{ contextId: 'ctx-A', canvasCourseId: 101 }]
    state.sessions = [{ id: 's1', assignmentId: 'standalone-attempted', startedAt: new Date(), lastSeenAt: new Date(), submittedAt: null }]
    state.assignments = [
      row('course-A', { ltiResourceLinkId: 'rl-a', ltiContextId: 'ctx-A' }),
      row('course-A-synced', { canvasAssignmentId: 5, canvasCourseId: 101 }),
      row('course-B', { ltiResourceLinkId: 'rl-b', ltiContextId: 'ctx-B', canvasCourseId: 202 }),
      row('standalone-attempted', {}),
      row('standalone-other', {}),
    ]
    const res = await invoke('../server/routes/assignments', 'get', '/mine', student)
    const list = res.body.assignments as Array<{ id: string; attempts: unknown[] }>
    expect(list.map((a) => a.id)).toEqual(['course-A', 'course-A-synced', 'standalone-attempted'])
    expect(list.find((a) => a.id === 'standalone-attempted')!.attempts).toHaveLength(1)
  })
  it('still lists nothing for anonymous quiz identities', async () => {
    state.assignments = [row('course-A', { ltiContextId: 'ctx-A' })]
    const res = await invoke('../server/routes/assignments', 'get', '/mine', { id: 'q', handle: 'quiz-abc', role: 'student' })
    expect(res.body.assignments).toEqual([])
  })
})

describe('POST /api/instructor/canvas-sync is limited to the caller’s Canvas courses', { timeout: ROUTE_TEST_TIMEOUT }, () => {
  const teacher = { id: 't', handle: 'lti_t', role: 'instructor' }
  it('refuses a course the caller does not teach, without calling Canvas', async () => {
    state.memberships = [{ canvasCourseId: 202 }]
    const res = await invoke('../server/routes/instructor', 'post', '/canvas-sync', teacher, { courseId: 101 })
    expect(res.statusCode).toBe(403)
    expect(res.body.code).toBe('not_course_instructor')
    expect(fetched).toEqual([])
  })
  it('syncs the courses the caller teaches when no course is named', async () => {
    state.memberships = [{ canvasCourseId: 202 }]
    const res = await invoke('../server/routes/instructor', 'post', '/canvas-sync', teacher)
    expect(res.statusCode).toBe(200)
    expect(res.body).toMatchObject({ courses: 1, failed: 0 })
    expect(fetched).toEqual([expect.stringContaining('/api/v1/courses/202/assignments')])
  })
  it('explains what to do when the caller has no Canvas course yet', async () => {
    const res = await invoke('../server/routes/instructor', 'post', '/canvas-sync', teacher)
    expect(res.statusCode).toBe(400)
    expect(res.body.code).toBe('no_canvas_course')
    expect(fetched).toEqual([])
  })
})
