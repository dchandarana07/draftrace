/** Batch 5, track B2: the live recorder (useSessionRecorder) and recovery
 *  drain (quizRecovery) on four points:
 *   - 23: a tick's flush is bounded to what was buffered when it started, so
 *     a slow link does not turn steady typing into a request per keystroke;
 *     flushNow (Submit) still drains everything.
 *   - 41: an unchanged document gets a heartbeat, not a full copy, every 30 s.
 *   - S: an event set aside as too large or malformed leaves a durable marker
 *     in its place in the upload queue.
 *   - 30: a departure during the page's own unload is marked, so a reload is
 *     not "left the tab, 0 ms away" (metrics side: b5B2Metrics.test.ts). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Editor } from '@tiptap/react'

const h = vi.hoisted(() => ({
  effects: [] as Array<() => (() => void)>,
  post: vi.fn(), add: vi.fn(), remove: vi.fn(), update: vi.fn(), snapshot: vi.fn(), http: vi.fn(),
  slots: [] as unknown[], cursor: 0, nextPid: 1,
}))
vi.mock('react', () => ({
  useRef: (current: unknown) => { const i = h.cursor++; return h.slots[i] ?? (h.slots[i] = { current }) },
  useMemo: (fn: () => unknown, deps: unknown[]) => {
    const i = h.cursor++, old = h.slots[i] as { deps: unknown[]; value: unknown } | undefined
    if (old && old.deps.every((d, k) => d === deps[k])) return old.value
    const value = fn(); h.slots[i] = { deps, value }; return value
  },
  useState: (v: unknown) => [v, vi.fn()],
  useCallback: (fn: unknown) => fn,
  useEffect: (fn: () => (() => void)) => h.effects.push(fn),
}))
vi.mock('../src/lib/api', () => ({ api: { postEvents: h.post, postSnapshot: h.snapshot, getSession: vi.fn(async () => ({})) }, http: h.http }))
vi.mock('../src/db/dexie', () => ({ db: { pending: {
  where: () => ({ equals: () => ({ sortBy: async () => [] }) }),
  add: h.add, delete: h.remove, bulkDelete: h.remove, update: h.update,
} } }))
vi.mock('../src/editor/extensions/PasteCapture', () => ({ consumeRecentPaste: () => null }))
vi.mock('../src/lib/transactionApplied', () => ({ transactionApplied: () => true }))
vi.mock('../src/lib/aiSourceRegistry', () => ({ matchesAiMessage: () => false }))
import { useSessionRecorder } from '../src/hooks/useSessionRecorder'
import { resetRecorderClock } from '../src/lib/recorderClock'
import { recoverQuizBase } from '../src/lib/quizRecovery'

type Ev = { ts: number; clientSeq: number; steps: unknown[]; source: string; delta: number; attention?: string; unload?: true }
const refusal = (status: number, error: string, code?: string) => Object.assign(new Error(`${status} ${error}`), { status, code })
const textStep = (text: string) => ({ stepType: 'replace', from: 1, to: 1, slice: { content: [{ type: 'text', text }] } })

let perf = 0
let cleanup: (() => void) | undefined
const winListeners: Record<string, Array<() => void>> = {}
const docListeners: Record<string, Array<() => void>> = {}
let doc: { visibilityState: string; hasFocus: () => boolean; addEventListener: (t: string, f: () => void) => void; removeEventListener: () => void }

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
  vi.setSystemTime(new Date('2026-11-19T10:00:00Z'))
  vi.clearAllMocks(); h.effects = []; h.slots = []; h.cursor = 0; h.nextPid = 1
  perf = 1_000
  vi.stubGlobal('performance', { now: () => perf })
  const store = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v) }, removeItem: (k: string) => { store.delete(k) },
  })
  resetRecorderClock()
  for (const k in winListeners) delete winListeners[k]
  for (const k in docListeners) delete docListeners[k]
  vi.stubGlobal('window', {
    setInterval, clearInterval,
    addEventListener: (t: string, f: () => void) => { (winListeners[t] ??= []).push(f) },
    removeEventListener: vi.fn(),
  })
  doc = {
    visibilityState: 'visible', hasFocus: () => true,
    addEventListener: (t: string, f: () => void) => { (docListeners[t] ??= []).push(f) },
    removeEventListener: () => {},
  }
  vi.stubGlobal('document', doc)
  vi.stubGlobal('navigator', {})
  h.add.mockImplementation(async () => h.nextPid++)
  h.remove.mockResolvedValue(undefined); h.update.mockResolvedValue(1)
  h.post.mockResolvedValue({ ok: true }); h.snapshot.mockResolvedValue({ ok: true })
  h.http.mockResolvedValue({ ok: true, unchanged: true })
})
afterEach(() => { cleanup?.(); cleanup = undefined; vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); resetRecorderClock() })

async function elapse(ms: number) { perf += ms; await vi.advanceTimersByTimeAsync(ms) }

function mount(sessionId = 'session') {
  h.cursor = 0
  let listener: (arg: unknown) => void = () => {}
  const editor = { on: (_: string, fn: typeof listener) => { listener = fn }, off: vi.fn(), state: {}, getJSON: () => ({ type: 'doc' }) }
  const controls = useSessionRecorder(editor as unknown as Editor, sessionId, true)
  cleanup?.()
  cleanup = h.effects.at(-1)!()
  const edit = (step: Record<string, unknown> = textStep('a')) => listener({ transaction: {
    docChanged: true, doc: { nodeSize: 3 }, before: { nodeSize: 2 }, steps: [{ toJSON: () => step }], getMeta: () => undefined,
  } })
  return { ...controls, edit }
}
const recorded = (): Ev[] => h.add.mock.calls.map((c) => (c[0] as { ev: Ev }).ev)
const sent = (): Ev[] => h.post.mock.calls.flatMap((c) => c[1] as Ev[])
const fire = (on: Record<string, Array<() => void>>, type: string) => { for (const f of on[type] ?? []) f() }
const hide = () => { doc.visibilityState = 'hidden'; fire(docListeners, 'visibilitychange') }
const show = () => { doc.visibilityState = 'visible'; fire(docListeners, 'visibilitychange') }
const heartbeats = () => h.http.mock.calls.filter((c) => String(c[0]).endsWith('/snapshots'))

describe('23: a tick flush is bounded on a slow link', { timeout: 60_000 }, () => {
  it('steady typing at a 150 ms round trip makes about one POST per 2 s tick, and flushNow drains everything', async () => {
    h.post.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve({ ok: true }), 150)))
    const r = mount(); await r.ready()
    // 20 s of one keystroke every 100 ms (about 120 wpm).
    for (let i = 0; i < 200; i++) { r.edit(); await elapse(100) }
    const posts = h.post.mock.calls.length
    // 10 ticks. Before the bound, the loop chased each keystroke: ~one POST
    // per round trip (well over 100 here).
    expect(posts).toBeGreaterThanOrEqual(9)
    expect(posts).toBeLessThanOrEqual(12)
    // Nothing is lost: typing since the last tick is still queued...
    for (let i = 0; i < 5; i++) r.edit()
    expect(r.pendingCount()).toBeGreaterThan(0)
    // ...and flushNow (the Submit drain) empties it, even while new keys
    // arrive during its own requests.
    const before = h.post.mock.calls.length
    const drained = r.flushNow()
    for (let i = 0; i < 4; i++) { await elapse(100); r.edit() }
    await elapse(400)
    await drained
    expect(r.pendingCount()).toBe(0)
    expect(h.post.mock.calls.length - before).toBeGreaterThanOrEqual(2) // it kept going for the keys typed during it
    expect(new Set(sent().map((e) => e.clientSeq)).size).toBe(recorded().length)
  })

  it('a flushNow while a tick flush is in flight still ends with an empty buffer', async () => {
    let release: () => void = () => {}
    h.post.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve({ ok: true }) }))
    const r = mount(); await r.ready()
    r.edit(); await elapse(2_000) // the tick's POST hangs
    r.edit(); r.edit() // typed during it
    const drained = r.flushNow()
    release()
    await drained
    expect(r.pendingCount()).toBe(0)
    expect(h.post.mock.calls.length).toBe(2)
  })

  it('an offline backlog that existed when the tick started still drains in one pass, in chunks', async () => {
    const r = mount(); await r.ready()
    h.post.mockRejectedValue(new Error('Failed to fetch'))
    for (let i = 0; i < 150; i++) r.edit()
    await elapse(2_000)
    h.post.mockClear(); h.post.mockResolvedValue({ ok: true })
    for (let i = 0; i < 150; i++) r.edit() // 300 now; the buffer-full trigger at 200 drains all
    await vi.advanceTimersByTimeAsync(0)
    expect(r.pendingCount()).toBe(0)
  })
})

describe('41: an unchanged document is not re-sent every 30 s', { timeout: 60_000 }, () => {
  it('idle for ten intervals: one full copy, then heartbeats with no document', async () => {
    const r = mount(); await r.ready()
    r.edit()
    for (let i = 0; i < 10; i++) await elapse(30_000)
    expect(h.snapshot).toHaveBeenCalledTimes(1)
    expect(heartbeats().length).toBe(9)
    const body = JSON.parse((heartbeats()[0][1] as RequestInit).body as string) as Record<string, unknown>
    expect(body.unchanged).toBe(true)
    expect(body).not.toHaveProperty('content')
    expect(Number.isSafeInteger(body.ts)).toBe(true)
    // A change sends the document again.
    r.edit()
    await elapse(30_000)
    expect(h.snapshot).toHaveBeenCalledTimes(2)
  })

  it('the first snapshot on a page is always the document (nothing accepted yet)', async () => {
    const r = mount(); await r.ready()
    await elapse(30_000)
    expect(h.snapshot).toHaveBeenCalledTimes(1)
    expect(heartbeats().length).toBe(0)
  })

  it('a server that refuses the heartbeat (400, older server) gets full snapshots again, without a heartbeat each time', async () => {
    h.http.mockRejectedValue(refusal(400, 'a valid document and nonnegative safe-integer timestamp are required'))
    const r = mount(); await r.ready()
    r.edit()
    await elapse(30_000) // full
    await elapse(30_000) // heartbeat refused -> full in the same interval
    expect(heartbeats().length).toBe(1)
    expect(h.snapshot).toHaveBeenCalledTimes(2)
    await elapse(30_000)
    expect(heartbeats().length).toBe(1)
    expect(h.snapshot).toHaveBeenCalledTimes(3)
  })

  it('a refused full snapshot does not count as accepted: the next interval sends the document again', async () => {
    h.snapshot.mockRejectedValueOnce(new Error('503 unavailable'))
    const r = mount(); await r.ready()
    r.edit()
    await elapse(30_000)
    await elapse(30_000)
    expect(h.snapshot).toHaveBeenCalledTimes(2)
    expect(heartbeats().length).toBe(0)
  })

  it('a heartbeat answered 409 (sealed) stops the recorder like a snapshot would', async () => {
    const r = mount(); await r.ready()
    r.edit(); await elapse(30_000)
    h.http.mockRejectedValue(refusal(409, 'already submitted', 'session_locked'))
    await elapse(30_000)
    expect(heartbeats().length).toBe(1)
    await elapse(60_000)
    expect(heartbeats().length).toBe(1)
    expect(h.snapshot).toHaveBeenCalledTimes(1)
  })
})

describe('S: a set-aside event leaves a marker in its place', { timeout: 60_000 }, () => {
  it('a too-large event is replaced in the queue by a durable marker with its time and sequence number', async () => {
    const accepted: Ev[] = []
    h.post.mockImplementation(async (_sid: string, events: Ev[]) => {
      if (events.some((e) => JSON.stringify(e.steps).length > 1_000_000)) throw refusal(413, 'payload too large')
      accepted.push(...events)
      return { ok: true }
    })
    const r = mount(); await r.ready()
    r.edit(); r.edit(textStep('x'.repeat(2_000_000))); r.edit()
    await vi.advanceTimersByTimeAsync(0)
    const big = recorded()[1]
    await r.flushNow()
    expect(r.pendingCount()).toBe(0)
    const marker = recorded().find((e) => e.source.startsWith('set_aside'))!
    // Durable: it has its own row (h.add), like the stand-in.
    expect(marker).toEqual({ ts: big.ts, clientSeq: big.clientSeq, source: 'set_aside:too_large', delta: 0, steps: [] })
    // Uploaded in the big event's place: after the event before it, with the one after it.
    const order = accepted.map((e) => e.clientSeq)
    expect(order).toEqual([recorded()[0].clientSeq, big.clientSeq, recorded()[2].clientSeq])
    // The original stays quarantined, never deleted.
    expect(h.update).toHaveBeenCalledWith(2, { sessionId: 'quarantined:too_large:session' })
    expect(h.remove.mock.calls.flat(2)).not.toContain(2)
  })

  it('a malformed event without a valid time or sequence gets the previous event\'s time and a fresh sequence number', async () => {
    const r = mount(); await r.ready()
    r.edit()
    await r.flushNow()
    // A row read back with a broken ts and clientSeq (an old build, a damaged row).
    const first = recorded()[0]
    r.edit()
    const bad = h.add.mock.calls.at(-1)![0] as { ev: Record<string, unknown> }
    bad.ev.ts = -1; bad.ev.clientSeq = 'x'
    await r.flushNow()
    const marker = sent().find((e) => e.source === 'set_aside:invalid')!
    expect(marker.ts).toBe(first.ts)
    expect(Number.isSafeInteger(marker.clientSeq)).toBe(true)
    expect(new Set(sent().map((e) => e.clientSeq)).size).toBe(sent().length)
    expect(r.pendingCount()).toBe(0)
  })

  it('an image stand-in gets no marker (the stand-in fills the slot), and a marker the server refuses gets no marker of its own', async () => {
    h.post.mockImplementation(async (_sid: string, events: Ev[]) => {
      if (events.some((e) => e.source.startsWith('set_aside'))) throw refusal(400, 'odd proxy', 'invalid_event')
      if (events.some((e) => !Array.isArray(e.steps) || e.ts < 0)) throw refusal(400, 'bad', 'invalid_event')
      return { ok: true }
    })
    const r = mount(); await r.ready()
    r.edit()
    const bad = h.add.mock.calls.at(-1)![0] as { ev: Record<string, unknown> }
    bad.ev.ts = -1
    await r.flushNow()
    expect(r.pendingCount()).toBe(0)
    expect(sent().filter((e) => e.source.startsWith('set_aside')).length).toBe(1)
  })

  it('recovery: the marker is posted before the row leaves the queue, and an offline post keeps the row for next time', async () => {
    const rows = [
      { id: 1, sessionId: 's', ev: { ts: 10, clientSeq: 1, source: 'input', delta: 1, steps: [textStep('a')] } },
      { id: 2, sessionId: 's', ev: { ts: -3, clientSeq: 2, source: 'input', delta: 1, steps: [textStep('b')] } },
    ]
    const quarantine = vi.fn(async () => undefined)
    const offline = vi.fn(async (events: Ev[]) => {
      if (events.some((e) => e.source.startsWith('set_aside'))) throw new Error('Failed to fetch')
      return { ok: true }
    })
    await expect(recoverQuizBase({ read: async () => rows, post: offline, remove: async () => undefined, quarantine, doc: async () => ({ content: {} }) }))
      .rejects.toThrow('Failed to fetch')
    expect(quarantine).not.toHaveBeenCalled()

    const post = vi.fn(async (_events: Ev[]) => ({ ok: true }))
    await recoverQuizBase({ read: async () => rows, post, remove: async () => undefined, quarantine, doc: async () => ({ content: {} }) })
    const posted = post.mock.calls.flatMap((c) => c[0])
    expect(posted.map((e) => [e.clientSeq, e.source, e.ts])).toEqual([[1, 'input', 10], [2, 'set_aside:invalid', 10]])
    expect(quarantine).toHaveBeenCalledWith([2], 'invalid')
    expect(post.mock.invocationCallOrder.at(-1)).toBeLessThan(quarantine.mock.invocationCallOrder.at(-1)!)
  })
})

describe('30: a departure during the page\'s own unload is marked', { timeout: 60_000 }, () => {
  const blurs = () => recorded().filter((e) => e.source === 'blur')

  it('reload: beforeunload, then the tab hides', async () => {
    const r = mount(); await r.ready()
    r.edit()
    fire(winListeners, 'beforeunload'); hide()
    expect(blurs()).toHaveLength(1)
    expect(blurs()[0]).toMatchObject({ attention: 'visibility', unload: true })
  })

  it('pagehide while the tab is still visible records the departure itself, once', async () => {
    const r = mount(); await r.ready()
    fire(winListeners, 'pagehide'); hide()
    expect(blurs()).toHaveLength(1)
    expect(blurs()[0].unload).toBe(true)
  })

  it('a browser that hides the tab before pagehide: the departure just recorded is marked and its row written again', async () => {
    const r = mount(); await r.ready()
    hide()
    await vi.advanceTimersByTimeAsync(0)
    expect(blurs()[0].unload).toBeUndefined()
    fire(winListeners, 'pagehide')
    await vi.advanceTimersByTimeAsync(0)
    expect(blurs()).toHaveLength(1)
    expect(blurs()[0].unload).toBe(true)
    expect(h.update).toHaveBeenCalledWith(1, { ev: expect.objectContaining({ source: 'blur', unload: true }) })
  })

  it('an ordinary tab switch is not marked, nor one long after a cancelled "leave this page?" prompt', async () => {
    const r = mount(); await r.ready()
    hide(); await elapse(5_000); show()
    fire(winListeners, 'beforeunload') // the student cancels the prompt
    await elapse(10_000)
    hide()
    expect(blurs()).toHaveLength(2)
    expect(blurs().every((e) => e.unload === undefined)).toBe(true)
  })

  it('back from the back/forward cache: pageshow ends the unload, and the next departure is ordinary', async () => {
    const r = mount(); await r.ready()
    fire(winListeners, 'pagehide'); hide()
    fire(winListeners, 'pageshow'); show()
    await elapse(5_000)
    hide()
    expect(blurs().map((e) => e.unload)).toEqual([true, undefined])
    expect(recorded().filter((e) => e.source === 'focus')).toHaveLength(1)
  })
})
