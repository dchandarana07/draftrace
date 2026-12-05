/**
 * A launch's Canvas course id is a public number that any holder of the shared
 * LTI 1.1 secret (or any installer, through a literal custom field) can claim.
 * It must grant, link and sync nothing until Canvas itself confirms which
 * course the launch's context is. Driven through the real /launch router with
 * a signed launch, the in-memory db (test/helpers/memoryDb.ts) and a stubbed
 * Canvas REST API.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import crypto from 'node:crypto'
import { resetStore, store } from './helpers/memoryDb'
import { canAccessAssignment, type AccessAssignment, type AccessMembership } from '../server/lib/courseAccess'

vi.hoisted(() => {
  process.env.CANVAS_BASE_URL = 'https://canvas.test'
  process.env.CANVAS_API_TOKEN = 'synthetic-token'
  process.env.LTI_CONSUMER_KEY = 'trust-test-key'
  process.env.LTI_SHARED_SECRET = 'trust-test-secret'
  process.env.LTI_LAUNCH_URL = 'https://tool.example/api/lti/launch'
})
vi.mock('../server/db/client', async () => ({
  schema: await import('../server/db/schema'),
  db: (await import('./helpers/memoryDb')).memoryDb,
}))

const KEY = 'trust-test-key'
const SECRET = 'trust-test-secret'
const URL_ = 'https://tool.example/api/lti/launch'

function enc(s: string) {
  return encodeURIComponent(s).replace(/[!*'()]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
}
function signed(params: Record<string, string>): Buffer {
  const p: Record<string, string> = {
    lti_message_type: 'basic-lti-launch-request',
    lti_version: 'LTI-1p0',
    oauth_consumer_key: KEY,
    oauth_nonce: crypto.randomUUID(),
    oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_signature_method: 'HMAC-SHA1',
    oauth_version: '1.0',
    tool_consumer_info_product_family_code: 'canvas',
    ...params,
  }
  const norm = Object.keys(p).sort().map((k) => `${enc(k)}=${enc(p[k])}`).join('&')
  const base = `POST&${enc(URL_)}&${enc(norm)}`
  p.oauth_signature = crypto.createHmac('sha1', `${enc(SECRET)}&`).update(base).digest('base64')
  return Buffer.from(new URLSearchParams(p).toString())
}

let launchHandler: (req: unknown, res: unknown) => Promise<void>
async function launch(params: Record<string, string>) {
  const res = {
    statusCode: 200, location: '', body: '' as unknown,
    status(n: number) { this.statusCode = n; return this },
    send(b: unknown) { this.body = b; return this },
    setHeader() {},
    cookie() {},
    redirect(to: string) { this.statusCode = 302; this.location = to },
  }
  await launchHandler({ body: signed(params), protocol: 'https', get: () => 'tool.example', originalUrl: '/api/lti/launch' }, res)
  return res
}

/** Canvas: which course each LTI context is, and each course's assignments. */
let canvasCourses: Record<string, number> = {}
let canvasAssignments: Record<number, Array<{ id: number; name: string }>> = {}
let fetched: string[] = []
function stubCanvas() {
  vi.stubGlobal('fetch', async (u: string) => {
    const url = String(u)
    fetched.push(url)
    const ctx = /\/courses\/lti_context_id:([^/?]+)$/.exec(url)
    if (ctx) {
      const id = canvasCourses[decodeURIComponent(ctx[1])]
      return id ? new Response(JSON.stringify({ id }), { status: 200 }) : new Response('{}', { status: 404 })
    }
    const list = /\/courses\/(\d+)\/assignments/.exec(url)
    if (list) {
      const rows = (canvasAssignments[Number(list[1])] ?? []).map((r) => ({ description: null, due_at: null, unlock_at: null, lock_at: null, published: true, ...r }))
      return new Response(JSON.stringify(rows), { status: 200 })
    }
    return new Response('{}', { status: 404 })
  })
}

const memberships = () => (store.tables.course_memberships ?? []) as unknown as Array<AccessMembership & { userId: string }>
const assignments = () => (store.tables.assignments ?? []) as unknown as Array<AccessAssignment & { id: string }>
const userBy = (ltiUserId: string) => (store.tables.users ?? []).find((u) => u.ltiUserId === ltiUserId)! as { id: string; handle: string; role: string }
const sessionsCanSee = (ltiUserId: string, a: AccessAssignment, mode: 'read' | 'write' = 'read') => {
  const u = userBy(ltiUserId)
  return canAccessAssignment(u, false, a, memberships().filter((m) => m.userId === u.id), mode)
}

