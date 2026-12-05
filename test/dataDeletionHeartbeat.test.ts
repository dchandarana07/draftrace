/** Review finding: the "still writing" deletion guard for an untimed attempt
 *  was "a keystroke in the last 15 minutes", so a student who had the editor
 *  open and stopped typing to read sources could have the draft deleted from
 *  under them. The open editor posts a snapshot every ~30 s whether or not
 *  anything changed (useSessionRecorder); that snapshot now advances
 *  lastSeenAt, the clock deletionBlock reads. */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ACTIVE_WRITING_MS, activeRefusal, deletionBlock } from '../server/lib/dataDeletion'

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
async function postSnapshot(open: Record<string, unknown> | null) {
  const router = (await import('../server/routes/sessions')).default as unknown as { stack: Layer[] }
  const route = router.stack.find((l) => l.route?.path === '/:id/snapshots' && l.route.methods.post)!.route!
  // gate select (row lock), snapshot insert, then the heartbeat update.
  state.results = open ? [[{ session: open, assignment: null }], [], []] : [[]]
  const res = {
    statusCode: 200, body: undefined as unknown,
    status(n: number) { this.statusCode = n; return this },
    json(b: unknown) { this.body = b; return this },
  }
  await route.stack.at(-1)!.handle({
    params: { id: 's1' }, user: { id: 'u1' },
    body: { ts: Date.now(), content: { type: 'doc', content: [{ type: 'paragraph' }] } },
  }, res, () => {})
  return res
}

beforeEach(() => { state.results = []; state.updates = [] })

describe('the open editor keeps its attempt from being deleted', { timeout: 60_000 }, () => {
  it('a snapshot from an open editor advances lastSeenAt on that session', async () => {
    const { schema } = await import('../server/db/client')
    const before = Date.now()
    const res = await postSnapshot({ id: 's1', userId: 'u1', submittedAt: null, deadlineAt: null })
    expect(res.statusCode).toBe(200)
    const beat = state.updates.find((u) => u.table === schema.sessions)
    expect(beat).toBeDefined()
    expect(Object.keys(beat!.set)).toEqual(['lastSeenAt'])
    const at = (beat!.set.lastSeenAt as Date).getTime()
    expect(at).toBeGreaterThanOrEqual(before)
    // And an untimed draft with that heartbeat cannot be deleted.
    expect(deletionBlock({ submittedAt: null, deadlineAt: null, lastSeenAt: new Date(at) }, at + ACTIVE_WRITING_MS - 1000)).toBe('recently_active')
  })

  it('a snapshot the gate refuses (unknown or sealed attempt) touches nothing', async () => {
    const res = await postSnapshot(null)
    expect(res.statusCode).toBe(404)
    expect(state.updates).toEqual([])
    const sealed = await postSnapshot({ id: 's1', userId: 'u1', submittedAt: new Date(), deadlineAt: null })
    expect(sealed.statusCode).toBe(409)
    expect(state.updates).toEqual([])
  })

  it('the refusal says what the rule is, and does not promise a close-date check that never runs', () => {
    const one = activeRefusal(1, 'session').body.error
    const many = activeRefusal(3, 'assignment').body.error
    for (const text of [one, many]) {
      expect(text).toMatch(/open in the last 15 minutes/)
      expect(text).not.toMatch(/after the quiz or assignment closes/)
      expect(text).toMatch(/Nothing was deleted/)
    }
    expect(many).toMatch(/^3 students may still be writing/)
  })
})
