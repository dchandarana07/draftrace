/** Size caps on event ingest, and the malformed-input 400s on the session
 *  routes, against a stub database (no PostgreSQL needed). */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => {
  // Each test is one generation, and every route call runs inside its test's
  // generation. A call a timed-out test left running still finishes later
  // (vitest does not cancel it); its database writes are then dropped instead
  // of landing in the next test's freshly reset state.
  const { AsyncLocalStorage } = process.getBuiltinModule('node:async_hooks') as typeof import('node:async_hooks')
  return { sid: '00000000-0000-4000-8000-000000000001', stored: 0, counts: 0, inserted: [] as unknown[][], submissions: [] as Array<Record<string, unknown>>, sources: [] as unknown[], dbCalls: 0,
    gen: 0, callGen: new AsyncLocalStorage<number>() }
})
const sid = state.sid
/** Runs a route call as part of generation `gen`: taken when the call
 *  starts, before any await, so a call that was still importing the router
 *  when its test timed out stays in that test's generation. */
const inTest = <T>(gen: number, f: () => Promise<T>) => state.callGen.run(gen, f)

vi.mock('../server/db/client', async () => {
  const schema = await import('../server/db/schema')
  const query = (rows: (table: unknown) => unknown[]) => {
    let table: unknown
    const q: Record<string, unknown> = new Proxy({}, {
      get: (_t, key) => {
        if (key === 'then') return (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) => Promise.resolve(rows(table)).then(ok, bad)
        if (key === 'from') return (t: unknown) => { table = t; return q }
        return () => q
      },
    })
    return q
  }
  const session = { id: state.sid, userId: 'u', assignmentId: null, submittedAt: null, deadlineAt: null }
  const live = () => state.callGen.getStore() === state.gen
  const db = {
    select: (fields?: Record<string, unknown>) => {
      if (live()) state.dbCalls += 1
      return query((table) => {
        if (fields && 'n' in fields) { if (live()) state.counts += 1; return [{ n: state.stored }] }
        return table === schema.sessions ? [fields && 'session' in fields ? { session, assignment: null } : session] : []
      })
    },
    insert: (table: unknown) => ({
      values: (rows: unknown) => {
        if (!live()) return query(() => Array.isArray(rows) ? rows.map(() => ({ id: 0 })) : [{ id: 'stale' }])
        state.dbCalls += 1
        if (table === schema.events) {
          state.inserted.push(rows as unknown[])
          const out = (rows as unknown[]).map((_r, i) => ({ id: state.stored + i + 1 }))
          state.stored += out.length
          return query(() => out)
        }
        if (table === schema.submissions) state.submissions.push(rows as Record<string, unknown>)
        else state.sources.push(rows)
        return query(() => [{ id: 'row', ...(rows as object) }])
      },
    }),
    update: () => { if (live()) state.dbCalls += 1; return query(() => [session]) },
    transaction: async (fn: (tx: unknown) => unknown) => fn(db),
  }
  return { db, schema }
})
vi.mock('../server/lib/heavy', () => ({ runHeavy: vi.fn() }))
vi.mock('../server/lib/metricsQueue', () => ({ enqueueMetrics: vi.fn() }))

import { MAX_EVENT_BYTES, MAX_SESSION_EVENTS, SessionEventCounts } from '../server/lib/ingestQuota'
import { IMAGE_NOT_STORED_SRC_PREFIX } from '../server/lib/oversizeImages'

async function call(method: string, path: string, body: unknown, params: Record<string, string> = { id: sid }) {
  const gen = state.gen
  const router = (await import('../server/routes/sessions')).default as unknown as { stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: (...a: unknown[]) => unknown }> } }> }
  const route = router.stack.find((l) => l.route?.path === path && l.route.methods[method])!.route!
  const res = { statusCode: 200, body: undefined as unknown,
    status(n: number) { this.statusCode = n; return this }, json(b: unknown) { this.body = b; return this }, setHeader() {} }
  await inTest(gen, async () => { await route.stack.at(-1)!.handle({ body, params, user: { id: 'u', handle: 'quiz-x', role: 'student' }, query: {} }, res, () => {}) })
  return res as { statusCode: number; body: Record<string, unknown> }
}
const event = (clientSeq: number, text = 'a') => ({ ts: 1, clientSeq, source: 'input', delta: text.length, steps: [{ stepType: 'replace', from: 1, to: 1, slice: { content: [{ type: 'text', text }] } }] })
const dataUrl = (bytes: number) => 'data:image/heic;base64,' + 'A'.repeat(bytes)
const imageEvent = (clientSeq: number, srcs: string[]) => ({ ts: 1, clientSeq, source: 'image', delta: srcs.length, steps: [{ stepType: 'replace', from: 1, to: 1, slice: { content: srcs.map((src) => ({ type: 'image', attrs: { src, alt: null, title: null } })) } }] })
const doc = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] })