beforeAll(async () => {
  const router = (await import('../server/routes/lti')).default as unknown as {
    stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: typeof launchHandler }> } }>
  }
  launchHandler = router.stack.find((l) => l.route?.path === '/launch' && l.route.methods.post)!.route!.stack.at(-1)!.handle
})
afterAll(() => { vi.unstubAllGlobals() })
beforeEach(async () => {
  resetStore()
  fetched = []
  canvasCourses = { 'ctx-VICTIM': 101, 'ctx-ATTACKER': 202 }
  canvasAssignments = { 101: [{ id: 900, name: 'Victim essay' }], 202: [] }
  stubCanvas()
  ;(await import('../server/lib/canvasSync')).clearVerifiedCourseCache()
})

describe('a launch claiming another course id', () => {
  it('records the course Canvas reports for its own context and gets no access to the claimed course', async () => {
    store.tables.assignments = [
      { id: 'victim-synced', title: 'Victim essay', createdBy: 'v', canvasAssignmentId: 900, canvasCourseId: 101, ltiContextId: null },
      { id: 'victim-launched', title: 'Victim launched', createdBy: 'v', ltiResourceLinkId: 'rl-v', canvasCourseId: 101, ltiContextId: 'ctx-VICTIM' },
    ]
    await launch({ user_id: 'att', roles: 'Instructor', context_id: 'ctx-ATTACKER', custom_canvas_course_id: '101' })
    expect(memberships()).toEqual([expect.objectContaining({ contextId: 'ctx-ATTACKER', canvasCourseId: 202, role: 'instructor' })])
    for (const a of assignments()) {
      expect(sessionsCanSee('att', a, 'read')).toBe(false)
      expect(sessionsCanSee('att', a, 'write')).toBe(false)
    }
    // No sync of the claimed course ran on the attacker's behalf.
    expect(fetched.some((u) => u.includes('/courses/101/'))).toBe(false)
  })

  it('cannot bind the victim assignment or stamp its own context onto it', async () => {
    store.tables.assignments = [
      { id: 'victim-synced', title: 'Victim essay', createdBy: 'v', canvasAssignmentId: 900, canvasCourseId: 101, ltiContextId: null },
    ]
    const res = await launch({
      user_id: 'att', roles: 'Instructor', context_id: 'ctx-ATTACKER', resource_link_id: 'rl-att',
      custom_canvas_course_id: '101', custom_canvas_assignment_id: '900',
    })
    const victim = assignments().find((a) => a.id === 'victim-synced')!
    expect(victim.ltiContextId).toBeNull()
    expect(res.location).not.toContain('victim-synced')
    // A student-role launch with the same claim is not dropped into the victim's assignment either.
    const s = await launch({
      user_id: 'att-student', roles: 'Learner', context_id: 'ctx-ATTACKER', resource_link_id: 'rl-att',
      custom_canvas_course_id: '101', custom_canvas_assignment_id: '900',
    })
    expect(s.location).not.toContain('victim-synced')
    expect(assignments().find((a) => a.id === 'victim-synced')!.ltiContextId).toBeNull()
  })

  it('a fabricated context (Canvas: 404) claiming the victim course and assignment is not bound to the victim row', async () => {
    store.tables.assignments = [
      { id: 'victim-synced', title: 'Victim essay', createdBy: 'v', canvasAssignmentId: 900, canvasCourseId: 101, ltiContextId: null },
    ]
    for (const roles of ['Learner', 'Instructor']) {
      const res = await launch({
        user_id: `fab-${roles}`, roles, context_id: 'ctx-FABRICATED', resource_link_id: `rl-fab-${roles}`,
        custom_canvas_course_id: '101', custom_canvas_assignment_id: '900',
      })
      expect(res.location).not.toContain('victim-synced')
    }
    expect(assignments().find((a) => a.id === 'victim-synced')!.ltiContextId).toBeNull()
  })

  it('a launch that omits the course id is still checked with Canvas and not bound to the victim row', async () => {
    store.tables.assignments = [
      { id: 'victim-synced', title: 'Victim essay', createdBy: 'v', canvasAssignmentId: 900, canvasCourseId: 101, ltiContextId: null },
    ]
    const res = await launch({
      user_id: 'fab', roles: 'Learner', context_id: 'ctx-FABRICATED', resource_link_id: 'rl-fab',
      custom_canvas_assignment_id: '900',
    })
    expect(fetched.some((u) => u.includes('lti_context_id:ctx-FABRICATED'))).toBe(true)
    expect(res.location).not.toContain('victim-synced')
    // The student still gets an assignment: this link's own row, with no Canvas ids on it.
    const bound = /assignment=([^&]+)/.exec(res.location)?.[1]
    expect(bound).toBeDefined()
    const own = assignments().find((a) => a.id === bound) as unknown as Record<string, unknown>
    expect(own).toMatchObject({ ltiResourceLinkId: 'rl-fab', ltiContextId: 'ctx-FABRICATED' })
    expect(own.canvasAssignmentId ?? null).toBeNull()
  })

  it('a fabricated context is not bound to the victim row while Canvas is unreachable, throttling or timing out', async () => {
    const failures: Array<[string, () => Promise<Response>]> = [
      ['throws', async () => { throw new Error('network down') }],
      ['503', async () => new Response('oops', { status: 503 })],
      ['429', async () => new Response('slow down', { status: 429 })],
      ['408', async () => new Response('timeout', { status: 408 })],
      ['403 rate limit', async () => new Response('403 Forbidden (Rate Limit Exceeded)', { status: 403, headers: { 'X-Rate-Limit-Remaining': '0' } })],
    ]
    let n = 0
    for (const [label, answer] of failures) {
      for (const roles of ['Learner', 'Instructor']) {
        for (const withCourse of [true, false]) {
          resetStore()
          ;(await import('../server/lib/canvasSync')).clearVerifiedCourseCache()
          store.tables.assignments = [
            { id: 'victim-synced', title: 'Victim essay', createdBy: 'v', canvasAssignmentId: 900, canvasCourseId: 101, ltiContextId: null },
          ]
          vi.stubGlobal('fetch', answer)
          n++
          const res = await launch({
            user_id: `fab-${n}`, roles, context_id: 'ctx-FABRICATED', resource_link_id: `rl-fab-${n}`,
            ...(withCourse ? { custom_canvas_course_id: '101' } : {}), custom_canvas_assignment_id: '900',
          })
          expect(res.location, `${label} ${roles} ${withCourse}`).not.toContain('victim-synced')
          expect(assignments().find((a) => a.id === 'victim-synced')!.ltiContextId).toBeNull()
        }
      }
    }
  })

  it('a launch with no context at all is not bound to a context-less synced row', async () => {
    store.tables.assignments = [
      { id: 'victim-synced', title: 'Victim essay', createdBy: 'v', canvasAssignmentId: 900, canvasCourseId: 101, ltiContextId: null },
    ]
    const res = await launch({ user_id: 'noctx', roles: 'Learner', resource_link_id: 'rl-noctx', custom_canvas_assignment_id: '900' })
    expect(res.location).not.toContain('victim-synced')
  })

  it('a course id other rows record for a context is not taken as Canvas confirmation', async () => {
    // A membership naming course 101 for the attacker's own fabricated
    // context (as an LTI 1.3 launch's unchecked claim or a backfill could
    // write it) must not stand in for Canvas's answer.
    store.tables.users = [{ id: 'planter', handle: 'planter', name: 'p', role: 'instructor', ltiUserId: 'planter' }]
    store.tables.course_memberships = [
      { id: 'm1', userId: 'planter', contextId: 'ctx-FABRICATED', canvasCourseId: 101, role: 'instructor', lastLaunchAt: new Date(), createdAt: new Date() },
    ]
    store.tables.assignments = [
      { id: 'victim-synced', title: 'Victim essay', createdBy: 'v', canvasAssignmentId: 900, canvasCourseId: 101, ltiContextId: null },
    ]
    const res = await launch({
      user_id: 'att', roles: 'Instructor', context_id: 'ctx-FABRICATED', resource_link_id: 'rl-att',
      custom_canvas_course_id: '101', custom_canvas_assignment_id: '900',
    })
    expect(res.location).not.toContain('victim-synced')
    expect(assignments().find((a) => a.id === 'victim-synced')!.ltiContextId).toBeNull()
    expect(fetched.some((u) => u.includes('/courses/101/'))).toBe(false)
  })

  it('a row planted with the victim assignment id is released by the victim course sync, and victim students land in their own course row', async () => {
    // The attacker launches from its own course, claiming the victim's assignment id before any sync.
    await launch({
      user_id: 'att', roles: 'Instructor', context_id: 'ctx-ATTACKER', resource_link_id: 'rl-att',
      custom_canvas_course_id: '202', custom_canvas_assignment_id: '900', resource_link_title: 'Victim essay',
    })
    const planted = assignments().find((a) => a.ltiContextId === 'ctx-ATTACKER')!
    expect(planted).toBeDefined()
    // A victim student launches the real assignment.
    const res = await launch({
      user_id: 'v-student', roles: 'Learner', context_id: 'ctx-VICTIM', resource_link_id: 'rl-v900',
      custom_canvas_course_id: '101', custom_canvas_assignment_id: '900',
    })
    const bound = /assignment=([^&]+)/.exec(res.location)?.[1]
    expect(bound).toBeDefined()
    expect(bound).not.toBe(planted.id)
    const row = assignments().find((a) => a.id === bound)!
    expect(row).toMatchObject({ canvasAssignmentId: 900, canvasCourseId: 101 })
    // The attacker cannot read the row the victim's student works in.
    expect(sessionsCanSee('att', row)).toBe(false)
    expect(assignments().find((a) => a.id === planted.id)!.canvasAssignmentId).toBeNull()
  })
})

