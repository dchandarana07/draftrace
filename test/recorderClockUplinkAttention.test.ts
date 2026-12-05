/** The live recorder (useSessionRecorder) on three kinds of ordinary trouble:
 *  a device clock that steps backwards mid-session, an uplink too slow for
 *  the usual upload chunk, and tab departures during a submit freeze. Plus
 *  text dragged in from the Ask AI panel. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Editor } from '@tiptap/react'

const h = vi.hoisted(() => ({
  effects: [] as Array<() => (() => void)>,
  post: vi.fn(), add: vi.fn(), remove: vi.fn(), update: vi.fn(), getSession: vi.fn(), snapshot: vi.fn(),
  slots: [] as unknown[], cursor: 0, nextPid: 1,
  stash: null as null | { text: string; ts: number; kind: 'paste' | 'drop' },
  aiTexts: [] as string[],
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
vi.mock('../src/lib/api', () => ({ api: { postEvents: h.post, postSnapshot: h.snapshot, getSession: h.getSession } }))
vi.mock('../src/db/dexie', () => ({ db: { pending: {
  where: () => ({ equals: () => ({ sortBy: async () => [] }) }),
  add: h.add, delete: h.remove, bulkDelete: h.remove, update: h.update,
} } }))
vi.mock('../src/editor/extensions/PasteCapture', () => ({
  consumeRecentPaste: (_age = 500, kind: 'paste' | 'drop' = 'paste') => {
    if (!h.stash || h.stash.kind !== kind) return null
    const v = h.stash; h.stash = null; return v
  },
}))
vi.mock('../src/lib/transactionApplied', () => ({ transactionApplied: () => true }))
vi.mock('../src/lib/aiSourceRegistry', () => ({ matchesAiMessage: (t: string) => h.aiTexts.includes(t) }))
import { useSessionRecorder } from '../src/hooks/useSessionRecorder'
import { recorderNow, resetRecorderClock } from '../src/lib/recorderClock'
import { attentionSummary } from '../src/lib/sessionMetrics'
import { IMAGE_NOT_STORED_SRC_PREFIX } from '../server/lib/oversizeImages'
import { MIN_POST_BYTE_BUDGET } from '../src/lib/recorderQuarantine'

type Ev = { ts: number; clientSeq: number; steps: Array<Record<string, unknown>>; source: string; delta: number; pastedTextLen?: number; attention?: string }

let perf = 0
const store = new Map<string, string>()
let cleanup: (() => void) | undefined
const winListeners: Record<string, Array<() => void>> = {}
const docListeners: Record<string, Array<() => void>> = {}
let doc: { visibilityState: string; hasFocus: () => boolean; addEventListener: (t: string, f: () => void) => void; removeEventListener: () => void }

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
  vi.setSystemTime(new Date('2026-11-19T10:00:00Z'))
  vi.clearAllMocks(); h.effects = []; h.slots = []; h.cursor = 0; h.nextPid = 1; h.stash = null; h.aiTexts = []
  perf = 1_000
  vi.stubGlobal('performance', { now: () => perf })
  store.clear()
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v) },
    removeItem: (k: string) => { store.delete(k) },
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
  h.post.mockResolvedValue({ ok: true }); h.getSession.mockResolvedValue({ session: {} }); h.snapshot.mockResolvedValue({ ok: true })
})
afterEach(() => { cleanup?.(); cleanup = undefined; vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); resetRecorderClock() })

/** Advance real time: the wall clock and performance.now() together. */
async function elapse(ms: number) { perf += ms; await vi.advanceTimersByTimeAsync(ms) }
/** The device clock steps by `ms` (negative: backwards); no real time passes. */
function stepClock(ms: number) { vi.setSystemTime(Date.now() + ms) }

