/** Review finding (C1): reopening an old untimed draft from the assignment
 *  list (POST /api/sessions/assignment/:id) resumed it without touching
 *  lastSeenAt, so for up to ~30 s, until the editor's first snapshot
 *  heartbeat, an instructor could delete the attempt the student had just
 *  opened. Resuming now marks the attempt as seen, the clock deletionBlock
 *  reads. */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ACTIVE_WRITING_MS, deletionBlock } from '../server/lib/dataDeletion'

const state = vi.hoisted(() => ({ results: [] as unknown[], updates: [] as Array<{ table: unknown; set: Record<string, unknown> }> }))
vi.mock('../server/db/client', async () => {
  const schema = await import('../server/db/schema')
  const chain = (onCall?: (key: string, args: unknown[]) => void): unknown => new Proxy({}, {
    get: (_t, key) => key === 'then'
      ? (ok: (v: unknown) => unknown) => Promise.resolve(state.results.shift() ?? []).then(ok)
      : (...args: unknown[]) => { onCall?.(String(key), args); return chain(onCall) },
  })
  const db = {
    select: () => chain(),
    insert: () => chain(),
    update: (table: unknown) => chain((key, args) => { if (key === 'set') state.updates.push({ table, set: args[0] as Record<string, unknown> }) }),
    transaction: async (cb: (tx: unknown) => unknown) => cb(db),
    execute: async () => ({ rows: [] }),
  }
  return { schema, pool: {}, db }
})

type Layer = { route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: (...a: unknown[]) => unknown }> } }
async function resume() {
  const router = (await import('../server/routes/sessions')).default as unknown as { stack: Layer[] }
  const route = router.stack.find((l) => l.route?.path === '/assignment/:assignmentId' && l.route.methods.post)!.route!
  const res = {
    statusCode: 200, body: undefined as unknown,
    status(n: number) { this.statusCode = n; return this },
    json(b: unknown) { this.body = b; return this },
  }
  await route.stack.at(-1)!.handle({ params: { assignmentId: 'a1' }, user: { id: 'u1', handle: 'lti_s', role: 'student' } }, res, () => {})
  return res
}

const ASSIGNMENT = { id: 'a1', title: 'Essay', mode: 'essay', entryToken: null, published: 'true', unlockAt: null, lockAt: null, dueAt: null }
const OLD_DRAFT = { id: 's-old', userId: 'u1', assignmentId: 'a1', submittedAt: null, deadlineAt: null, lastSeenAt: new Date(Date.now() - 3 * 86_400_000) }

beforeEach(() => { state.results = []; state.updates = [] })

describe('reopening an old draft keeps it from being deleted', { timeout: 60_000 }, () => {
  it('resuming an existing attempt advances its lastSeenAt', async () => {
    const { schema } = await import('../server/db/client')
    const before = Date.now()
    // assignment (row lock), existing attempt, the lastSeenAt update, attempt count.
    state.results = [[ASSIGNMENT], [OLD_DRAFT], [], [{ n: 1 }]]
    const res = await resume()
    expect(res.statusCode).toBe(200)
    expect(res.body).toMatchObject({ created: false })
    const beat = state.updates.find((u) => u.table === schema.sessions)
    expect(beat).toBeDefined()
    expect(Object.keys(beat!.set)).toEqual(['lastSeenAt'])
    const at = (beat!.set.lastSeenAt as Date).getTime()
    expect(at).toBeGreaterThanOrEqual(before)
    expect(deletionBlock({ submittedAt: null, deadlineAt: null, lastSeenAt: new Date(at) }, at + ACTIVE_WRITING_MS - 1000)).toBe('recently_active')
  })
})