describe('an honest Canvas launch', () => {
  it('keeps the confirmed course id, binds the synced row and records its context', async () => {
    store.tables.assignments = [
      { id: 'synced-1', title: 'Victim essay', createdBy: 'someone', canvasAssignmentId: 900, canvasCourseId: 101, ltiContextId: null },
    ]
    const res = await launch({
      user_id: 'teacher', roles: 'Instructor', context_id: 'ctx-VICTIM', resource_link_id: 'rl-900',
      custom_canvas_course_id: '101', custom_canvas_assignment_id: '900',
    })
    expect(res.location).toBe('/instructor/assignments/synced-1')
    expect(memberships()[0]).toMatchObject({ contextId: 'ctx-VICTIM', canvasCourseId: 101, role: 'instructor' })
    expect(assignments()[0].ltiContextId).toBe('ctx-VICTIM')
    expect(sessionsCanSee('teacher', assignments()[0], 'write')).toBe(true)
  })

  it('asks Canvas once per context and then reuses the confirmed course', async () => {
    await launch({ user_id: 's1', roles: 'Learner', context_id: 'ctx-VICTIM', custom_canvas_course_id: '101' })
    await launch({ user_id: 's2', roles: 'Learner', context_id: 'ctx-VICTIM', custom_canvas_course_id: '101' })
    expect(fetched.filter((u) => u.includes('lti_context_id:')).length).toBe(1)
    expect(memberships().map((m) => m.canvasCourseId)).toEqual([101, 101])
  })

  it('when Canvas cannot be reached before any confirmed launch, a newcomer gets the link row, and nothing is written onto the synced row', async () => {
    store.tables.assignments = [
      { id: 'synced-1', title: 'Victim essay', createdBy: 'someone', canvasAssignmentId: 900, canvasCourseId: 101, ltiContextId: null },
    ]
    vi.stubGlobal('fetch', async () => { throw new Error('network down') })
    const res = await launch({
      user_id: 'student', roles: 'Learner', context_id: 'ctx-VICTIM', resource_link_id: 'rl-900',
      custom_canvas_course_id: '101', custom_canvas_assignment_id: '900',
    })
    expect(res.location).not.toContain('synced-1')
    expect(assignments().find((a) => a.id === 'synced-1')!.ltiContextId).toBeNull()
    expect(memberships()[0]).toMatchObject({ contextId: 'ctx-VICTIM', canvasCourseId: null })
  })

  it('once one launch from the course is confirmed, later launches are bound to the synced row even while Canvas is unreachable', async () => {
    store.tables.assignments = [
      { id: 'synced-1', title: 'Victim essay', createdBy: 'someone', canvasAssignmentId: 900, canvasCourseId: 101, ltiContextId: null },
    ]
    const params = { roles: 'Learner', context_id: 'ctx-VICTIM', resource_link_id: 'rl-900', custom_canvas_assignment_id: '900' }
    expect((await launch({ ...params, user_id: 'first' })).location).toBe('/?assignment=synced-1')
    expect(assignments().find((a) => a.id === 'synced-1')!.ltiContextId).toBe('ctx-VICTIM')
    ;(await import('../server/lib/canvasSync')).clearVerifiedCourseCache()
    vi.stubGlobal('fetch', async () => { throw new Error('network down') })
    expect((await launch({ ...params, user_id: 'second' })).location).toBe('/?assignment=synced-1')
  })

  it('one 401 from Canvas does not strand the class on the link row once Canvas recovers', async () => {
    store.tables.assignments = [
      { id: 'synced-1', title: 'Victim essay', createdBy: 'someone', canvasAssignmentId: 900, canvasCourseId: 101, ltiContextId: null },
    ]
    const params = { context_id: 'ctx-VICTIM', resource_link_id: 'rl-900', custom_canvas_course_id: '101', custom_canvas_assignment_id: '900' }
    vi.stubGlobal('fetch', async () => new Response('{"errors":[{"message":"Invalid access token."}]}', { status: 401 }))
    const early = await launch({ ...params, user_id: 'early', roles: 'Learner' })
    const linkRow = /assignment=([^&]+)/.exec(early.location)?.[1]
    expect(linkRow).toBeDefined()
    expect(linkRow).not.toBe('synced-1')
    // early opens the editor: an attempt in the link row.
    store.tables.sessions = [{ id: 'draft-early', userId: userBy('early').id, assignmentId: linkRow, title: 'Victim essay' }]
    // Canvas recovers.
    stubCanvas()
    ;(await import('../server/lib/canvasSync')).clearVerifiedCourseCache()
    expect((await launch({ ...params, user_id: 'later', roles: 'Learner' })).location).toBe('/?assignment=synced-1')
    expect((await launch({ ...params, user_id: 'teacher', roles: 'Instructor' })).location).toBe('/instructor/assignments/synced-1')
    expect(assignments().find((a) => a.id === 'synced-1')!.ltiContextId).toBe('ctx-VICTIM')
    // early's draft stays in front of them.
    expect((await launch({ ...params, user_id: 'early', roles: 'Learner' })).location).toBe(`/?assignment=${linkRow}`)
  })

  it('a Canvas rate-limit 403 counts as unreachable: not remembered, so the next launch asks again and is bound', async () => {
    store.tables.assignments = [
      { id: 'synced-1', title: 'Victim essay', createdBy: 'someone', canvasAssignmentId: 900, canvasCourseId: 101, ltiContextId: null },
    ]
    const params = { roles: 'Learner', context_id: 'ctx-VICTIM', resource_link_id: 'rl-900', custom_canvas_assignment_id: '900' }
    vi.stubGlobal('fetch', async () => new Response('403 Forbidden (Rate Limit Exceeded)', { status: 403, headers: { 'X-Rate-Limit-Remaining': '0' } }))
    expect((await launch({ ...params, user_id: 's1' })).location).not.toContain('synced-1')
    stubCanvas()
    expect((await launch({ ...params, user_id: 's2' })).location).toBe('/?assignment=synced-1')
    // s1 never started an attempt in the link row, so they move too.
    expect((await launch({ ...params, user_id: 's1' })).location).toBe('/?assignment=synced-1')
  })

  it('a plain 403 is remembered as a refusal for a few minutes', async () => {
    let calls = 0
    vi.stubGlobal('fetch', async () => { calls++; return new Response('{"status":"unauthorized"}', { status: 403 }) })
    const params = { roles: 'Learner', context_id: 'ctx-VICTIM', custom_canvas_course_id: '101' }
    await launch({ ...params, user_id: 's1' })
    await launch({ ...params, user_id: 's2' })
    expect(calls).toBe(1)
  })

  it('a flood of made-up contexts does not evict confirmed courses from the cache', async () => {
    const { canvasCourseOfContext } = await import('../server/lib/canvasSync')
    expect(await canvasCourseOfContext('ctx-VICTIM')).toEqual({ state: 'confirmed', courseId: 101 })
    for (let i = 0; i < 5100; i++) await canvasCourseOfContext(`ctx-junk-${i}`)
    fetched = []
    expect(await canvasCourseOfContext('ctx-VICTIM')).toEqual({ state: 'confirmed', courseId: 101 })
    expect(fetched).toEqual([])
  }, 60_000)

  it('an honest launch that omits the course id is confirmed by Canvas and bound to its synced row', async () => {
    store.tables.assignments = [
      { id: 'synced-1', title: 'Victim essay', createdBy: 'someone', canvasAssignmentId: 900, canvasCourseId: 101, ltiContextId: null },
    ]
    const res = await launch({ user_id: 'stu', roles: 'Learner', context_id: 'ctx-VICTIM', resource_link_id: 'rl-900', custom_canvas_assignment_id: '900' })
    expect(res.location).toBe('/?assignment=synced-1')
    expect(memberships()[0]).toMatchObject({ contextId: 'ctx-VICTIM', canvasCourseId: 101 })
  })

  it('Canvas answering 5xx counts as unreachable: nothing is bound or written, and the next launch asks again', async () => {
    store.tables.assignments = [
      { id: 'synced-1', title: 'Victim essay', createdBy: 'someone', canvasAssignmentId: 900, canvasCourseId: 101, ltiContextId: null },
    ]
    let calls = 0
    vi.stubGlobal('fetch', async () => { calls++; return new Response('oops', { status: 503 }) })
    const params = { user_id: 'stu', roles: 'Learner', context_id: 'ctx-VICTIM', resource_link_id: 'rl-900', custom_canvas_assignment_id: '900' }
    expect((await launch(params)).location).not.toContain('synced-1')
    expect(assignments().find((a) => a.id === 'synced-1')!.ltiContextId).toBeNull()
    await launch(params)
    expect(calls).toBe(2)
  })

  it('a student who already works in a context-less synced row keeps it while Canvas is down or refuses the context (say, an expired token)', async () => {
    store.tables.assignments = [
      { id: 'synced-1', title: 'Victim essay', createdBy: 'someone', canvasAssignmentId: 900, canvasCourseId: 101, ltiContextId: null },
    ]
    store.tables.users = [{ id: 'u-stu', handle: 'stu', name: 'stu', role: 'student', ltiUserId: 'stu' }]
    store.tables.sessions = [{ id: 'draft-1', userId: 'u-stu', assignmentId: 'synced-1', title: 'Victim essay' }]
    const params = { user_id: 'stu', roles: 'Learner', context_id: 'ctx-VICTIM', resource_link_id: 'rl-900', custom_canvas_assignment_id: '900' }
    vi.stubGlobal('fetch', async () => { throw new Error('network down') })
    expect((await launch(params)).location).toBe('/?assignment=synced-1')
    vi.stubGlobal('fetch', async () => new Response('{}', { status: 401 }))
    expect((await launch(params)).location).toBe('/?assignment=synced-1')
    // A newcomer launching the same link from the same refused context is not
    // bound to it; they get the link's own row.
    expect((await launch({ ...params, user_id: 'newcomer' })).location).not.toContain('synced-1')
    // That row now exists for this link and context, and stu still lands on their draft.
    expect((await launch(params)).location).toBe('/?assignment=synced-1')
  })

  it('a student who started work during an outage keeps that draft after Canvas comes back and syncs; everyone else goes to the synced row', async () => {
    vi.stubGlobal('fetch', async () => { throw new Error('network down') })
    const params = {
      user_id: 'student', roles: 'Learner', context_id: 'ctx-VICTIM', resource_link_id: 'rl-900',
      resource_link_title: 'Draft essay', custom_canvas_course_id: '101', custom_canvas_assignment_id: '900',
    }
    const first = await launch(params)
    const firstRow = /assignment=([^&]+)/.exec(first.location)?.[1]
    expect(firstRow).toBeDefined()
    store.tables.sessions = [{ id: 'draft-1', userId: userBy('student').id, assignmentId: firstRow, title: 'Draft essay' }]
    // Canvas is back; a sync (here under a different title) adds its own row for assignment 900.
    stubCanvas()
    const { syncCourseAssignments } = await import('../server/lib/canvasSync')
    await syncCourseAssignments(101, 'someone')
    const synced = assignments().find((a) => (a as unknown as { canvasAssignmentId?: number }).canvasAssignmentId === 900)!
    expect(synced.id).not.toBe(firstRow)
    expect((await launch(params)).location).toBe(`/?assignment=${firstRow}`)
    expect((await launch({ ...params, user_id: 'newcomer' })).location).toBe(`/?assignment=${synced.id}`)
    expect((await launch({ ...params, user_id: 'teacher', roles: 'Instructor' })).location).toBe(`/instructor/assignments/${synced.id}`)
  })
})

