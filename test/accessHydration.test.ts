import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Request, Response } from 'express'
const fake = vi.hoisted(() => ({ batches: [] as Array<unknown[] | Error> }))
vi.mock('../server/db/client', async () => ({
  schema: await import('../server/db/schema'),
  db: { select: () => {
    const q = { from: () => q, where: () => q, limit: async () => {
      const result = fake.batches.shift()
      if (result instanceof Error) throw result
      return result ?? []
    } }
    return q
  } },
}))
import { attachUser, requireInstructor } from '../server/middleware/currentUser'
import { canReadSession, ownsAssignment } from '../server/lib/assignmentAccess'
const instructor = { id: 'i', handle: 'instr_i', role: 'instructor' }
// cookie(): a bare-id cookie (pre-versioning) is upgraded in place (sessionCookie.ts).
const response = () => ({ cookie: vi.fn(), clearCookie: vi.fn(), setHeader: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn() })
beforeEach(() => { fake.batches = []; vi.spyOn(console, 'error').mockImplementation(() => {}) })

describe('authentication dependency failures', () => {
  it.each([false, true])('returns retryable 503 and preserves cookies on hydration/revocation failure: %s', second => {
    return (async () => {
      fake.batches = second ? [[instructor], new Error('synthetic failure')] : [new Error('synthetic failure')]
      const req = { signedCookies: { asu_uid: 'i' } } as unknown as Request
      const res = response(), next = vi.fn()
      await attachUser(req, res as unknown as Response, next)
      expect(res.status).toHaveBeenCalledWith(503)
      expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '3')
      expect(res.clearCookie).not.toHaveBeenCalled()
      expect(req.user).toBeUndefined()
      expect(next).not.toHaveBeenCalled()
      const privileged = vi.fn(); requireInstructor(req, res as unknown as Response, privileged)
      expect(privileged).not.toHaveBeenCalled()
    })()
  })
  it('still clears a successfully checked revoked identity', async () => {
    fake.batches = [[instructor], []]
    const req = { signedCookies: { asu_uid: 'i' } } as unknown as Request
    const res = response(), next = vi.fn()
    await attachUser(req, res as unknown as Response, next)
    expect(res.clearCookie).toHaveBeenCalledWith('asu_uid')
    expect(req.user).toBeUndefined(); expect(next).toHaveBeenCalledOnce()
  })
})

describe('assignment authorization', () => {
  it('permits owners/admin and rejects unrelated instructors, even for LMS assignments', async () => {
    expect(await canReadSession({ ...instructor, role: 'student' }, { userId: 'i', assignmentId: 'a' })).toBe(true)
    expect(await ownsAssignment({ ...instructor, handle: 'pilot-instructor' }, null)).toBe(true)
    fake.batches = [[{ createdBy: 'someone-else', ltiResourceLinkId: 'resource', canvasCourseId: 42 }], []]
    expect(await canReadSession(instructor, { userId: 'student', assignmentId: 'a' })).toBe(false)
    fake.batches = [[{ createdBy: 'i' }]]
    expect(await ownsAssignment(instructor, 'a')).toBe(true)
  })

  // Security audit: "first toucher owns it". An LMS assignment that a student's
  // launch materialized (createdBy = that student) belongs to the course.
  const lmsRow = { createdBy: 'student-first', ltiResourceLinkId: 'rl', ltiContextId: 'ctx', canvasAssignmentId: 7, canvasCourseId: 42 }
  const fresh = new Date()
  it('grants an LMS assignment to the course’s instructors and TAs, never to its first launcher', async () => {
    fake.batches = [[lmsRow], [{ contextId: 'ctx', canvasCourseId: 42, role: 'instructor', lastLaunchAt: fresh }]]
    expect(await ownsAssignment(instructor, 'a')).toBe(true)
    fake.batches = [[lmsRow], [{ contextId: 'ctx', canvasCourseId: 42, role: 'ta', lastLaunchAt: fresh }]]
    expect(await ownsAssignment(instructor, 'a', 'read')).toBe(true)
    fake.batches = [[lmsRow], [{ contextId: 'ctx', canvasCourseId: 42, role: 'ta', lastLaunchAt: fresh }]]
    expect(await ownsAssignment(instructor, 'a', 'write')).toBe(false)
    // The student who launched first, later an instructor somewhere else.
    fake.batches = [[lmsRow], [{ contextId: 'ctx', canvasCourseId: 42, role: 'student', lastLaunchAt: fresh }]]
    expect(await ownsAssignment({ id: 'student-first', handle: 'lti_s', role: 'instructor' }, 'a')).toBe(false)
    fake.batches = [[lmsRow], []]
    expect(await ownsAssignment({ id: 'student-first', handle: 'lti_s', role: 'instructor' }, 'a')).toBe(false)
  })
})

describe('public demo cookie', () => {
  const hydrate = async (cookie: string | undefined) => {
    const req = { signedCookies: cookie ? { asu_demo: cookie } : {} } as unknown as Request
    await attachUser(req, response() as unknown as Response, vi.fn())
    return req.demoSession
  }
  it('authorizes only the canned demo session, never a guest-minted one', async () => {
    vi.stubEnv('DEMO_SESSION_ID', 'canned')
    expect(await hydrate('canned')).toBe('canned')
    expect(await hydrate('guest-own-session')).toBeNull()
    expect(await hydrate(undefined)).toBeNull()
    vi.stubEnv('DEMO_SESSION_ID', '')
    expect(await hydrate('canned')).toBeNull()
    vi.unstubAllEnvs()
  })
})

describe('admin sessions are bound to the current admin token', () => {
  const admin = { id: 'a', handle: 'pilot-instructor', role: 'instructor' }
  it('accepts the binding minted for the current token and rejects stale or missing ones', async () => {
    vi.stubEnv('ADMIN_LOGIN_TOKEN', 'x'.repeat(32))
    const { adminBinding } = await import('../server/middleware/currentUser')
    const current = adminBinding()
    const run = async (binding: string | undefined) => {
      fake.batches = [[admin]]
      const req = { signedCookies: { asu_uid: 'a', ...(binding ? { asu_admin: binding } : {}) } } as unknown as Request
      const res = response()
      await attachUser(req, res as unknown as Response, vi.fn())
      return { user: req.user, res }
    }
    expect((await run(current!)).user).toEqual(admin)
    const missing = await run(undefined)
    expect(missing.user).toBeUndefined()
    expect(missing.res.clearCookie).toHaveBeenCalledWith('asu_uid')
    vi.stubEnv('ADMIN_LOGIN_TOKEN', 'y'.repeat(32)) // rotated
    expect((await run(current!)).user).toBeUndefined()
    vi.unstubAllEnvs()
  })
})
