/**
 * LTI 1.3 launch (dormant) of a coding assignment: like LTI 1.1, a student of
 * the course gets the hand-off page and the course's staff get the roster.
 * The row is found by its Canvas id alone, so a row of ANOTHER course is never
 * handed off. Signature verification is mocked (it is covered by
 * test/lti13.test.ts); the database is the in-memory stand-in.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetStore, store } from './helpers/memoryDb'

vi.mock('../server/db/client', async () => ({
  schema: await import('../server/db/schema'),
  db: (await import('./helpers/memoryDb')).memoryDb,
}))
const claimsFor = vi.hoisted(() => ({ next: {} as Record<string, unknown> }))
vi.mock('../server/lib/lti13', () => ({
  toolJwks: async () => ({ keys: [] }),
  verifyLaunch: async () => claimsFor.next,
}))
vi.mock('../server/lib/assignmentAccess', () => ({ ownsAssignment: async () => false }))

type Handler = (req: unknown, res: unknown) => Promise<void>
let login: Handler
let launchHandler: Handler

const ISS = 'https://canvas.example'
const CLIENT = 'client-1'
const LEARNER = ['http://purl.imsglobal.org/vocab/lis/v2/membership#Learner']
const TEACHER = ['http://purl.imsglobal.org/vocab/lis/v2/membership#Instructor']

function res() {
  return {
    statusCode: 200, location: '', body: '' as unknown, headers: {} as Record<string, string>,
    status(n: number) { this.statusCode = n; return this },
    send(b: unknown) { this.body = b; return this },
    json(b: unknown) { this.body = b; return this },
    setHeader(k: string, v: string) { this.headers[k.toLowerCase()] = v },
    cookie() {},
    redirect(to: string) { this.statusCode = 302; this.location = to },
  }
}

async function launch(claims: Record<string, unknown>) {
  const r1 = res()
  await login({ query: { iss: ISS, client_id: CLIENT, login_hint: 'h' } }, r1)
  const state = new URL(r1.location).searchParams.get('state')!
  claimsFor.next = { name: 'Pat', ...claims }
  const payload = Buffer.from(JSON.stringify({ iss: ISS, aud: CLIENT })).toString('base64url')
  const r2 = res()
  await launchHandler({ body: Buffer.from(new URLSearchParams({ id_token: `x.${payload}.y`, state }).toString()) }, r2)
  return r2
}

const CODE_ID = '00000000-0000-4000-8000-0000000000c1'
const WRITING_ID = '00000000-0000-4000-8000-0000000000a1'

beforeAll(async () => {
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  const router = (await import('../server/routes/lti13')).default as unknown as {
    stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: Handler }> } }>
  }
  const h = (path: string, m: string) => router.stack.find((l) => l.route?.path === path && l.route.methods[m])!.route!.stack.at(-1)!.handle
  login = h('/login', 'get')
  launchHandler = h('/launch', 'post')
})

beforeEach(() => {
  resetStore()
  store.tables.lti13_deployments = [{ id: 'd1', issuer: ISS, clientId: CLIENT, deploymentId: 'dep', jwksUrl: 'https://canvas.example/jwks', authLoginUrl: 'https://canvas.example/auth' }]
  store.tables.assignments = [
    { id: CODE_ID, title: 'Lab 1', mode: 'code', published: null, unlockAt: null, lockAt: null, ltiContextId: 'ctx-A', canvasCourseId: 10, canvasAssignmentId: 501, ltiResourceLinkId: null, createdBy: 'x' },
    { id: WRITING_ID, title: 'Essay', mode: null, published: null, unlockAt: null, lockAt: null, ltiContextId: 'ctx-A', canvasCourseId: 10, canvasAssignmentId: 502, ltiResourceLinkId: null, createdBy: 'x' },
  ]
  store.tables.code_configs = [{ assignmentId: CODE_ID }]
})

describe('LTI 1.3 launch of a coding assignment', { timeout: 30_000 }, () => {
  it('a student of the course gets the hand-off page, not the writing editor', async () => {
    const r = await launch({ sub: 's1', roles: LEARNER, isInstructor: false, contextId: 'ctx-A', canvasCourseId: '10', canvasAssignmentId: '501' })
    expect(r.statusCode).toBe(200)
    expect(r.location).toBe('')
    expect(String(r.body)).toContain('Lab 1')
    expect(String(r.body)).toContain('/api/code/lms/redeem')
  })

  it('an instructor of the course goes to the coding roster', async () => {
    const r = await launch({ sub: 't1', roles: TEACHER, isInstructor: true, contextId: 'ctx-A', canvasCourseId: '10', canvasAssignmentId: '501' })
    expect(r.location).toBe(`/instructor/code/${CODE_ID}`)
  })

  it('another course’s coding assignment is never handed off or opened', async () => {
    const student = await launch({ sub: 's2', roles: LEARNER, isInstructor: false, contextId: 'ctx-B', canvasCourseId: '20', canvasAssignmentId: '501' })
    expect(student.location).toBe('/')
    expect(String(student.body)).not.toContain('redeem')
    const teacher = await launch({ sub: 't2', roles: TEACHER, isInstructor: true, contextId: 'ctx-B', canvasCourseId: '20', canvasAssignmentId: '501' })
    expect(teacher.location).toBe('/instructor')
  })

  it('writing launches are unchanged', async () => {
    const s = await launch({ sub: 's3', roles: LEARNER, isInstructor: false, contextId: 'ctx-A', canvasCourseId: '10', canvasAssignmentId: '502' })
    expect(s.location).toBe(`/?assignment=${WRITING_ID}`)
    const t = await launch({ sub: 't3', roles: TEACHER, isInstructor: true, contextId: 'ctx-A', canvasCourseId: '10', canvasAssignmentId: '502' })
    expect(t.location).toBe('/instructor')
  })
})