// Every test below re-imports the sessions router (vi.resetModules), and some
// push multi-megabyte bodies through it: well inside 5 s alone, not under a
// full parallel run. Sized to the work, not to hide a hang.
const ROUTE_TEST_TIMEOUT = 30_000

beforeEach(() => { vi.resetModules(); state.gen += 1; state.stored = 0; state.counts = 0; state.inserted = []; state.submissions = []; state.sources = []; state.dbCalls = 0 })

describe('event ingest caps', { timeout: ROUTE_TEST_TIMEOUT }, () => {
  it('stores an event the old 8 MiB body limit admitted byte for byte, never refusing it for size', async () => {
    // A 6-8 MB event (an undecodable photo embedded raw, or a cut/paste of
    // several screenshots) used to answer 409: terminal for the recorder, so
    // the editor locked and every reload resent it and locked again.
    const big = event(2, 'x'.repeat(7_000_000))
    const steps = JSON.stringify(big.steps)
    const r = await call('post', '/:id/events', { events: [event(1), big] })
    expect(r.statusCode).toBe(200)
    expect(r.body).toMatchObject({ ingested: 2 })
    expect(r.body.imagesNotStored).toBeUndefined()
    expect(JSON.stringify((state.inserted[0][1] as { steps: unknown }).steps)).toBe(steps)
    expect(Buffer.byteLength(steps)).toBeLessThanOrEqual(MAX_EVENT_BYTES)
  })
  it('stores an event over the budget with its largest image replaced by a visible placeholder, and the rest of the batch intact', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      const huge = imageEvent(2, [dataUrl(9_000_000), dataUrl(1_000_000)])
      const r = await call('post', '/:id/events', { events: [event(1), huge, event(3, 'after')] })
      expect(r.statusCode).toBe(200)
      expect(r.body).toMatchObject({ ingested: 3, imagesNotStored: [2] })
      const stored = state.inserted[0] as Array<{ clientSeq: number; source: string; steps: unknown }>
      expect(stored.map((e) => e.clientSeq)).toEqual([1, 2, 3])
      expect(stored[1].source).toBe('image') // the event keeps its classification
      const srcs = (stored[1].steps as Array<{ slice: { content: Array<{ attrs: { src: string } }> } }>)[0].slice.content.map((n) => n.attrs.src)
      expect(srcs[0].startsWith(IMAGE_NOT_STORED_SRC_PREFIX)).toBe(true)
      expect(srcs[1]).toBe(dataUrl(1_000_000)) // the smaller image fit and was kept
      expect(Buffer.byteLength(JSON.stringify(stored[1].steps))).toBeLessThanOrEqual(MAX_EVENT_BYTES)
      const line = stderr.mock.calls.map(([c]) => String(c)).find((c) => c.includes('ingest_event_images_not_stored'))!
      const rec = JSON.parse(line)
      expect(rec).toMatchObject({ level: 'warn', sid, clientSeq: 2, eventTs: 1, imagesOmitted: 1 })
      expect(typeof rec.ts).toBe('string') // the server's clock, not the event's
    } finally { stderr.mockRestore() }
  })
  it('reports how many images were replaced in all, and reports them again for a retried batch', async () => {
    // One event can lose several images. And the recorder's beacon copies are
    // never read: the retry of the same events is the first answer the client
    // sees, so a duplicate must carry the report too.
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      // 15 MB of images: two must go to fit the budget. A fresh body each
      // time, as a resend is (the server rewrites the body it parsed).
      const batch = () => ({ events: [imageEvent(5, [dataUrl(5_000_000), dataUrl(5_000_000), dataUrl(5_000_000)]), event(6)] })
      const first = await call('post', '/:id/events', batch())
      expect(first.body).toMatchObject({ imagesNotStored: [5], imagesNotStoredCount: 2 })
      const again = await call('post', '/:id/events', batch())
      expect(again.body).toMatchObject({ imagesNotStored: [5], imagesNotStoredCount: 2 })
    } finally { stderr.mockRestore() }
  })
  it('stores an over-budget event that has no image whole: text is never cut', async () => {
    const r = await call('post', '/:id/events', { events: [event(1, 'y'.repeat(MAX_EVENT_BYTES + 10))] })
    expect(r.statusCode).toBe(200)
    expect(JSON.stringify(state.inserted[0])).toContain('y'.repeat(MAX_EVENT_BYTES + 10))
  })
  it('seals a document holding a raw multi-megabyte image whole, so the student can still submit it', async () => {
    const src = dataUrl(10_000_000)
    const content = { type: 'doc', content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'answer' }] },
      { type: 'image', attrs: { src, alt: null, title: null } },
    ] }
    const r = await call('post', '/:id/submit', { content, plainText: 'answer' })
    expect(r.statusCode).toBe(200)
    const sealed = state.submissions[0] as { content: { content: Array<{ attrs?: { src: string } }> }; plainText: string }
    expect(sealed.plainText).toBe('answer')
    expect(sealed.content.content[1].attrs!.src).toBe(src)
  })
  it('seals a document within the budget exactly as sent', async () => {
    const src = dataUrl(2_000_000)
    const content = { type: 'doc', content: [{ type: 'image', attrs: { src, alt: null, title: null } }] }
    expect((await call('post', '/:id/submit', { content, plainText: '' })).statusCode).toBe(200)
    expect((state.submissions[0] as { content: unknown }).content).toEqual({ type: 'doc', content: [{ type: 'image', attrs: { src, alt: null, title: null } }] })
  })
  it('accepts a large legitimate event (an embedded image well under the cap)', async () => {
    const r = await call('post', '/:id/events', { events: [event(1, 'x'.repeat(2_000_000))] })
    expect(r.statusCode).toBe(200)
    expect(r.body).toMatchObject({ ingested: 1 })
  })
  it('refuses events past the per-session total with a terminal status and stores none of the batch', async () => {
    state.stored = MAX_SESSION_EVENTS - 1
    const r = await call('post', '/:id/events', { events: [event(1), event(2)] })
    expect(r.statusCode).toBe(409)
    expect(r.body).toMatchObject({ code: 'session_event_limit' })
    expect(state.inserted).toEqual([])
    // Exactly at the limit is still accepted.
    const last = await call('post', '/:id/events', { events: [event(3)] })
    expect(last.statusCode).toBe(200)
    expect(state.stored).toBe(MAX_SESSION_EVENTS)
  })
  it('counts a session once, then keeps the count in step without another COUNT', async () => {
    for (let i = 0; i < 5; i++) expect((await callSameModule(i)).statusCode).toBe(200)
    expect(state.counts).toBe(1)
    expect(state.stored).toBe(5)
  })
  it('stores a NUL in a step as a same-length replacement instead of failing or deleting it', async () => {
    const r = await call('post', '/:id/events', { events: [event(1, 'a\0b')] })
    expect(r.statusCode).toBe(200)
    expect(JSON.stringify(state.inserted)).toContain('a�b')
  })
})

