/** Poison events: an event the server can never accept (too large for any
 *  request body, or refused as malformed) must not sit at the head of the
 *  student's queue forever with every later keystroke stuck behind it. It is
 *  set aside in this browser (never deleted), the rest of the recording flows,
 *  and only a refusal that is provably about the event sets anything aside. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Editor } from '@tiptap/react'

const h = vi.hoisted(() => ({
  effects: [] as Array<() => (() => void)>,
  post: vi.fn(), read: vi.fn(), add: vi.fn(), remove: vi.fn(), update: vi.fn(),
  slots: [] as unknown[], cursor: 0, nextPid: 1,
}))
vi.mock('react', () => ({
  useRef: (current: unknown) => {
    const i = h.cursor++
    return h.slots[i] ?? (h.slots[i] = { current })
  },
  useMemo: (fn: () => unknown, deps: unknown[]) => {
    const i = h.cursor++, old = h.slots[i] as { deps: unknown[]; value: unknown } | undefined
    if (old && old.deps.every((d, index) => d === deps[index])) return old.value
    const value = fn(); h.slots[i] = { deps, value }; return value
  },
  useState: (value: unknown) => [value, vi.fn()],
  useCallback: (fn: unknown) => fn,
  useEffect: (fn: () => (() => void)) => h.effects.push(fn),
}))
vi.mock('../src/lib/api', () => ({ api: { postEvents: h.post, postSnapshot: vi.fn() } }))
vi.mock('../src/db/dexie', () => ({ db: { pending: {
  where: () => ({ equals: () => ({ sortBy: h.read }) }),
  add: h.add, delete: h.remove, bulkDelete: h.remove, update: h.update,
} } }))
vi.mock('../src/editor/extensions/PasteCapture', () => ({ consumeRecentPaste: () => null }))
vi.mock('../src/lib/transactionApplied', () => ({ transactionApplied: () => true }))
vi.mock('../src/lib/aiSourceRegistry', () => ({ matchesAiMessage: () => false }))
import { useSessionRecorder } from '../src/hooks/useSessionRecorder'
import { recoverQuizBase } from '../src/lib/quizRecovery'
import { IMAGE_NOT_STORED_SRC_PREFIX } from '../server/lib/oversizeImages'
import { STAND_IN_TARGET_BYTES } from '../src/lib/recorderQuarantine'
import { resetRecorderClock } from '../src/lib/recorderClock'

type Ev = { ts: number; clientSeq: number; steps: Array<Record<string, unknown>>; source: string; delta: number }
const refusal = (status: number, error: string, code?: string) =>
  Object.assign(new Error(`${status} ${error}`), { status, code })

let cleanup: (() => void) | undefined
beforeEach(() => {
  vi.useFakeTimers(); vi.clearAllMocks(); h.effects = []; h.slots = []; h.cursor = 0; h.nextPid = 1
  // A fresh tab's recorder clock: the fake Date restarts every test.
  resetRecorderClock()
  vi.stubGlobal('window', { setInterval, clearInterval, addEventListener: vi.fn(), removeEventListener: vi.fn() })
  vi.stubGlobal('document', { addEventListener: vi.fn(), removeEventListener: vi.fn(), visibilityState: 'visible' })
  h.add.mockImplementation(async () => h.nextPid++)
  h.remove.mockResolvedValue(undefined); h.update.mockResolvedValue(1)
  h.post.mockResolvedValue({ ok: true })
})
afterEach(() => { cleanup?.(); cleanup = undefined; vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals() })

function mount(sessionId = 'session') {
  h.cursor = 0
  let listener: (arg: unknown) => void = () => {}
  const editor = { on: (_: string, fn: typeof listener) => { listener = fn }, off: vi.fn(), state: {}, getJSON: () => ({}) }
  const controls = useSessionRecorder(editor as unknown as Editor, sessionId, true)
  cleanup?.()
  cleanup = h.effects.at(-1)!()
  /** One recorded transaction whose single step serializes to `step`. */
  const edit = (step: Record<string, unknown> = textStep('a')) => listener({ transaction: {
    docChanged: true, doc: { nodeSize: 3 }, before: { nodeSize: 2 }, steps: [{ toJSON: () => step }], getMeta: () => undefined,
  } })
  return { ...controls, edit }
}
function textStep(text: string) { return { stepType: 'replace', from: 1, to: 1, slice: { content: [{ type: 'text', text }] } } }
const imageStep = (srcs: string[]) => ({ stepType: 'replace', from: 1, to: 1, slice: { content: srcs.map((src) => ({ type: 'image', attrs: { src, alt: null, title: null } })) } })
const dataUrl = (chars: number) => 'data:image/heic;base64,' + 'A'.repeat(chars)
const sent = (): Ev[] => h.post.mock.calls.flatMap((call) => call[1] as Ev[])
const isBig = (e: Ev) => JSON.stringify(e.steps).length > 1_000_000
/** A set-aside marker (recorderQuarantine setAsideMarker) posted in place of a set-aside event. */
const isMarker = (e: Ev) => e.source.startsWith('set_aside')

