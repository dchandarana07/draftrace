/**
 * Staff deletion of student data (server/lib/dataDeletion.ts and
 * server/routes/dataControls.ts), against a scripted database double. The
 * real-PostgreSQL cascade and orphan-identity checks are in
 * test/dataControlsDb.test.ts, and for coding attempts in
 * test/codeDataControls.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type Row = { id: string; userId: string; assignmentId: string | null; submittedAt: Date | null; deadlineAt: Date | null; lastSeenAt: Date }
const state = vi.hoisted(() => ({
  rows: [] as Row[],
  /** code_attempts rows the coding side of a delete finds. */
  codeRows: [] as Array<Row & { openSeenAt: Date | null }>,
  deletedAttempts: 0,
  locked: false,
  deletedSessions: 0,
  deletedUsers: [] as string[],
  audit: [] as unknown[],
  lookup: [] as unknown[],
  owns: true,
  /** A course TA: may read the assignment's data but not change it. */
  readOnly: false,
}))

vi.mock('../server/db/client', async () => {
  const schema = await import('../server/db/schema')
  const chain = (result: (table: unknown) => unknown) => {
    const q: Record<string, unknown> = {}
    let table: unknown = null
    for (const k of ['where', 'limit', 'orderBy']) q[k] = () => q
    q.from = (t: unknown) => { table = t; return q }
    q.for = (mode: string) => { expect(mode).toBe('update'); state.locked = true; return Promise.resolve(result(table)) }
    q.limit = () => Promise.resolve(result(table))
    return q
  }
  const tx = {
    select: () => chain((table) => (table === schema.codeAttempts ? state.codeRows : state.rows)),
    delete: (table: unknown) => ({
      where: () => {
        expect(state.locked).toBe(true)
        if (table === schema.sessions) { state.deletedSessions += state.rows.length; return Promise.resolve() }
        if (table === schema.codeAttempts) { state.deletedAttempts += state.codeRows.length; return Promise.resolve() }
        return { returning: async () => state.deletedUsers.map((id) => ({ id })) }
      },
    }),
    insert: (table: unknown) => ({ values: async (v: unknown) => { expect(table).toBe(schema.dataDeletions); state.audit.push(v) } }),
  }
  return {
    schema,
    db: {
      transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
      select: () => chain(() => state.lookup),
    },
    pool: {},
  }
})
vi.mock('../server/lib/assignmentAccess', () => ({
  ownsAssignment: vi.fn(async (_u: unknown, _a: unknown, mode: 'read' | 'write' = 'read') =>
    state.owns && !(mode === 'write' && state.readOnly)),
}))

import { ACTIVE_WRITING_MS, codeCandidate, codeDeletionEnabled, deleteStudentData, deletionBlock } from '../server/lib/dataDeletion'
import { DEADLINE_INGEST_GRACE_MS } from '../server/lib/assignmentGate'
import router from '../server/routes/dataControls'
import { requireInstructor } from '../server/middleware/currentUser'

const NOW = Date.parse('2026-11-17T12:00:00Z')
const ago = (ms: number) => new Date(NOW - ms)
const actor = { id: '00000000-0000-4000-8000-000000000001', handle: 'teacher' }

beforeEach(() => {
  state.rows = []
  state.codeRows = []
  state.deletedAttempts = 0
  state.locked = false
  state.deletedSessions = 0
  state.deletedUsers = []
  state.audit = []
  state.lookup = []
  state.owns = true
  state.readOnly = false
  delete process.env.DEMO_SESSION_ID
  // Coding-data deletion is off unless a test turns it on (CODE_DELETION_ENABLED=1).
  vi.stubEnv('CODE_DELETION_ENABLED', undefined)
})
afterEach(() => { vi.unstubAllEnvs() })