// The cache lives in the router module, so these calls must share one import.
let shared: ((body: unknown, gen: number) => ReturnType<typeof call>) | null = null
async function callSameModule(i: number) {
  const gen = state.gen
  if (!shared) {
    const router = (await import('../server/routes/sessions')).default as never
    shared = async (body, g) => {
      const route = (router as { stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: (...a: unknown[]) => unknown }> } }> }).stack.find((l) => l.route?.path === '/:id/events' && l.route.methods.post)!.route!
      const res = { statusCode: 200, body: undefined as unknown, status(n: number) { this.statusCode = n; return this }, json(b: unknown) { this.body = b; return this }, setHeader() {} }
      await inTest(g, async () => { await route.stack.at(-1)!.handle({ body, params: { id: sid }, user: { id: 'u', handle: 'quiz-x', role: 'student' }, query: {} }, res, () => {}) })
      return res as { statusCode: number; body: Record<string, unknown> }
    }
  }
  return shared({ events: [event(100 + i)] }, gen)
}

describe('test isolation', { timeout: ROUTE_TEST_TIMEOUT }, () => {
  it('drops the writes of a call its test abandoned, so they never land in the next test', async () => {
    const abandoned = call('post', '/:id/events', { events: [event(1, 'late')] })
    state.gen += 1 // what the next test's beforeEach does while the call is still running
    await abandoned
    expect(state.inserted).toEqual([])
    expect(state.stored).toBe(0)
    expect(state.dbCalls).toBe(0)
    const r = await call('post', '/:id/events', { events: [event(2, 'now')] })
    expect(r.statusCode).toBe(200)
    expect(state.inserted.map((rows) => rows.map((e) => (e as { clientSeq: number }).clientSeq))).toEqual([[2]])
  })
})

