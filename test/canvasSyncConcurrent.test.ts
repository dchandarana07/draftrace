/**
 * A class opening a brand-new Canvas assignment at the same moment: every
 * student launch misses the synced row and syncs the course on demand, so the
 * syncs race to insert the same Canvas assignment id (unique). A collision
 * must never fail a launch or abort the rest of a sync, and a sync failure of
 * any kind must never fail a launch. Driven through the real /launch router
 * with the in-memory db (each query delayed to model database round trips)
 * and a stubbed Canvas REST API.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import crypto from 'node:crypto'
import { memoryDb, resetStore, store } from './helpers/memoryDb'
import { log } from '../server/lib/log'

vi.hoisted(() => {
  process.env.CANVAS_BASE_URL = 'https://canvas.test'
  process.env.CANVAS_API_TOKEN = 'synthetic-token'
  process.env.LTI_CONSUMER_KEY = 'race-test-key'
  process.env.LTI_SHARED_SECRET = 'race-test-secret'
  process.env.LTI_LAUNCH_URL = 'https://tool.example/api/lti/launch'
})
vi.mock('../server/db/client', async () => ({
  schema: await import('../server/db/schema'),
  db: (await import('./helpers/memoryDb')).memoryDb,
}))

const KEY = 'race-test-key'
const SECRET = 'race-test-secret'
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

let canvasCourses: Record<string, number> = {}
let canvasAssignments: Record<number, unknown> = {}
function stubCanvas() {
  vi.stubGlobal('fetch', async (u: string) => {
    const url = String(u)
    const ctx = /\/courses\/lti_context_id:([^/?]+)$/.exec(url)
    if (ctx) {
      const id = canvasCourses[decodeURIComponent(ctx[1])]
      return id ? new Response(JSON.stringify({ id }), { status: 200 }) : new Response('{}', { status: 404 })
    }
    const list = /\/courses\/(\d+)\/assignments/.exec(url)
    if (list) {
      const rows = canvasAssignments[Number(list[1])] ?? []
      const body = Array.isArray(rows)
        ? rows.map((r) => ({ description: null, due_at: null, unlock_at: null, lock_at: null, published: true, ...(r as object) }))
        : rows
      return new Response(JSON.stringify(body), { status: 200 })
    }
    return new Response('{}', { status: 404 })
  })
}

const rows = () => (store.tables.assignments ?? []) as Array<Record<string, unknown>>
const boundId = (location: string) => new URL(location, 'https://x').searchParams.get('assignment')
const params = { roles: 'Learner', context_id: 'ctx-VICTIM', resource_link_id: 'rl-900', custom_canvas_course_id: '101', custom_canvas_assignment_id: '900' }

/** Postgres's unique violation as drizzle surfaces it: the code is on the cause. */
const uniqueViolation = () =>
  Object.assign(new Error('Failed query'), { cause: Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' }) })

/**
 * memoryDb enforces unique keys on insert only. Make an UPDATE that would give
 * two rows the same canvas_assignment_id fail as Postgres does (23505, nothing
 * written), so concurrent adoption and sync race as they would for real. The
 * update still runs atomically after the knob's delay.
 */
function uniqueCanvasIdOnUpdate() {
  const realUpdate = memoryDb.update
  vi.spyOn(memoryDb, 'update').mockImplementation(((t: Parameters<typeof realUpdate>[0]) => {
    const b = realUpdate(t) as Record<string, unknown>
    const realSet = b.set as (v: Record<string, unknown>) => unknown
    let value: unknown = null
    b.set = (v: Record<string, unknown>) => { value = v.canvasAssignmentId ?? null; return realSet(v) }
    const realThen = b.then as (res: (v: unknown) => void, rej: (e: unknown) => void) => void
    b.then = (res: (v: unknown) => void, rej: (e: unknown) => void) => {
      setTimeout(() => {
        const saved = store.delayMs
        store.delayMs = 0
        const before = rows().map((r) => [r, { ...r }] as const)
        realThen((v) => {
          if (value != null && rows().filter((r) => r.canvasAssignmentId === value).length > 1) {
            for (const [r, prev] of before) {
              for (const k of Object.keys(r)) delete r[k]
              Object.assign(r, prev)
            }
            rej(uniqueViolation())
          } else res(v)
        }, rej)
        store.delayMs = saved
      }, store.delayMs)
    }
    return b
  }) as typeof realUpdate)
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
  canvasCourses = { 'ctx-VICTIM': 101 }
  canvasAssignments = { 101: [{ id: 900, name: 'New essay', description: 'Write 500 words.' }, { id: 901, name: 'Reflection' }] }
  stubCanvas()
  ;(await import('../server/lib/canvasSync')).clearVerifiedCourseCache()
})
afterEach(() => { vi.restoreAllMocks() })

describe('concurrent on-demand Canvas syncs', { timeout: 60_000 }, () => {
  it('five students opening an unsynced assignment at once all land on the same synced row', async () => {
    // One earlier launch from the course (course navigation) confirmed the context.
    await launch({ user_id: 'warm', roles: 'Learner', context_id: 'ctx-VICTIM', custom_canvas_course_id: '101' })
    uniqueCanvasIdOnUpdate()
    store.delayMs = 1
    const results = await Promise.allSettled([1, 2, 3, 4, 5].map((i) => launch({ ...params, user_id: `s${i}` })))
    expect(results.map((r) => r.status)).toEqual(Array(5).fill('fulfilled'))
    const locations = results.map((r) => (r as PromiseFulfilledResult<Awaited<ReturnType<typeof launch>>>).value.location)
    const synced = rows().filter((a) => a.canvasAssignmentId === 900)
    expect(synced).toHaveLength(1)
    expect(synced[0]).toMatchObject({ canvasCourseId: 101, ltiContextId: 'ctx-VICTIM', instructions: 'Write 500 words.' })
    expect(locations).toEqual(Array(5).fill(`/?assignment=${synced[0].id}`))
    // The rest of the listing was synced too, once.
    expect(rows().filter((a) => a.canvasAssignmentId === 901)).toHaveLength(1)
  })

  it('an instructor launch (background sync) racing the students does not fail anyone either', async () => {
    await launch({ user_id: 'warm', roles: 'Learner', context_id: 'ctx-VICTIM', custom_canvas_course_id: '101' })
    uniqueCanvasIdOnUpdate()
    store.delayMs = 1
    const results = await Promise.allSettled([
      launch({ ...params, user_id: 'teacher', roles: 'Instructor', resource_link_id: 'rl-nav' }),
      ...[1, 2, 3, 4].map((i) => launch({ ...params, user_id: `s${i}` })),
    ])
    expect(results.map((r) => r.status)).toEqual(Array(5).fill('fulfilled'))
    await vi.waitFor(() => expect(rows().filter((a) => a.canvasAssignmentId === 901)).toHaveLength(1))
    const synced = rows().filter((a) => a.canvasAssignmentId === 900)
    expect(synced).toHaveLength(1)
    const students = results.slice(1).map((r) => (r as PromiseFulfilledResult<Awaited<ReturnType<typeof launch>>>).value.location)
    expect(students).toEqual(Array(4).fill(`/?assignment=${synced[0].id}`))
    // Let the background sync finish inside this test: wait until the
    // database has been quiet for a while.
    store.delayMs = 0
    let seen = -1
    await vi.waitFor(() => {
      const now = store.log.length
      const quiet = now === seen
      seen = now
      expect(quiet).toBe(true)
    }, { timeout: 10_000, interval: 50 })
  })

  it('a stray link row adopting the assignment while other launches sync: nobody fails, everyone lands on the one row holding it', async () => {
    // A launch while Canvas refused the token left a stray link row.
    vi.stubGlobal('fetch', async () => new Response('{"errors":[{"message":"Invalid access token."}]}', { status: 401 }))
    const stray = boundId((await launch({ ...params, user_id: 'early' })).location)!
    expect(stray).toBeTruthy()
    stubCanvas()
    ;(await import('../server/lib/canvasSync')).clearVerifiedCourseCache()
    uniqueCanvasIdOnUpdate()
    store.delayMs = 1
    const results = await Promise.allSettled([1, 2, 3, 4, 5].map((i) => launch({ ...params, user_id: `s${i}` })))
    expect(results.map((r) => r.status)).toEqual(Array(5).fill('fulfilled'))
    const locations = results.map((r) => (r as PromiseFulfilledResult<Awaited<ReturnType<typeof launch>>>).value.location)
    // Whichever won (the stray adopting the id, or a sync inserting it; nobody
    // has a draft in the stray), there is one row for the assignment and
    // every launch is bound to it.
    const holders = rows().filter((a) => a.canvasAssignmentId === 900)
    expect(holders).toHaveLength(1)
    expect(holders[0]).toMatchObject({ canvasCourseId: 101, ltiContextId: 'ctx-VICTIM', instructions: 'Write 500 words.' })
    expect(locations).toEqual(Array(5).fill(`/?assignment=${holders[0].id}`))
  })
})

describe('a collision on one item does not abort the rest of the sync', { timeout: 60_000 }, () => {
  it('a unique violation adopting an orphan row skips that item and syncs the others', async () => {
    canvasAssignments = { 101: [900, 901, 902].map((id) => ({ id, name: `A${id}` })) }
    store.tables.assignments = [
      // A launch-materialized row of the course, not yet holding its Canvas id.
      { id: 'orphan', title: 'A901', createdBy: 'x', ltiResourceLinkId: 'rl-901', canvasCourseId: 101, canvasAssignmentId: null, ltiContextId: 'ctx-VICTIM' },
    ]
    // Postgres reports the race (another launch took 901 first) as 23505,
    // wrapped by drizzle in an error whose cause carries the code.
    const realUpdate = memoryDb.update
    vi.spyOn(memoryDb, 'update').mockImplementation(((t: Parameters<typeof realUpdate>[0]) => {
      const b = realUpdate(t) as Record<string, unknown>
      const set = b.set as (v: Record<string, unknown>) => unknown
      b.set = (v: Record<string, unknown>) => {
        if (v.canvasAssignmentId === 901) {
          b.then = (_res: unknown, rej: (e: unknown) => void) => rej(uniqueViolation())
        }
        return set(v)
      }
      return b
    }) as typeof realUpdate)
    const warn = vi.spyOn(log, 'warn')
    const { syncCourseAssignments } = await import('../server/lib/canvasSync')
    expect(await syncCourseAssignments(101, 'u', 'ctx-VICTIM')).toEqual({ synced: 2, created: 2 })
    expect(rows().find((a) => a.canvasAssignmentId === 902)).toBeDefined()
    expect(warn).toHaveBeenCalledWith('canvas_sync_item_conflict', expect.objectContaining({ canvasAssignmentId: 901 }))
  })

  it('an error that is not a collision still fails the sync (and is not swallowed silently)', async () => {
    canvasAssignments = { 101: [{ id: 900, name: 'A900' }] }
    vi.spyOn(memoryDb, 'insert').mockImplementation((() => { throw Object.assign(new Error('connection lost'), { code: '08006' }) }) as typeof memoryDb.insert)
    const { syncCourseAssignments } = await import('../server/lib/canvasSync')
    await expect(syncCourseAssignments(101, 'u', 'ctx-VICTIM')).rejects.toThrow('connection lost')
  })
})

describe('a sync failure never fails a launch', { timeout: 60_000 }, () => {
  /** The database fails while the sync stores a Canvas assignment (not a collision). */
  const failSyncedInserts = () => {
    const realInsert = memoryDb.insert
    vi.spyOn(memoryDb, 'insert').mockImplementation(((t: Parameters<typeof realInsert>[0]) => {
      const b = realInsert(t) as Record<string, unknown>
      const realValues = b.values as (v: Record<string, unknown>) => unknown
      b.values = (v: Record<string, unknown>) => {
        if (v.canvasAssignmentId != null && v.ltiResourceLinkId == null) {
          b.then = (_res: unknown, rej: (e: unknown) => void) => rej(Object.assign(new Error('connection terminated'), { code: '57P01' }))
        }
        return realValues(v)
      }
      return b
    }) as typeof realInsert)
  }

  it('Canvas answering 200 with something that is not a list is a sync error, not a crash', async () => {
    canvasAssignments = { 101: { errors: [{ message: 'unexpected' }] } }
    const { syncCourseAssignments } = await import('../server/lib/canvasSync')
    expect(await syncCourseAssignments(101, 'u', 'ctx-VICTIM')).toEqual({ error: expect.any(String) })
    const warn = vi.spyOn(log, 'warn')
    const res = await launch({ ...params, user_id: 'stu' })
    expect(boundId(res.location)).toBeTruthy()
    expect(warn).toHaveBeenCalledWith('lti_canvas_sync_failed', expect.objectContaining({ when: 'on_demand' }))
  })

  it('a student launch whose on-demand sync throws still lands on its link row', async () => {
    failSyncedInserts()
    const warn = vi.spyOn(log, 'warn')
    const res = await launch({ ...params, user_id: 'stu' })
    expect(res.statusCode).toBe(302)
    const id = boundId(res.location)
    expect(id).toBeTruthy()
    expect(rows().find((a) => a.id === id)).toMatchObject({ ltiResourceLinkId: 'rl-900' })
    expect(warn).toHaveBeenCalledWith('lti_canvas_sync_failed', expect.objectContaining({ when: 'on_demand', err: expect.any(Error) }))
  })

  it('a stray row whose adoption sync throws still binds the student to it', async () => {
    vi.stubGlobal('fetch', async () => new Response('{"errors":[{"message":"Invalid access token."}]}', { status: 401 }))
    const stray = boundId((await launch({ ...params, user_id: 'early' })).location)!
    stubCanvas()
    ;(await import('../server/lib/canvasSync')).clearVerifiedCourseCache()
    failSyncedInserts()
    const warn = vi.spyOn(log, 'warn')
    const res = await launch({ ...params, user_id: 'later' })
    expect(res.location).toBe(`/?assignment=${stray}`)
    expect(warn).toHaveBeenCalledWith('lti_canvas_sync_failed', expect.objectContaining({ when: 'adopt' }))
  })

  it("an instructor launch's background sync that throws is caught and logged", async () => {
    failSyncedInserts()
    const warn = vi.spyOn(log, 'warn')
    const res = await launch({ user_id: 'teacher', roles: 'Instructor', context_id: 'ctx-VICTIM', custom_canvas_course_id: '101' })
    expect(res.location).toBe('/instructor')
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('lti_canvas_sync_failed', expect.objectContaining({ when: 'launch' })))
  })
})