type Row = AccessAssignment & { id: string; canvasAssignmentId?: number | null; instructions?: string | null }
const rows = () => assignments() as unknown as Row[]
const boundId = (location: string) => /assignment(?:=|s\/)([^&?/]+)/.exec(location)?.[1]
const restartWithCanvasDown = async () => {
  ;(await import('../server/lib/canvasSync')).clearVerifiedCourseCache()
  vi.stubGlobal('fetch', async () => { throw new Error('network down') })
}

describe('the confirmed course is recorded on synced rows (survives a restart while Canvas is down)', { timeout: 60_000 }, () => {
  it('a confirmed course-navigation launch syncs rows that carry the course context; after a restart with Canvas down, students are bound to them', async () => {
    await launch({ user_id: 'teacher', roles: 'Instructor', context_id: 'ctx-VICTIM', custom_canvas_course_id: '101' })
    await vi.waitFor(() => expect(rows().find((a) => a.canvasAssignmentId === 900)).toBeDefined())
    const synced = rows().find((a) => a.canvasAssignmentId === 900)!
    expect(synced.ltiContextId).toBe('ctx-VICTIM')
    await restartWithCanvasDown()
    const res = await launch({
      user_id: 'stu', roles: 'Learner', context_id: 'ctx-VICTIM', resource_link_id: 'rl-900',
      custom_canvas_course_id: '101', custom_canvas_assignment_id: '900',
    })
    expect(res.location).toBe(`/?assignment=${synced.id}`)
  })

  it('any confirmed launch records its context on the course rows that have none (rows from a manual sync), and only on those', async () => {
    store.tables.assignments = [
      { id: 'synced-1', title: 'Victim essay', createdBy: 'someone', canvasAssignmentId: 900, canvasCourseId: 101, ltiContextId: null },
      { id: 'other-course', title: 'Other', createdBy: 'someone', canvasAssignmentId: 901, canvasCourseId: 202, ltiContextId: null },
      { id: 'own-context', title: 'Kept', createdBy: 'someone', canvasAssignmentId: 902, canvasCourseId: 101, ltiContextId: 'ctx-KEPT' },
    ]
    // A student's course-navigation launch, confirmed by Canvas.
    await launch({ user_id: 'nav', roles: 'Learner', context_id: 'ctx-VICTIM' })
    expect(rows().find((a) => a.id === 'synced-1')!.ltiContextId).toBe('ctx-VICTIM')
    expect(rows().find((a) => a.id === 'other-course')!.ltiContextId).toBeNull()
    expect(rows().find((a) => a.id === 'own-context')!.ltiContextId).toBe('ctx-KEPT')
    await restartWithCanvasDown()
    const res = await launch({ user_id: 'stu', roles: 'Learner', context_id: 'ctx-VICTIM', resource_link_id: 'rl-900', custom_canvas_assignment_id: '900' })
    expect(res.location).toBe('/?assignment=synced-1')
  })

  it('an unconfirmed launch records nothing on synced rows', async () => {
    store.tables.assignments = [
      { id: 'synced-1', title: 'Victim essay', createdBy: 'someone', canvasAssignmentId: 900, canvasCourseId: 101, ltiContextId: null },
    ]
    await launch({ user_id: 'fab', roles: 'Instructor', context_id: 'ctx-FABRICATED', custom_canvas_course_id: '101' })
    await restartWithCanvasDown()
    await launch({ user_id: 'fab2', roles: 'Instructor', context_id: 'ctx-VICTIM', custom_canvas_course_id: '101' })
    expect(rows().find((a) => a.id === 'synced-1')!.ltiContextId).toBeNull()
  })
})