describe('recorder: an event the server can never accept', { timeout: 60_000 }, () => {
  it('sets aside one event a proxy refuses for size and lets every later event through', async () => {
    // A 2 MB pasted block behind a proxy with a 1 MB body limit: before, the
    // 413 was retried at the head of the queue every tick, forever, and
    // nothing typed afterwards ever reached the server.
    h.post.mockImplementation(async (_sid: string, events: Ev[]) => {
      if (events.some(isBig)) throw refusal(413, 'payload too large')
      return { ok: true, ingested: events.length, ids: [] }
    })
    const r = mount(); await r.ready()
    r.edit(); r.edit(textStep('x'.repeat(2_000_000))); r.edit()
    await vi.advanceTimersByTimeAsync(0)
    await r.flushNow()
    expect(r.pendingCount()).toBe(0)
    const delivered = sent().filter((e) => !isBig(e) && !isMarker(e))
    expect(new Set(delivered.map((e) => e.clientSeq)).size).toBe(2)
    expect(sent().filter(isMarker).map((e) => e.source)).toEqual(['set_aside:too_large'])
    // Kept in this browser under a key the recovery readers never pick up,
    // never deleted.
    expect(h.update).toHaveBeenCalledWith(2, { sessionId: 'quarantined:too_large:session' })
    expect(h.remove.mock.calls.flat(2)).not.toContain(2)
  })

  it('sets aside an event the server refuses as malformed, finding it by splitting the batch', async () => {
    let bad = -1
    h.post.mockImplementation(async (_sid: string, events: Ev[]) => {
      if (events.some((e) => e.clientSeq === bad && !isMarker(e))) throw refusal(400, 'each event needs a steps array', 'invalid_event')
      return { ok: true }
    })
    const r = mount(); await r.ready()
    for (let i = 0; i < 9; i++) r.edit()
    await vi.advanceTimersByTimeAsync(0)
    bad = (h.add.mock.calls[4][0] as { ev: Ev }).ev.clientSeq
    await r.flushNow()
    expect(r.pendingCount()).toBe(0)
    const delivered = new Set(h.post.mock.calls.filter((c) => !(c[1] as Ev[]).some((e) => e.clientSeq === bad)).flatMap((c) => (c[1] as Ev[]).map((e) => e.clientSeq)))
    expect(delivered.size).toBe(8)
    expect(h.update).toHaveBeenCalledTimes(1)
    expect(h.update).toHaveBeenCalledWith(5, { sessionId: 'quarantined:invalid:session' })
  })

  it('never sets anything aside on a refusal that is not about the event (a 400 with no code, a 413 on a tiny event)', async () => {
    const r = mount(); await r.ready()
    h.post.mockRejectedValue(refusal(400, 'Request Header Or Cookie Too Large'))
    r.edit(); r.edit()
    await vi.advanceTimersByTimeAsync(0)
    await r.flushNow()
    expect(r.pendingCount()).toBe(2)
    h.post.mockRejectedValue(refusal(413, 'payload too large'))
    await r.flushNow(); await r.flushNow()
    expect(r.pendingCount()).toBe(2)
    expect(h.update).not.toHaveBeenCalled()
    h.post.mockResolvedValue({ ok: true })
    await r.flushNow()
    expect(r.pendingCount()).toBe(0)
  })

  it('sends an event too large for any request with its images swapped for the placeholder, keeping the original here', async () => {
    // An undo that restores five 4 MB images is one 20 MB event: the server's
    // body parser refuses it before the image-placeholder logic can run.
    const { subscribeImageNotices } = await import('../src/editor/imageNotices')
    const seen: unknown[] = []
    const off = subscribeImageNotices((n) => seen.push(n))
    try {
      const r = mount(); await r.ready()
      r.edit(imageStep([dataUrl(4_000_000), dataUrl(4_000_000), dataUrl(4_000_000), dataUrl(4_000_000), dataUrl(4_000_000)]))
      await vi.advanceTimersByTimeAsync(0)
      const original = (h.add.mock.calls[0][0] as { ev: Ev }).ev
      await r.flushNow()
      expect(r.pendingCount()).toBe(0)
      const [stand] = sent()
      expect(sent()).toHaveLength(1)
      expect(stand.clientSeq).toBe(original.clientSeq)
      const srcs = ((stand.steps[0].slice as { content: Array<{ attrs: { src: string } }> }).content).map((n) => n.attrs.src)
      expect(srcs).toHaveLength(5) // every node still there: later positions still apply
      const placeholders = srcs.filter((s) => s.startsWith(IMAGE_NOT_STORED_SRC_PREFIX)).length
      expect(placeholders).toBeGreaterThanOrEqual(3)
      expect(JSON.stringify({ events: [stand] }).length).toBeLessThan(16 * 1024 * 1024)
      // No bigger than an ordinary upload: an 8 MiB stand-in timed out on a
      // slow link (15 s) and wedged the queue behind it again.
      expect(JSON.stringify({ events: [stand] }).length).toBeLessThanOrEqual(STAND_IN_TARGET_BYTES + 1024)
      // The original row is kept (re-keyed), the stand-in has its own row.
      expect(h.update).toHaveBeenCalledWith(1, { sessionId: 'quarantined:images:session' })
      expect(h.remove.mock.calls.flat(2)).not.toContain(1)
      expect(seen).toEqual([{ kind: 'not-stored', count: placeholders }])
    } finally { off() }
  })

  it('never sends an event no request can carry and that has no image to drop; the rest still flows', async () => {
    const r = mount(); await r.ready()
    r.edit(); r.edit(textStep('y'.repeat(17 * 1024 * 1024))); r.edit()
    await vi.advanceTimersByTimeAsync(0)
    await r.flushNow()
    expect(r.pendingCount()).toBe(0)
    expect(sent().some(isBig)).toBe(false)
    expect(sent().filter((e) => !isMarker(e))).toHaveLength(2)
    expect(sent().filter(isMarker)).toHaveLength(1)
    expect(h.update).toHaveBeenCalledWith(2, { sessionId: 'quarantined:too_large:session' })
  })

  it('still sets the row aside when the refusal arrives before the browser finished writing it', async () => {
    let finishWrite!: (pid: number) => void
    h.add.mockImplementationOnce(() => new Promise((resolve) => { finishWrite = resolve }))
    h.post.mockImplementation(async (_sid: string, events: Ev[]) => {
      if (events.some(isBig)) throw refusal(413, 'payload too large')
      return { ok: true }
    })
    const r = mount(); await r.ready()
    r.edit(textStep('z'.repeat(2_000_000)))
    await r.flushNow()
    expect(r.pendingCount()).toBe(0)
    expect(h.update).not.toHaveBeenCalled()
    finishWrite(77)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.update).toHaveBeenCalledWith(77, { sessionId: 'quarantined:too_large:session' })
    // Only the marker's own row is released, never the original's.
    expect(h.remove.mock.calls.flat(2)).not.toContain(77)
  })
})