describe('per-session event counter', () => {
  it('remembers recent sessions and forgets the oldest beyond its bound', () => {
    const c = new SessionEventCounts(2)
    c.set('a', 1); c.set('b', 2); c.set('a', 3); c.set('c', 4)
    expect(c.get('a')).toBe(3)
    expect(c.get('b')).toBeUndefined()
    expect(c.get('c')).toBe(4)
    c.delete('a')
    expect(c.get('a')).toBeUndefined()
  })
})

describe('malformed input is a 400, not a database error', { timeout: ROUTE_TEST_TIMEOUT }, () => {
  it.each([
    ['a non-numeric detection score', { detection: { score: 'high' } }],
    ['an infinite detection score', { detection: { score: Infinity } }],
    ['an object detection score', { detection: { score: {} } }],
    ['a non-object detection', { detection: 'x' }],
    ['an array detection payload', { detection: { payload: [] } }],
    ['a string disclosure', { disclosure: 'yes' }],
    ['an array disclosure', { disclosure: [] }],
  ])('rejects %s at submit without sealing', async (_name, extra) => {
    const r = await call('post', '/:id/submit', { content: doc('answer'), plainText: 'answer', ...extra })
    expect(r.statusCode).toBe(400)
    expect(state.submissions).toEqual([])
  })
  it('seals a document containing a NUL, replaced the same way in content, text and disclosure', async () => {
    const r = await call('post', '/:id/submit', { content: doc('a\0b'), plainText: 'a\0b', detection: { score: 0.5, payload: { note: '\0' } }, disclosure: { aiDetails: 'x\0' } })
    expect(r.statusCode).toBe(200)
    expect(state.submissions).toEqual([{
      sessionId: sid, content: doc('a�b'), plainText: 'a�b',
      detectionScore: 0.5, detectionPayload: { note: '�' }, disclosure: { aiDetails: 'x�' },
    }])
  })
  it('stores a snapshot containing a NUL instead of rejecting it', async () => {
    const r = await call('post', '/:id/snapshots', { ts: 1, content: doc('a\0b') })
    expect(r.statusCode).toBe(200)
    expect(state.sources).toMatchObject([{ sessionId: sid, ts: 1, content: doc('a�b') }])
  })
  it.each([1.5, -1, 1e100, '5'])('rejects pasteTs %s on a source attribution', async (pasteTs) => {
    const r = await call('post', '/:id/sources', { sourceType: 'book', title: 'T', usage: 'quoted', pasteTs })
    expect(r.statusCode).toBe(400)
    expect(state.sources).toEqual([])
  })
  it('accepts an integer or absent pasteTs', async () => {
    expect((await call('post', '/:id/sources', { sourceType: 'book', title: 'T', usage: 'quoted', pasteTs: 1700000000000 })).statusCode).toBe(200)
    expect((await call('post', '/:id/sources', { sourceType: 'book', title: 'T', usage: 'quoted' })).statusCode).toBe(200)
  })
  it('marks a per-event structural refusal invalid_event (the recorder sets that event aside) and nothing else', async () => {
    // Without the code the recorder cannot tell "this event is malformed"
    // from a proxy's 400 and retried the batch at the head of its queue forever.
    for (const bad of [{ ...event(1), ts: -1 }, { ...event(1), steps: 'x' }, { ...event(1), clientSeq: 1.5 }]) {
      const r = await call('post', '/:id/events', { events: [event(2), bad] })
      expect(r.statusCode).toBe(400)
      expect(r.body.code).toBe('invalid_event')
    }
    expect(state.inserted).toEqual([])
    // Not about one event: no code, so the client never sets anything aside for it.
    const empty = await call('post', '/:id/events', { events: [] })
    expect(empty.statusCode).toBe(400)
    expect(empty.body.code).toBeUndefined()
  })
  it('rejects a non-UUID assignmentId when creating a session', async () => {
    const r = await call('post', '/', { assignmentId: 'abc' }, {})
    expect(r.statusCode).toBe(400)
    expect(state.dbCalls).toBe(0)
  })
})