describe('deletionBlock: never delete an attempt a student may still be writing', () => {
  it('a sealed attempt is always deletable, even one touched a moment ago', () => {
    expect(deletionBlock({ submittedAt: ago(1000), deadlineAt: null, lastSeenAt: ago(0) }, NOW)).toBeNull()
  })
  it('a timed attempt is blocked until its deadline plus the ingest grace (the sweeper seals it then)', () => {
    expect(deletionBlock({ submittedAt: null, deadlineAt: ago(-60_000), lastSeenAt: ago(ACTIVE_WRITING_MS * 2) }, NOW)).toBe('time_remaining')
    expect(deletionBlock({ submittedAt: null, deadlineAt: ago(DEADLINE_INGEST_GRACE_MS - 1000), lastSeenAt: ago(ACTIVE_WRITING_MS * 2) }, NOW)).toBe('time_remaining')
    expect(deletionBlock({ submittedAt: null, deadlineAt: ago(DEADLINE_INGEST_GRACE_MS + 1000), lastSeenAt: ago(ACTIVE_WRITING_MS * 2) }, NOW)).toBeNull()
  })
  it('an untimed draft is blocked while recently active and deletable once abandoned', () => {
    expect(deletionBlock({ submittedAt: null, deadlineAt: null, lastSeenAt: ago(ACTIVE_WRITING_MS - 1000) }, NOW)).toBe('recently_active')
    expect(deletionBlock({ submittedAt: null, deadlineAt: null, lastSeenAt: ago(ACTIVE_WRITING_MS + 1000) }, NOW)).toBeNull()
  })
  it('a coding attempt counts the open workspace heartbeat as a sign of life, whichever is later', () => {
    const base = { submittedAt: null, deadlineAt: null }
    expect(deletionBlock(codeCandidate({ ...base, lastSeenAt: ago(ACTIVE_WRITING_MS * 4), openSeenAt: ago(1000) }), NOW)).toBe('recently_active')
    expect(deletionBlock(codeCandidate({ ...base, lastSeenAt: ago(1000), openSeenAt: ago(ACTIVE_WRITING_MS * 4) }), NOW)).toBe('recently_active')
    expect(deletionBlock(codeCandidate({ ...base, lastSeenAt: ago(ACTIVE_WRITING_MS + 1000), openSeenAt: null }), NOW)).toBeNull()
    expect(deletionBlock(codeCandidate({ ...base, submittedAt: ago(10), lastSeenAt: ago(0), openSeenAt: ago(0) }), NOW)).toBeNull()
  })
  it('a timed attempt past its grace that is still being touched stays blocked', () => {
    expect(deletionBlock({ submittedAt: null, deadlineAt: ago(DEADLINE_INGEST_GRACE_MS * 2), lastSeenAt: ago(1000) }, NOW)).toBe('recently_active')
  })
})

