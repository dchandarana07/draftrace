/**
 * LTI 1.1 launch → course membership and assignment binding, driven through
 * the real router with a locally signed (OAuth 1.0a HMAC-SHA1) launch and an
 * in-memory stand-in for the database. The stand-in understands only the
 * queries this route makes (equality lookups and inserts/updates); the SQL
 * itself is covered by the DB-backed suites.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import crypto from 'node:crypto'
import { resetStore, store } from './helpers/memoryDb'

vi.mock('../server/db/client', async () => ({
  schema: await import('../server/db/schema'),
  db: (await import('./helpers/memoryDb')).memoryDb,
}))

const KEY = 'launch-test-key'
const SECRET = 'launch-test-secret'
const URL_ = 'https://tool.example/api/lti/launch'

function enc(s: string) {
  return encodeURIComponent(s).replace(/[!*'()]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
}
function signed(params: Record<string, string>, secret = SECRET): Buffer {
  const p: Record<string, string> = {
    lti_message_type: 'basic-lti-launch-request',
    lti_version: 'LTI-1p0',
    oauth_consumer_key: KEY,
    oauth_nonce: crypto.randomUUID(),
    oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_signature_method: 'HMAC-SHA1',
    oauth_version: '1.0',
    ...params,
  }
  const norm = Object.keys(p).sort().map((k) => `${enc(k)}=${enc(p[k])}`).join('&')
  const base = `POST&${enc(URL_)}&${enc(norm)}`
  p.oauth_signature = crypto.createHmac('sha1', `${enc(secret)}&`).update(base).digest('base64')
  return Buffer.from(new URLSearchParams(p).toString())
}

let launchHandler: (req: unknown, res: unknown) => Promise<void>
async function launch(params: Record<string, string>, secret?: string) {
  const res = {
    statusCode: 200, location: '', body: '' as unknown, cookies: [] as unknown[],
    status(n: number) { this.statusCode = n; return this },
    send(b: unknown) { this.body = b; return this },
    setHeader() {},
    cookie(...a: unknown[]) { this.cookies.push(a) },
    redirect(to: string) { this.statusCode = 302; this.location = to },
  }
  await launchHandler({ body: signed(params, secret), protocol: 'https', get: () => 'tool.example', originalUrl: '/api/lti/launch' }, res)
  return res
}
const memberships = () => store.tables.course_memberships ?? []
const assignments = () => store.tables.assignments ?? []
const userBy = (ltiUserId: string) => (store.tables.users ?? []).find((u) => u.ltiUserId === ltiUserId)!

beforeAll(async () => {
  vi.stubEnv('LTI_CONSUMER_KEY', KEY)
  vi.stubEnv('LTI_SHARED_SECRET', SECRET)
  vi.stubEnv('LTI_LAUNCH_URL', URL_)
  vi.stubEnv('LTI_APP_BASE', '')
  vi.stubEnv('CANVAS_BASE_URL', '')
  vi.stubEnv('CANVAS_API_TOKEN', '')
  const router = (await import('../server/routes/lti')).default as unknown as {
    stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: typeof launchHandler }> } }>
  }
  launchHandler = router.stack.find((l) => l.route?.path === '/launch' && l.route.methods.post)!.route!.stack.at(-1)!.handle
})
afterAll(() => { vi.unstubAllEnvs() })
beforeEach(() => { resetStore() })

describe('LTI 1.1 launch records course membership', () => {
  it('records nothing when the signature is wrong', async () => {
    const res = await launch({ user_id: 'u1', roles: 'Instructor', context_id: 'ctx-A' }, 'not-the-secret')
    expect(res.statusCode).toBe(401)
    expect(memberships()).toHaveLength(0)
    expect(store.tables.users ?? []).toHaveLength(0)
  })

  it('records the role for THIS course on every launch, and the latest launch wins', async () => {
    // Canvas REST is off here, so the launch's course id cannot be confirmed
    // and is not kept (test/lmsCourseTrust.test.ts covers the confirmed case).
    await launch({ user_id: 'u1', roles: 'urn:lti:role:ims/lis/TeachingAssistant', context_id: 'ctx-A', custom_canvas_course_id: '101', tool_consumer_info_product_family_code: 'canvas' })
    expect(memberships()).toEqual([expect.objectContaining({ contextId: 'ctx-A', canvasCourseId: null, role: 'ta', userId: userBy('u1').id })])
    // Same person, same course, now without the Canvas course id and as a Learner.
    await launch({ user_id: 'u1', roles: 'Learner', context_id: 'ctx-A', tool_consumer_info_product_family_code: 'canvas' })
    expect(memberships()).toHaveLength(1)
    expect(memberships()[0]).toMatchObject({ role: 'student' })
  })

  it('keeps one membership per course, so a TA elsewhere is still a student here', async () => {
    await launch({ user_id: 'u2', roles: 'Instructor', context_id: 'ctx-A', tool_consumer_info_product_family_code: 'canvas' })
    await launch({ user_id: 'u2', roles: 'Learner', context_id: 'ctx-B', tool_consumer_info_product_family_code: 'canvas' })
    expect(memberships().map((m) => [m.contextId, m.role]).sort()).toEqual([['ctx-A', 'instructor'], ['ctx-B', 'student']])
  })

  it('does not take institution Faculty as a course role', async () => {
    await launch({ user_id: 'u3', roles: 'urn:lti:instrole:ims/lis/Faculty,Learner', context_id: 'ctx-A', tool_consumer_info_product_family_code: 'canvas' })
    expect(memberships()[0].role).toBe('student')
    expect(userBy('u3').role).toBe('student')
  })

  it('records none for a launch that names no course', async () => {
    const res = await launch({ user_id: 'u4', roles: 'Learner', resource_link_id: 'rl-x' })
    expect(res.statusCode).toBe(302)
    expect(memberships()).toHaveLength(0)
  })
})

describe('LTI 1.1 launch binds the right assignment', () => {
  it('a Moodle-style link IS the assignment: materialized with its course, student sent into it', async () => {
    const res = await launch({
      user_id: 'm-student', roles: 'Learner', context_id: 'moodle-course-7', resource_link_id: 'moodle-link-1',
      resource_link_title: 'Essay 1', tool_consumer_info_product_family_code: 'moodle',
    })
    expect(assignments()).toHaveLength(1)
    const a = assignments()[0]
    expect(a).toMatchObject({ title: 'Essay 1', ltiResourceLinkId: 'moodle-link-1', ltiContextId: 'moodle-course-7' })
    expect(a.createdBy).toBe(userBy('m-student').id) // provenance only: the course owns it
    expect(res.location).toBe(`/?assignment=${a.id}`)
    // The teacher's later launch of the same link binds to the same row and opens its submissions.
    const t = await launch({
      user_id: 'm-teacher', roles: 'Instructor', context_id: 'moodle-course-7', resource_link_id: 'moodle-link-1',
      tool_consumer_info_product_family_code: 'moodle',
    })
    expect(assignments()).toHaveLength(1)
    expect(t.location).toBe(`/instructor/assignments/${a.id}`)
  })

  it('an assignment made by a launch starts with Ask AI Off when this server has no AI provider, On when it has one', async () => {
    vi.stubEnv('ASKAI_API_KEY', '')
    await launch({ user_id: 's1', roles: 'Learner', context_id: 'c-1', resource_link_id: 'link-no-ai', resource_link_title: 'Essay A' })
    expect(assignments().find((a) => a.ltiResourceLinkId === 'link-no-ai')?.aiEnabled).toBe(false)
    vi.stubEnv('ASKAI_API_KEY', 'test-key-not-real')
    await launch({ user_id: 's1', roles: 'Learner', context_id: 'c-1', resource_link_id: 'link-ai', resource_link_title: 'Essay B' })
    // Left to the column default (On).
    expect(assignments().find((a) => a.ltiResourceLinkId === 'link-ai')?.aiEnabled).not.toBe(false)
    vi.stubEnv('ASKAI_API_KEY', '')
  })

  it('a Canvas course-navigation launch binds nothing', async () => {
    const res = await launch({
      user_id: 'c-student', roles: 'Learner', context_id: 'ctx-A', resource_link_id: 'nav-link',
      custom_canvas_course_id: '101', tool_consumer_info_product_family_code: 'canvas',
    })
    expect(assignments()).toHaveLength(0)
    expect(res.location).toBe('/')
    expect(memberships()).toHaveLength(1)
  })

  it('without Canvas REST, a context-less synced row is not bound on the launch\'s claim alone, and nothing is written onto it', async () => {
    store.tables.assignments = [{ id: 'synced-1', title: 'Synced', createdBy: 'someone', canvasAssignmentId: 555, canvasCourseId: 101, ltiContextId: null }]
    const res = await launch({
      user_id: 'c-teacher', roles: 'Instructor', context_id: 'ctx-A', resource_link_id: 'rl-555',
      custom_canvas_assignment_id: '555', custom_canvas_course_id: '101', tool_consumer_info_product_family_code: 'canvas',
    })
    // REST is off here, so course 101 is only the launch's claim (anyone can
    // type it): the launch gets its own link's row, not the synced one
    // (test/lmsCourseTrust.test.ts: confirmed and outage cases).
    expect(res.location).not.toContain('synced-1')
    expect(res.location).toMatch(/^\/instructor\/assignments\//)
    expect(assignments().find((a) => a.id === 'synced-1')!.ltiContextId).toBeNull()
  })

  it('without Canvas REST, a student who already has an attempt in a context-less synced row keeps landing on it', async () => {
    store.tables.assignments = [{ id: 'synced-1', title: 'Synced', createdBy: 'someone', canvasAssignmentId: 555, canvasCourseId: 101, ltiContextId: null }]
    const params = {
      user_id: 'c-student', roles: 'Learner', context_id: 'ctx-A', resource_link_id: 'rl-555',
      custom_canvas_assignment_id: '555', custom_canvas_course_id: '101', tool_consumer_info_product_family_code: 'canvas',
    }
    // Their draft there predates this check (or was bound during a Canvas outage).
    store.tables.users = [{ id: 'stu-1', handle: 'lti_c-student_x', name: 'S', role: 'student', ltiUserId: 'c-student' }]
    store.tables.sessions = [{ id: 'draft-1', userId: 'stu-1', assignmentId: 'synced-1', title: 'Synced' }]
    const res = await launch(params)
    expect(res.location).toBe('/?assignment=synced-1')
    expect(assignments().find((a) => a.id === 'synced-1')!.ltiContextId).toBeNull()
  })

  it('never binds a row that belongs to another LTI context', async () => {
    store.tables.assignments = [{ id: 'other-course', title: 'Other', createdBy: 'someone', canvasAssignmentId: 557, canvasCourseId: 202, ltiContextId: 'ctx-OTHER' }]
    const res = await launch({
      user_id: 'c-student', roles: 'Learner', context_id: 'ctx-A', resource_link_id: 'rl-557',
      custom_canvas_assignment_id: '557', custom_canvas_course_id: '202', tool_consumer_info_product_family_code: 'canvas',
    })
    expect(res.location).not.toContain('other-course')
    expect(assignments().find((a) => a.id === 'other-course')!.ltiContextId).toBe('ctx-OTHER')
  })

  it('a designer launch from an assignment lands on the dashboard, not on student work', async () => {
    store.tables.assignments = [{ id: 'synced-2', title: 'Synced', createdBy: 'someone', canvasAssignmentId: 556, canvasCourseId: 101, ltiContextId: 'ctx-A' }]
    const res = await launch({
      user_id: 'c-designer', roles: 'urn:lti:role:ims/lis/ContentDeveloper', context_id: 'ctx-A', resource_link_id: 'rl-556',
      custom_canvas_assignment_id: '556', custom_canvas_course_id: '101', tool_consumer_info_product_family_code: 'canvas',
    })
    expect(res.location).toBe('/instructor')
    expect(memberships()[0].role).toBe('designer')
  })
})