function mount(sessionId = 'session') {
  h.cursor = 0
  let listener: (arg: unknown) => void = () => {}
  const editor = { on: (_: string, fn: typeof listener) => { listener = fn }, off: vi.fn(), state: {}, getJSON: () => ({ type: 'doc' }) }
  const controls = useSessionRecorder(editor as unknown as Editor, sessionId, true)
  cleanup?.()
  cleanup = h.effects.at(-1)!()
  const edit = (content: unknown[] = [{ type: 'text', text: 'a' }], meta: Record<string, unknown> = {}) => listener({ transaction: {
    docChanged: true, doc: { nodeSize: 3 }, before: { nodeSize: 2 },
    steps: [{ toJSON: () => ({ stepType: 'replace', from: 1, to: 1, slice: { content } }) }],
    getMeta: (k: string) => meta[k],
  } })
  return { ...controls, edit }
}
const recorded = (): Ev[] => h.add.mock.calls.map((c) => (c[0] as { ev: Ev }).ev)

describe('a device clock that steps backwards mid-session', { timeout: 30_000 }, () => {
  it('keeps every recorded time in typing order, with the real intervals between keystrokes', async () => {
    const r = mount(); await r.ready()
    r.edit(); await elapse(150); r.edit(); await elapse(150)
    stepClock(-30_000) // time sync after wake corrects a fast clock
    r.edit(); await elapse(120); r.edit()
    const ts = recorded().map((e) => e.ts)
    expect([...ts].sort((a, b) => a - b)).toEqual(ts)
    // intervals are the real ones: no 0 ms burst, no 30 s jump backwards
    expect(ts.slice(1).map((t, i) => t - ts[i])).toEqual([150, 150, 120])
  })

  it('a forward jump (the laptop slept) is kept as the gap it was', async () => {
    const r = mount(); await r.ready()
    r.edit(); stepClock(3_600_000); await elapse(10); r.edit()
    const [a, b] = recorded().map((e) => e.ts)
    expect(b - a).toBe(3_600_010)
  })

  it('after a reload, new times never sort before what this browser already recorded for the session', async () => {
    const r = mount('S'); await r.ready()
    r.edit(); await elapse(100); r.edit()
    const lastBefore = recorded().at(-1)!.ts
    cleanup?.(); cleanup = undefined
    resetRecorderClock() // a fresh tab
    stepClock(-60_000) // and the clock stepped back while it was closed
    h.add.mockClear(); h.slots = []
    const again = mount('S'); await again.ready()
    again.edit()
    expect(recorded()[0].ts).toBeGreaterThanOrEqual(lastBefore)
  })

  it('after a reload, new times never sort before a snapshot this browser already posted', async () => {
    // A snapshot posted while this tab ran ahead of a corrected clock: the
    // events typed after a reload must not sort before it, or playback that
    // starts from the snapshot skips them.
    const r = mount('S'); await r.ready()
    r.edit(); stepClock(-30_000); r.edit()
    await elapse(62_000) // idle: periodic snapshots at the tab's ahead-running clock
    const snapTs = h.snapshot.mock.calls.at(-1)?.[1] as number
    expect(snapTs).toBeGreaterThan(recorded().at(-1)!.ts)
    cleanup?.(); cleanup = undefined
    resetRecorderClock() // a fresh tab, 3 s later
    await elapse(3_000)
    h.add.mockClear(); h.slots = []
    const again = mount('S'); await again.ready()
    again.edit()
    expect(recorded()[0].ts).toBeGreaterThanOrEqual(snapTs)
  })

  it('one document\'s clock lead is not carried into another document opened in the same tab', async () => {
    // Document A was written while the device clock ran five hours fast; the
    // clock has since been corrected. Its mark is five hours ahead.
    const lead = 5 * 3_600_000
    store.set('drafttrace-recorder-clock', JSON.stringify({ A: Date.now() + lead }))
    const a = mount('A'); await a.ready()
    a.edit()
    expect(recorded()[0].ts).toBeGreaterThanOrEqual(Date.now() + lead) // A keeps its own order
    await elapse(31_000) // A posts a timed snapshot at its own (ahead) time
    expect(h.snapshot.mock.calls.at(-1)?.[1]).toBeGreaterThan(Date.now() + lead - 1_000)
    // The student picks document B in the sidebar: same tab, same recorder.
    h.add.mockClear()
    const b = mount('B'); await b.ready()
    b.edit(); await elapse(100); b.edit()
    const [b1, b2] = recorded().map((e) => e.ts)
    expect(Math.abs(b1 - Date.now())).toBeLessThan(1_000)
    expect(b2 - b1).toBe(100)
    const marks = JSON.parse(store.get('drafttrace-recorder-clock')!) as Record<string, number>
    expect(Math.abs(marks.B - Date.now())).toBeLessThan(1_000) // B's own mark carries no lead
    // B still gets its timed snapshots (the timer did not keep A's future time).
    h.snapshot.mockClear()
    await elapse(31_000)
    expect(h.snapshot).toHaveBeenCalled()
    const snapTs = h.snapshot.mock.calls.at(-1)?.[1] as number
    expect(Math.abs(snapTs - Date.now())).toBeLessThan(1_000)
    // Back to A: A's lead (its own order) is restored.
    h.add.mockClear()
    const again = mount('A'); await again.ready()
    again.edit()
    expect(recorded()[0].ts).toBeGreaterThanOrEqual(marks.A)
  })

  it('starting again on the same document keeps its lead after a step back', async () => {
    const r = mount('S'); await r.ready()
    r.edit(); stepClock(-30_000); r.edit()
    const lastTs = recorded().at(-1)!.ts
    h.add.mockClear()
    const same = mount('S'); await same.ready()
    same.edit()
    expect(recorded()[0].ts).toBeGreaterThanOrEqual(lastTs)
  })

  it('a paste keeps the exact time PasteCapture stashed (the source paste_ts join), on the same clock', async () => {
    const r = mount(); await r.ready()
    r.edit(); stepClock(-30_000); await elapse(40)
    const ts = recorderNow()
    h.stash = { text: 'pasted words', ts, kind: 'paste' }
    r.edit([{ type: 'text', text: 'pasted words' }], { uiEvent: 'paste', paste: true })
    const ev = recorded().at(-1)!
    expect(ev.source).toBe('paste')
    expect(ev.ts).toBe(ts)
    expect(ev.ts).toBeGreaterThan(recorded()[0].ts)
  })

  it('snapshots and attention events use the same clock', async () => {
    const r = mount(); await r.ready()
    r.edit(); stepClock(-30_000)
    doc.visibilityState = 'hidden'; docListeners.visibilitychange.forEach((f) => f())
    await elapse(31_000)
    const blur = recorded().find((e) => e.source === 'blur')!
    expect(blur.ts).toBeGreaterThanOrEqual(recorded()[0].ts)
    const snapTs = h.snapshot.mock.calls.at(-1)?.[1] as number
    expect(snapTs).toBeGreaterThanOrEqual(blur.ts)
  })
})