describe('deleteStudentData', () => {
  const sealed = (id: string, userId = 'u-' + id): Row => ({ id, userId, assignmentId: 'a1', submittedAt: ago(3_600_000), deadlineAt: null, lastSeenAt: ago(3_600_000) })

  it('refuses the WHOLE assignment when anyone may still be writing, and deletes nothing', async () => {
    state.rows = [sealed('s1'), { ...sealed('s2'), submittedAt: null, lastSeenAt: ago(60_000) }]
    const out = await deleteStudentData({ kind: 'assignment', assignmentId: 'a1' }, actor, NOW)
    expect(out).toMatchObject({ ok: false, status: 409, body: { code: 'session_active', blocked: 1 } })
    expect(state.deletedSessions).toBe(0)
    expect(state.audit).toEqual([])
  })

  it('deletes under the row lock, removes orphaned anonymous identities, and audits ids and counts only', async () => {
    const log = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    state.rows = [sealed('s1'), sealed('s2')]
    state.deletedUsers = ['u-s1']
    const out = await deleteStudentData({ kind: 'assignment', assignmentId: 'a1' }, actor, NOW)
    expect(out).toEqual({ ok: true, sessions: 2, attempts: 0, users: 1 })
    expect(state.locked).toBe(true)
    expect(state.audit).toEqual([{
      actorId: actor.id, actorHandle: 'teacher', scope: 'assignment', assignmentId: 'a1',
      sessionIds: ['s1', 's2'], sessions: 2, users: 1,
    }])
    const line = log.mock.calls.map((c) => String(c[0])).find((l) => l.includes('"data_deleted"'))
    expect(line).toBeDefined()
    expect(JSON.parse(line!)).toMatchObject({ event: 'data_deleted', by: actor.id, scope: 'assignment', assignment: 'a1', sessions: 2, users: 1 })
    log.mockRestore()
  })

  it('a missing single attempt is a 404, and an empty assignment deletes and audits nothing', async () => {
    expect(await deleteStudentData({ kind: 'session', sessionId: 's9' }, actor, NOW)).toMatchObject({ ok: false, status: 404 })
    expect(await deleteStudentData({ kind: 'assignment', assignmentId: 'a1' }, actor, NOW)).toEqual({ ok: true, sessions: 0, attempts: 0, users: 0 })
    expect(state.audit).toEqual([])
  })

  it('one sealed attempt: the audit names its assignment', async () => {
    state.rows = [sealed('s1')]
    expect(await deleteStudentData({ kind: 'session', sessionId: 's1' }, actor, NOW)).toEqual({ ok: true, sessions: 1, attempts: 0, users: 0 })
    expect(state.audit[0]).toMatchObject({ scope: 'session', assignmentId: 'a1', sessionIds: ['s1'] })
  })
})