describe('a stray link row adopts its Canvas assignment once the course is confirmed', { timeout: 60_000 }, () => {
  const params = { context_id: 'ctx-VICTIM', resource_link_id: 'rl-900', custom_canvas_course_id: '101', custom_canvas_assignment_id: '900' }
  const strayUnder401 = async () => {
    vi.stubGlobal('fetch', async () => new Response('{"errors":[{"message":"Invalid access token."}]}', { status: 401 }))
    const early = await launch({ ...params, user_id: 'early', roles: 'Learner' })
    const stray = boundId(early.location)!
    expect(rows().find((a) => a.id === stray)!.canvasAssignmentId ?? null).toBeNull()
    stubCanvas()
    ;(await import('../server/lib/canvasSync')).clearVerifiedCourseCache()
    fetched = []
    return stray
  }

  it('an assignment missing from the course listing (past the first page, say) does not re-sync the course on every launch', async () => {
    canvasAssignments = { 101: [] }
    const stray = await strayUnder401()
    for (let i = 0; i < 5; i++) {
      expect((await launch({ ...params, user_id: `s${i}`, roles: 'Learner' })).location).toBe(`/?assignment=${stray}`)
    }
    expect(fetched.filter((u) => u.includes('/courses/101/assignments')).length).toBeLessThanOrEqual(1)
    expect(rows().find((a) => a.id === stray)).toMatchObject({ canvasAssignmentId: 900, canvasCourseId: 101 })
  })

  it('when no synced row exists yet, the stray row becomes the course row and gets the synced instructions; no duplicate is made', async () => {
    canvasAssignments = { 101: [{ id: 900, name: 'Victim essay', description: 'Write 500 words.' } as { id: number; name: string }] }
    const stray = await strayUnder401()
    expect((await launch({ ...params, user_id: 'later', roles: 'Learner' })).location).toBe(`/?assignment=${stray}`)
    expect((await launch({ ...params, user_id: 'teacher', roles: 'Instructor' })).location).toBe(`/instructor/assignments/${stray}`)
    expect(rows().filter((a) => a.canvasAssignmentId === 900).map((a) => a.id)).toEqual([stray])
    expect(rows().find((a) => a.id === stray)!.instructions).toBe('Write 500 words.')
  })
})