describe('recovery drain: a poison row from an earlier visit', { timeout: 60_000 }, () => {
  const row = (id: number, ev: Partial<Ev> = {}) => ({ id, sessionId: 's', ev: { ts: 1, clientSeq: id, source: 'input', delta: 1, steps: [textStep('a')], ...ev } })

  it('no longer locks the student out: the other rows land and the poison row stays in this browser', async () => {
    // Before: one row the server refused made recovery throw on every reload,
    // and the editor showed "writing is paused" for good.
    const post = vi.fn(async (events: Ev[]) => {
      if (events.some((e) => e.clientSeq === 3)) throw refusal(413, 'payload too large')
      return { ok: true }
    })
    const remove = vi.fn(async () => undefined)
    const big = row(3, { steps: [textStep('q'.repeat(2_000_000))] })
    const content = await recoverQuizBase({
      read: async () => [row(1), row(2), big, row(4)],
      post, remove, doc: async () => ({ content: { type: 'doc' } }),
    })
    expect(content).toEqual({ type: 'doc' })
    expect(remove.mock.calls.flat(2).sort()).toEqual([1, 2, 4])
  })

  it('never posts a row that is malformed, and keeps it', async () => {
    const post = vi.fn(async () => ({ ok: true }))
    const remove = vi.fn(async () => undefined)
    await recoverQuizBase({
      read: async () => [row(1), row(2, { ts: -5 }), row(3)],
      post, remove, doc: async () => ({ content: {} }),
    })
    const posted = post.mock.calls.flatMap((c) => (c as unknown as [Ev[]])[0])
    expect(posted.filter((e) => !isMarker(e)).map((e) => e.clientSeq)).toEqual([1, 3])
    // In its place, a marker with its sequence number, posted between the two.
    expect(posted.map((e) => [e.clientSeq, e.source])).toEqual([[1, 'input'], [2, 'set_aside:invalid'], [3, 'input']])
    expect(remove.mock.calls.flat(2)).toEqual([1, 3])
  })

  it('sends a row too large for any request as an image-placeholder stand-in, and keeps the original', async () => {
    const post = vi.fn(async (_events: Ev[]) => ({ ok: true }))
    const remove = vi.fn(async () => undefined)
    const huge = row(2, { source: 'history', steps: [imageStep([dataUrl(4_000_000), dataUrl(4_000_000), dataUrl(4_000_000), dataUrl(4_000_000), dataUrl(4_000_000)])] })
    await recoverQuizBase({ read: async () => [row(1), huge, row(3)], post, remove, doc: async () => ({ content: {} }) })
    const posted = post.mock.calls.flatMap((c) => c[0])
    expect(posted.map((e) => e.clientSeq).sort()).toEqual([1, 2, 3])
    const stand = posted.find((e) => e.clientSeq === 2)!
    expect(JSON.stringify(stand)).toContain(IMAGE_NOT_STORED_SRC_PREFIX)
    expect(JSON.stringify({ events: [stand] }).length).toBeLessThan(16 * 1024 * 1024)
    expect(remove.mock.calls.flat(2).sort()).toEqual([1, 3]) // the original row stays
    // ... in this browser, re-keyed out of the session's queue so the next
    // open does not post it again (test/recorderRecoveryRekey.test.ts).
    expect(h.update).toHaveBeenCalledWith(2, { sessionId: 'quarantined:images:s' })
  })

  it('a stand-in refused for its size too is kept, and recovery still completes', async () => {
    const post = vi.fn(async (events: Ev[]) => {
      if (events.some((e) => e.clientSeq === 2)) throw refusal(413, 'payload too large')
      return { ok: true }
    })
    const remove = vi.fn(async () => undefined)
    const huge = row(2, { steps: [imageStep([dataUrl(4_000_000), dataUrl(4_000_000), dataUrl(4_000_000), dataUrl(4_000_000), dataUrl(4_000_000)])] })
    await expect(recoverQuizBase({ read: async () => [row(1), huge], post, remove, doc: async () => ({ content: { ok: 1 } }) }))
      .resolves.toEqual({ ok: 1 })
    expect(remove.mock.calls.flat(2)).toEqual([1])
  })

  it('still fails (retry later) on a refusal that is not about any one row', async () => {
    const post = vi.fn(async () => { throw refusal(503, 'unavailable') })
    await expect(recoverQuizBase({
      read: async () => [row(1)], post, remove: vi.fn(), doc: async () => ({ content: {} }),
    })).rejects.toThrow('503')
  })
})