describe('routes: authorization before anything is touched', () => {
  type Res = { statusCode: number; body: any; status(n: number): Res; json(b: unknown): Res }
  const res = (): Res => ({ statusCode: 200, body: undefined, status(n) { this.statusCode = n; return this }, json(b) { this.body = b; return this } })
  const handler = (path: string) => {
    const layer = (router as any).stack.find((l: any) => l.route?.path === path && l.route.methods.delete)
    return layer.route.stack.at(-1).handle
  }
  const instructor = { id: actor.id, handle: 'teacher', role: 'instructor', name: 'T' }
  const SID = '11111111-1111-4111-8111-111111111111'
  const AID = '22222222-2222-4222-8222-222222222222'

  it('the middleware refuses students and anonymous callers', () => {
    for (const [user, code] of [[undefined, 401], [{ id: 'x', handle: 'kid', role: 'student' }, 403]] as const) {
      const r = res(); const next = vi.fn()
      requireInstructor({ user } as any, r as any, next)
      expect(next).not.toHaveBeenCalled()
      expect(r.statusCode).toBe(code)
    }
    for (const path of ['/sessions/:id', '/code-attempts/:id', '/assignments/:id/data']) {
      const layer = (router as any).stack.find((l: any) => l.route?.path === path)
      expect(layer.route.stack[0].handle).toBe(requireInstructor)
    }
  })

  it('an instructor who does not teach the assignment gets 403 and nothing is deleted', async () => {
    state.owns = false
    state.lookup = [{ assignmentId: AID }]
    state.rows = [sealed('s1')]
    const r = res()
    await handler('/sessions/:id')({ params: { id: SID }, user: instructor }, r)
    expect(r.statusCode).toBe(403)
    const r2 = res()
    state.lookup = [{ id: AID }]
    await handler('/assignments/:id/data')({ params: { id: AID }, user: instructor }, r2)
    expect(r2.statusCode).toBe(403)
    expect(state.deletedSessions).toBe(0)
  })

  it("a course TA (read access only) gets 403 read_only and nothing is deleted", async () => {
    state.readOnly = true
    state.lookup = [{ assignmentId: AID }]
    state.rows = [sealed('s1')]
    const r = res()
    await handler('/sessions/:id')({ params: { id: SID }, user: instructor }, r)
    expect(r.statusCode).toBe(403)
    expect(r.body.code).toBe('read_only')
    const r2 = res()
    state.lookup = [{ id: AID }]
    await handler('/assignments/:id/data')({ params: { id: AID }, user: instructor }, r2)
    expect(r2.statusCode).toBe(403)
    expect(r2.body.code).toBe('read_only')
    expect(state.deletedSessions).toBe(0)
  })

  it('the owner deletes; missing records are 404; the demo record is protected', async () => {
    state.lookup = [{ assignmentId: AID }]
    state.rows = [sealed(SID)]
    const ok = res()
    await handler('/sessions/:id')({ params: { id: SID }, user: instructor }, ok)
    expect(ok.statusCode).toBe(200)
    expect(ok.body).toEqual({ ok: true, sessions: 1, attempts: 0, users: 0 })

    state.lookup = []
    const missing = res()
    await handler('/sessions/:id')({ params: { id: SID }, user: instructor }, missing)
    expect(missing.statusCode).toBe(404)

    process.env.DEMO_SESSION_ID = SID
    const demo = res()
    await handler('/sessions/:id')({ params: { id: SID }, user: instructor }, demo)
    expect(demo.statusCode).toBe(409)
  })

  it('a coding assignment is deleted through the same route: its attempts go, audited as coding attempts', async () => {
    vi.stubEnv('CODE_DELETION_ENABLED', '1')
    // The stopgap refused these (the session cascade deleted nothing and reported success).
    state.lookup = [{ id: AID, mode: 'code' }]
    state.codeRows = [{ ...sealed('c1'), openSeenAt: null }]
    const whole = res()
    await handler('/assignments/:id/data')({ params: { id: AID }, user: instructor }, whole)
    expect(whole.statusCode).toBe(200)
    expect(whole.body).toEqual({ ok: true, sessions: 0, attempts: 1, users: 0 })
    expect(state.deletedAttempts).toBe(1)
    expect(state.audit).toEqual([expect.objectContaining({ scope: 'code_assignment', assignmentId: AID, sessionIds: ['c1'], sessions: 1 })])
  })

  it('one coding attempt: write access only, through DELETE /code-attempts/:id', async () => {
    vi.stubEnv('CODE_DELETION_ENABLED', '1')
    state.lookup = [{ assignmentId: AID }]
    state.codeRows = [{ ...sealed('c1'), openSeenAt: null }]
    state.readOnly = true
    const ta = res()
    await handler('/code-attempts/:id')({ params: { id: SID }, user: instructor }, ta)
    expect(ta.statusCode).toBe(403)
    expect(ta.body.code).toBe('read_only')
    expect(state.deletedAttempts).toBe(0)
    state.readOnly = false
    const ok = res()
    await handler('/code-attempts/:id')({ params: { id: SID }, user: instructor }, ok)
    expect(ok.statusCode).toBe(200)
    expect(ok.body).toEqual({ ok: true, sessions: 0, attempts: 1, users: 0 })
    expect(state.audit[0]).toMatchObject({ scope: 'code_attempt', assignmentId: AID, sessionIds: ['c1'] })
    state.lookup = []
    const gone = res()
    await handler('/code-attempts/:id')({ params: { id: SID }, user: instructor }, gone)
    expect(gone.statusCode).toBe(404)
  })

  it('an open coding workspace (heartbeat within 15 minutes) blocks deletion though nothing was typed', async () => {
    vi.stubEnv('CODE_DELETION_ENABLED', '1')
    state.lookup = [{ assignmentId: AID }]
    // The route judges at the real clock.
    state.codeRows = [{ ...sealed('c1'), submittedAt: null, lastSeenAt: new Date(Date.now() - ACTIVE_WRITING_MS * 3), openSeenAt: new Date(Date.now() - 60_000) }]
    const r = res()
    await handler('/code-attempts/:id')({ params: { id: SID }, user: instructor }, r)
    expect(r.statusCode).toBe(409)
    expect(r.body.code).toBe('session_active')
    expect(state.deletedAttempts).toBe(0)
    expect(state.audit).toEqual([])
  })

  it('a writing assignment with a non-code mode still deletes', async () => {
    state.lookup = [{ id: AID, mode: 'quiz' }]
    state.rows = [sealed(SID)]
    const r = res()
    await handler('/assignments/:id/data')({ params: { id: AID }, user: instructor }, r)
    expect(r.statusCode).toBe(200)
    expect(r.body).toEqual({ ok: true, sessions: 1, attempts: 0, users: 0 })
  })

  describe('with coding-data deletion off (the default: CODE_DELETION_ENABLED is not 1)', () => {
    it('only the value 1 turns it on', () => {
      for (const v of [undefined, '', '0', 'true', 'yes', ' 1', 'on']) expect(codeDeletionEnabled({ CODE_DELETION_ENABLED: v } as NodeJS.ProcessEnv), String(v)).toBe(false)
      expect(codeDeletionEnabled({ CODE_DELETION_ENABLED: '1' } as NodeJS.ProcessEnv)).toBe(true)
    })

    it('one coding attempt is refused, plainly, before anything is looked up or deleted', async () => {
      state.lookup = [{ assignmentId: AID }]
      state.codeRows = [{ ...sealed('c1'), openSeenAt: null }]
      const r = res()
      await handler('/code-attempts/:id')({ params: { id: SID }, user: instructor }, r)
      expect(r.statusCode).toBe(409)
      expect(r.body).toMatchObject({ code: 'code_deletion_off' })
      expect(r.body.error).toMatch(/turned off on this site, so nothing was deleted/)
      // Said once.
      expect(r.body.error.match(/nothing was deleted/gi)).toHaveLength(1)
      expect(state.locked).toBe(false)
      expect(state.deletedAttempts).toBe(0)
      expect(state.audit).toEqual([])
      // The library refuses too, whoever calls it.
      expect(await deleteStudentData({ kind: 'code_attempt', attemptId: 'c1' }, actor, NOW)).toMatchObject({ ok: false, status: 409, body: { code: 'code_deletion_off' } })
      expect(state.deletedAttempts).toBe(0)
    })

    it('an assignment with coding attempts is refused WHOLE: its writing data is not deleted either', async () => {
      state.lookup = [{ id: AID, mode: 'code' }]
      state.rows = [sealed('s1')]
      state.codeRows = [{ ...sealed('c1'), openSeenAt: null }]
      const r = res()
      await handler('/assignments/:id/data')({ params: { id: AID }, user: instructor }, r)
      expect(r.statusCode).toBe(409)
      expect(r.body.code).toBe('code_deletion_off')
      expect(r.body.error).toMatch(/This assignment has coding attempts/)
      expect(state.deletedSessions).toBe(0)
      expect(state.deletedAttempts).toBe(0)
      expect(state.audit).toEqual([])
    })

    it('writing data is deleted exactly as before when the assignment has no coding attempt', async () => {
      state.lookup = [{ id: AID, mode: 'quiz' }]
      state.rows = [sealed(SID)]
      const r = res()
      await handler('/assignments/:id/data')({ params: { id: AID }, user: instructor }, r)
      expect(r.statusCode).toBe(200)
      expect(r.body).toEqual({ ok: true, sessions: 1, attempts: 0, users: 0 })
      const one = res()
      state.lookup = [{ assignmentId: AID }]
      await handler('/sessions/:id')({ params: { id: SID }, user: instructor }, one)
      expect(one.statusCode).toBe(200)
    })
  })

  function sealed(id: string): Row {
    return { id, userId: 'u-' + id, assignmentId: AID, submittedAt: ago(3_600_000), deadlineAt: null, lastSeenAt: ago(3_600_000) }
  }
})