describe('unsent changes when the assignment closes', { timeout: 30_000 }, () => {
  it('a tab departure left unsent is not counted as a change (the stopped copy says nothing is missing)', async () => {
    const r = mount(); await r.ready()
    h.post.mockRejectedValue(Object.assign(new Error('403 this assignment is closed.'), { status: 403, code: 'assignment_closed' }))
    doc.visibilityState = 'hidden'; docListeners.visibilitychange.forEach((f) => f())
    await elapse(5_000)
    expect(recorded().map((e) => e.source)).toEqual(['blur'])
    expect(r.pendingCount()).toBe(1)
    expect(r.pendingChangeCount()).toBe(0)
  })
  it('an edit left unsent is counted', async () => {
    const r = mount(); await r.ready()
    h.post.mockRejectedValue(Object.assign(new Error('403 this assignment is closed.'), { status: 403, code: 'assignment_closed' }))
    r.edit()
    doc.visibilityState = 'hidden'; docListeners.visibilitychange.forEach((f) => f())
    await elapse(5_000)
    expect(r.pendingCount()).toBe(2)
    expect(r.pendingChangeCount()).toBe(1)
  })
})

describe('an uplink too slow for the usual upload chunk', { timeout: 60_000 }, () => {
  // About 1 Mbit/s: 15 s carries about 1.9 MB.
  const UPLINK_15S = 1_875_000
  const img = (chars: number) => [{ type: 'image', attrs: { src: 'data:image/png;base64,' + 'A'.repeat(chars) } }]
  const timeout = () => Object.assign(new Error('signal timed out'), { name: 'TimeoutError' })
  const delivered = () => h.post.mock.results.flatMap((r, i) => r.type === 'return' ? [h.post.mock.calls[i][1] as Ev[]] : [])

  it('sends less at a time after a timeout, so pasted figures and the typing behind them get through', async () => {
    const accepted: Ev[] = []
    h.post.mockImplementation(async (_s: string, evs: Ev[]) => {
      if (JSON.stringify({ events: evs }).length > UPLINK_15S) throw timeout()
      accepted.push(...evs); return { ok: true }
    })
    const r = mount(); await r.ready()
    for (let i = 0; i < 6; i++) r.edit(img(500_000))
    r.edit([{ type: 'text', text: 'typed afterwards' }])
    for (let t = 0; t < 20 && r.pendingCount() > 0; t++) await elapse(2_000)
    expect(r.pendingCount()).toBe(0)
    expect(accepted).toHaveLength(7)
    // nothing was replaced: every figure arrived whole
    expect(accepted.every((e) => !JSON.stringify(e).includes(IMAGE_NOT_STORED_SRC_PREFIX))).toBe(true)
    expect(delivered().length).toBeGreaterThan(0)
  })

  it('one figure that cannot finish even alone, while small requests work, is sent with a placeholder and kept here', async () => {
    h.post.mockImplementation(async (_s: string, evs: Ev[]) => {
      if (JSON.stringify({ events: evs }).length > UPLINK_15S) throw timeout()
      return { ok: true }
    })
    const r = mount(); await r.ready()
    r.edit(img(2_500_000)); r.edit([{ type: 'text', text: 'after' }])
    for (let t = 0; t < 30 && r.pendingCount() > 0; t++) await elapse(2_000)
    expect(r.pendingCount()).toBe(0)
    const sent = h.post.mock.calls.flatMap((c) => c[1] as Ev[])
    const standIn = sent.find((e) => JSON.stringify(e).includes(IMAGE_NOT_STORED_SRC_PREFIX))!
    expect(standIn).toBeDefined()
    expect(JSON.stringify(standIn).length).toBeLessThanOrEqual(MIN_POST_BYTE_BUDGET)
    // the original is kept in this browser under the images key, never deleted
    expect(h.update).toHaveBeenCalledWith(1, { sessionId: 'quarantined:images:session' })
    expect(h.remove.mock.calls.flat(2)).not.toContain(1)
  })

  it('never swaps an image while the server cannot be reached at all (a stalled link, not a slow one)', async () => {
    h.post.mockRejectedValue(timeout())
    h.getSession.mockRejectedValue(timeout())
    const r = mount(); await r.ready()
    r.edit(img(2_500_000))
    for (let t = 0; t < 40; t++) await elapse(2_000)
    expect(r.pendingCount()).toBe(1)
    expect(h.update).not.toHaveBeenCalled()
    expect(h.post.mock.calls.flatMap((c) => c[1] as Ev[]).some((e) => JSON.stringify(e).includes(IMAGE_NOT_STORED_SRC_PREFIX))).toBe(false)
  })

  it('a request that never answers (no browser timeout) is given up on and retried', async () => {
    h.post.mockImplementationOnce(() => new Promise(() => {}))
    const r = mount(); await r.ready()
    r.edit()
    await elapse(25_000)
    for (let t = 0; t < 3 && r.pendingCount() > 0; t++) await elapse(2_000)
    expect(r.pendingCount()).toBe(0)
  })

  it('a snapshot refused for its size is not re-sent every interval while the document stays that large', async () => {
    h.snapshot.mockRejectedValue(Object.assign(new Error('413 payload too large'), { status: 413 }))
    const r = mount(); await r.ready()
    r.edit()
    await elapse(31_000)
    expect(h.snapshot).toHaveBeenCalledTimes(1)
    await elapse(5 * 30_000)
    expect(h.snapshot).toHaveBeenCalledTimes(1)
  })
})