describe('attention events say which definition produced them', { timeout: 60_000 }, () => {
  it('a tab hidden and shown again is marked attention: visibility (older builds also counted window focus loss)', async () => {
    const r = mount(); await r.ready()
    const visibility = vi.mocked(document.addEventListener).mock.calls.find((c) => c[0] === 'visibilitychange')![1] as () => void
    ;(document as { visibilityState: string }).visibilityState = 'hidden'; visibility()
    ;(document as { visibilityState: string }).visibilityState = 'visible'; visibility()
    const recorded = h.add.mock.calls.map((c) => (c[0] as { ev: Ev & { attention?: string } }).ev)
    expect(recorded.map((e) => [e.source, e.attention])).toEqual([['blur', 'visibility'], ['focus', 'visibility']])
    r.edit()
    const typed = (h.add.mock.calls.at(-1)![0] as { ev: Ev & { attention?: string } }).ev
    expect(typed.attention).toBeUndefined()
  })
})

describe('window focus loss while the tab stays visible: its own channel, never a second departure', { timeout: 60_000 }, () => {
  type A = Ev & { attention?: string }
  const recorded = (): A[] => h.add.mock.calls.map((c) => (c[0] as { ev: A }).ev).filter((e) => e.source === 'blur' || e.source === 'focus')
  const channels = () => recorded().map((e) => [e.source, e.attention])
  function controls() {
    const doc = document as unknown as { visibilityState: string; hasFocus?: () => boolean }
    const onWindow = (type: string) => vi.mocked(window.addEventListener).mock.calls.find((c) => c[0] === type)![1] as () => void
    const visibility = vi.mocked(document.addEventListener).mock.calls.find((c) => c[0] === 'visibilitychange')![1] as () => void
    let focused = true
    doc.hasFocus = () => focused
    return {
      windowBlur: () => { focused = false; onWindow('blur')() },
      windowFocus: () => { focused = true; onWindow('focus')() },
      hide: () => { doc.visibilityState = 'hidden'; visibility() },
      show: () => { doc.visibilityState = 'visible'; visibility() },
    }
  }

  it('records a window left for another app beside the visible browser, marked window, at the time it happened', async () => {
    const r = mount(); await r.ready(); const c = controls()
    const t0 = Date.now()
    c.windowBlur()
    expect(recorded()).toEqual([]) // held back until it is clear the tab stays visible
    await vi.advanceTimersByTimeAsync(10_000)
    c.windowFocus()
    expect(channels()).toEqual([['blur', 'window'], ['focus', 'window']])
    expect(recorded()[0].ts).toBe(t0)
    expect(recorded()[1].ts).toBe(t0 + 10_000)
  })

  it('window blur then tab hidden (the usual tab switch): one tab departure, no window event', async () => {
    const r = mount(); await r.ready(); const c = controls()
    c.windowBlur(); await vi.advanceTimersByTimeAsync(5); c.hide()
    await vi.advanceTimersByTimeAsync(30_000)
    c.show(); c.windowFocus()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(channels()).toEqual([['blur', 'visibility'], ['focus', 'visibility']])
  })

  it('tab hidden then window blur, and the return in either order: still one departure and one return', async () => {
    const r = mount(); await r.ready(); const c = controls()
    c.hide(); c.windowBlur()
    await vi.advanceTimersByTimeAsync(30_000)
    c.windowFocus(); c.show()
    await vi.advanceTimersByTimeAsync(30_000)
    c.windowBlur(); c.hide()
    await vi.advanceTimersByTimeAsync(30_000)
    c.show(); c.windowFocus()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(channels()).toEqual([
      ['blur', 'visibility'], ['focus', 'visibility'],
      ['blur', 'visibility'], ['focus', 'visibility'],
    ])
  })

  it('a brief blur (a picker or prompt opened and closed) is not recorded', async () => {
    const r = mount(); await r.ready(); const c = controls()
    c.windowBlur(); await vi.advanceTimersByTimeAsync(800); c.windowFocus()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(recorded()).toEqual([])
  })

  it('is not recorded when the page still has focus (focus moved into a frame inside it)', async () => {
    const r = mount(); await r.ready(); const c = controls()
    c.windowBlur(); (document as unknown as { hasFocus: () => boolean }).hasFocus = () => true
    await vi.advanceTimersByTimeAsync(10_000)
    expect(recorded()).toEqual([])
  })

  it('a window departure that later turns into the tab hiding records both channels, each once', async () => {
    const r = mount(); await r.ready(); const c = controls()
    c.windowBlur(); await vi.advanceTimersByTimeAsync(20_000)
    c.hide(); await vi.advanceTimersByTimeAsync(60_000)
    c.show(); c.windowFocus()
    expect(channels()).toEqual([['blur', 'window'], ['blur', 'visibility'], ['focus', 'visibility'], ['focus', 'window']])
  })

  it('keeps sequence order and time order the same when the student types while a window blur is held', async () => {
    const r = mount(); await r.ready(); const c = controls()
    c.windowBlur(); await vi.advanceTimersByTimeAsync(500)
    r.edit() // e.g. dictation typing into the page while its panel has focus
    await vi.advanceTimersByTimeAsync(5_000)
    const all = h.add.mock.calls.map((call) => (call[0] as { ev: A }).ev)
    const byTs = [...all].sort((a, b) => a.ts - b.ts).map((e) => e.clientSeq)
    expect(byTs).toEqual([...byTs].sort((a, b) => a - b))
    expect(all.map((e) => e.source).sort()).toEqual(['blur', 'input'])
  })

  it('a window blur held when submit freezes the recorder is dropped, even if a failed submit resumes it', async () => {
    const r = mount(); await r.ready(); const c = controls()
    c.windowBlur(); await vi.advanceTimersByTimeAsync(1_000)
    r.freezeNow(); await vi.advanceTimersByTimeAsync(200); r.resumeNow()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(recorded()).toEqual([])
  })

  it('records nothing while frozen for submission', async () => {
    const r = mount(); await r.ready(); const c = controls()
    c.windowBlur(); r.freezeNow()
    await vi.advanceTimersByTimeAsync(10_000)
    c.windowBlur(); await vi.advanceTimersByTimeAsync(10_000)
    expect(recorded()).toEqual([])
  })
})