describe("a launch carrying another course's resource_link_id", { timeout: 60_000 }, () => {
  const victimLink = { id: 'victim-link', title: 'Victim essay', createdBy: 'v', ltiResourceLinkId: 'rl-v', ltiContextId: 'ctx-VICTIM', canvasAssignmentId: 900, canvasCourseId: 101 }

  it('is not bound to that course\'s row (Canvas assignment launch), with a made-up context or none', async () => {
    store.tables.assignments = [{ ...victimLink }]
    const base = { resource_link_id: 'rl-v', custom_canvas_assignment_id: '900' }
    const a = await launch({ ...base, user_id: 'fab-s', roles: 'Learner', context_id: 'ctx-FABRICATED' })
    expect(a.location).not.toContain('victim-link')
    const own = rows().find((r) => r.id === boundId(a.location))!
    expect(own.ltiContextId).toBe('ctx-FABRICATED')
    // The same made-up context reuses its own row on the next launch.
    expect((await launch({ ...base, user_id: 'fab-s2', roles: 'Learner', context_id: 'ctx-FABRICATED' })).location).toBe(a.location)
    expect((await launch({ ...base, user_id: 'fab-i', roles: 'Instructor', context_id: 'ctx-FABRICATED' })).location).not.toContain('victim-link')
    expect((await launch({ ...base, user_id: 'noctx', roles: 'Learner' })).location).not.toContain('victim-link')
    // The victim course's own launches still land on it.
    expect((await launch({ ...base, user_id: 'v-stu', roles: 'Learner', context_id: 'ctx-VICTIM' })).location).toBe('/?assignment=victim-link')
    expect(rows().find((r) => r.id === 'victim-link')).toMatchObject({ ltiContextId: 'ctx-VICTIM', ltiResourceLinkId: 'rl-v' })
  })

  it('is not bound to that course\'s row (generic LMS link)', async () => {
    store.tables.assignments = [{ id: 'm-link', title: 'Essay', createdBy: 'v', ltiResourceLinkId: 'rl-m', ltiContextId: 'ctx-M' }]
    const base = { tool_consumer_info_product_family_code: 'moodle', resource_link_id: 'rl-m' }
    const other = await launch({ ...base, user_id: 'x', roles: 'Learner', context_id: 'ctx-OTHER' })
    expect(other.location).not.toContain('m-link')
    expect(boundId(other.location)).toBeDefined()
    expect((await launch({ ...base, user_id: 'y', roles: 'Learner', context_id: 'ctx-M' })).location).toBe('/?assignment=m-link')
  })

  it('someone who already has an attempt in a link row without a context keeps it', async () => {
    store.tables.assignments = [{ id: 'legacy', title: 'Essay', createdBy: 'v', ltiResourceLinkId: 'rl-L', ltiContextId: null }]
    store.tables.users = [{ id: 'u-old', handle: 'old', name: 'old', role: 'student', ltiUserId: 'old' }]
    store.tables.sessions = [{ id: 'draft', userId: 'u-old', assignmentId: 'legacy', title: 'Essay' }]
    const base = { tool_consumer_info_product_family_code: 'moodle', resource_link_id: 'rl-L', context_id: 'ctx-M' }
    expect((await launch({ ...base, user_id: 'old', roles: 'Learner' })).location).toBe('/?assignment=legacy')
    expect((await launch({ ...base, user_id: 'new', roles: 'Learner' })).location).not.toContain('legacy')
  })
})