describe('departures and returns during a submit freeze', { timeout: 30_000 }, () => {
  const hide = () => { doc.visibilityState = 'hidden'; docListeners.visibilitychange.forEach((f) => f()) }
  const show = () => { doc.visibilityState = 'visible'; docListeners.visibilitychange.forEach((f) => f()) }
  const attention = () => recorded().filter((e) => e.source === 'blur' || e.source === 'focus')

  it('a return during a freeze is recorded when the submit fails, and the next departure still counts', async () => {
    const r = mount(); await r.ready()
    hide()
    r.freezeNow()
    await elapse(20_000); show() // back while the submit is still running
    r.resumeNow() // the submit failed
    await elapse(580_000); hide(); await elapse(60_000); show()
    const events = attention()
    expect(events.map((e) => e.source)).toEqual(['blur', 'focus', 'blur', 'focus'])
    const summary = attentionSummary(events.map((e) => ({ ...e, id: String(e.clientSeq), sessionId: 's' })) as never)
    expect(summary.focusLosses).toBe(2)
    expect(summary.awayMs).toBe(80_000)
    // the held return keeps its own time and sorts the same by time and by sequence
    const byTs = [...events].sort((a, b) => a.ts - b.ts).map((e) => e.clientSeq)
    expect(byTs).toEqual([...byTs].sort((a, b) => a - b))
  })

  it('a departure during a freeze is recorded on resume', async () => {
    const r = mount(); await r.ready()
    r.freezeNow(); hide(); await elapse(5_000)
    r.resumeNow()
    await elapse(10_000); show()
    expect(attention().map((e) => e.source)).toEqual(['blur', 'focus'])
  })

  it('nothing held is recorded while frozen, and a submit that succeeds (no resume) records nothing after it', async () => {
    const r = mount(); await r.ready()
    r.freezeNow(); hide(); await elapse(5_000); show()
    await elapse(10_000)
    expect(attention()).toEqual([])
  })

  it('a window return during a freeze closes the window episode on resume', async () => {
    let focused = true
    doc.hasFocus = () => focused
    const r = mount(); await r.ready()
    focused = false; winListeners.blur.forEach((f) => f())
    await elapse(5_000) // recorded as a window departure
    r.freezeNow()
    focused = true; winListeners.focus.forEach((f) => f())
    r.resumeNow()
    expect(attention().map((e) => [e.source, e.attention])).toEqual([['blur', 'window'], ['focus', 'window']])
  })
})

describe('text dragged in from the Ask AI panel', { timeout: 30_000 }, () => {
  it('is recorded as Ask AI, with its length, like a paste of the same answer', async () => {
    h.aiTexts = ['an answer from the assistant']
    const r = mount(); await r.ready()
    const ts = recorderNow()
    h.stash = { text: 'an answer from the assistant', ts, kind: 'drop' }
    r.edit([{ type: 'text', text: 'an answer from the assistant' }], { uiEvent: 'drop' })
    const ev = recorded().at(-1)!
    expect(ev.source).toBe('ai')
    expect(ev.pastedTextLen).toBe('an answer from the assistant'.length)
    expect(ev.ts).toBe(ts)
  })

  it('a drop of other text stays a drop (with its length); a drop with nothing stashed is unchanged', async () => {
    h.aiTexts = ['an answer from the assistant']
    const r = mount(); await r.ready()
    h.stash = { text: 'something else', ts: recorderNow(), kind: 'drop' }
    r.edit([{ type: 'text', text: 'something else' }], { uiEvent: 'drop' })
    r.edit([{ type: 'text', text: 'moved' }], { uiEvent: 'drop' })
    expect(recorded().map((e) => [e.source, e.pastedTextLen])).toEqual([['drop', 14], ['drop', undefined]])
  })

  it('a paste stash is never taken by a drop, and a drop stash never by a paste', async () => {
    h.aiTexts = ['an answer from the assistant']
    const r = mount(); await r.ready()
    h.stash = { text: 'an answer from the assistant', ts: recorderNow(), kind: 'paste' }
    r.edit([{ type: 'text', text: 'x' }], { uiEvent: 'drop' })
    expect(recorded().at(-1)!.source).toBe('drop')
  })
})
