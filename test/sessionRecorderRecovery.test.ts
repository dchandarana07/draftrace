import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Editor } from '@tiptap/react'

const h = vi.hoisted(() => ({
  effects: [] as Array<() => (() => void)>,
  post: vi.fn(), read: vi.fn(), add: vi.fn(), remove: vi.fn(),
  slots: [] as unknown[], cursor: 0,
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
  add: h.add, delete: h.remove, bulkDelete: h.remove,
} } }))
vi.mock('../src/editor/extensions/PasteCapture', () => ({ consumeRecentPaste: () => null }))
vi.mock('../src/lib/transactionApplied', () => ({ transactionApplied: () => true }))
vi.mock('../src/lib/aiSourceRegistry', () => ({ matchesAiMessage: () => false }))
import { useSessionRecorder } from '../src/hooks/useSessionRecorder'

let cleanup: (() => void) | undefined
beforeEach(() => {
  vi.useFakeTimers(); vi.clearAllMocks(); h.effects = []; h.slots = []; h.cursor = 0
  vi.stubGlobal('window', { setInterval, clearInterval, addEventListener: vi.fn(), removeEventListener: vi.fn() })
  vi.stubGlobal('document', { addEventListener: vi.fn(), removeEventListener: vi.fn() })
  h.add.mockResolvedValue(10); h.remove.mockResolvedValue(undefined)
  h.post.mockResolvedValue({ ok: true })
})
afterEach(() => { cleanup?.(); cleanup = undefined; vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals() })

function mount(queueRecovered = false, sessionId = 'session') {
  h.cursor = 0
  let listener: (arg: unknown) => void = () => {}
  const editor = { on: (_: string, fn: typeof listener) => { listener = fn }, off: vi.fn(), state: {} }
  const controls = useSessionRecorder(editor as unknown as Editor, sessionId, queueRecovered)
  cleanup?.()
  cleanup = h.effects.at(-1)!()
  const type = () => listener({ transaction: {
    docChanged: true, doc: { nodeSize: 3 }, before: { nodeSize: 2 }, steps: [], getMeta: () => undefined,
  } })
  return { ...controls, type }
}

describe('actual recorder with controlled storage and network', () => {
  it('tells the student when the server stored a placeholder for an image (it used to drop that answer)', async () => {
    const { subscribeImageNotices } = await import('../src/editor/imageNotices')
    const seen: unknown[] = []
    const off = subscribeImageNotices((n) => seen.push(n))
    try {
      h.post.mockResolvedValueOnce({ ok: true, ingested: 1, ids: [1], imagesNotStored: [42], imagesNotStoredCount: 3 })
      const recorder = mount(true); await recorder.ready(); recorder.type()
      await recorder.flushNow()
      expect(recorder.pendingCount()).toBe(0)
      expect(seen).toEqual([{ kind: 'not-stored', count: 3 }])
      // an ordinary answer says nothing
      recorder.type(); await recorder.flushNow()
      expect(seen).toHaveLength(1)
    } finally { off() }
  })
  it('keeps A and B queues separate when A acknowledgement arrives after switching', async () => {
    let acknowledge!: () => void
    h.post.mockImplementation((sid: string) => sid === 'A' ? new Promise<void>(resolve => { acknowledge = resolve }) : Promise.resolve({ ok: true }))
    const a = mount(true, 'A'); await a.ready(); a.type()
    const oldFlush = a.flushNow()
    await vi.advanceTimersByTimeAsync(0)
    const aSeq = h.post.mock.calls[0][1][0].clientSeq
    const b = mount(true, 'B'); await b.ready(); b.type()
    expect(b.pendingCount()).toBe(1)
    await b.flushNow()
    expect(b.pendingCount()).toBe(0)
    expect(h.post.mock.calls.map(call => call[0])).toEqual(['A', 'B'])
    acknowledge(); await oldFlush
    expect(b.pendingCount()).toBe(0)
    expect(h.post.mock.calls.map(call => call[0])).toEqual(['A', 'B'])
    expect(h.post.mock.calls[1][1]).toHaveLength(1)
    expect(h.post.mock.calls[1][1][0].clientSeq).not.toBe(aSeq)
    expect(b.pendingCount()).toBe(0)
  })
  it('flushNow joins a running upload instead of reporting an immediate drain', async () => {
    let acknowledge!: () => void, joined = false
    h.post.mockReturnValue(new Promise<void>(resolve => { acknowledge = resolve }))
    const recorder = mount(true); await recorder.ready(); recorder.type()
    const first = recorder.flushNow()
    await vi.advanceTimersByTimeAsync(0)
    const second = recorder.flushNow().then(() => { joined = true })
    await vi.advanceTimersByTimeAsync(1000)
    expect(joined).toBe(false)
    expect(h.post).toHaveBeenCalledOnce()
    acknowledge(); await first; await second
    expect(joined).toBe(true)
    expect(recorder.pendingCount()).toBe(0)
  })
  it('freezes attention-event production before submission drain', async () => {
    const recorder = mount(true); await recorder.ready()
    // Freezing stops both attention channels; the tab channel is checked here.
    const visibility = vi.mocked(document.addEventListener).mock.calls.find(call => call[0] === 'visibilitychange')![1] as () => void
    const hide = () => { (document as { visibilityState: string }).visibilityState = 'hidden'; visibility() }
    recorder.freezeNow(); hide()
    expect(recorder.pendingCount()).toBe(0)
    recorder.resumeNow(); hide()
    expect(recorder.pendingCount()).toBe(1)
  })
  it('a tab switch that also blurs the window is one departure and one return, not two of each', async () => {
    const recorder = mount(true); await recorder.ready()
    // Window focus is recorded again (its own channel, attention: 'window'),
    // so the listeners are back; the tab hiding wins when both fire.
    const onWindow = (type: string) => vi.mocked(window.addEventListener).mock.calls.find(call => call[0] === type)![1] as () => void
    const visibility = vi.mocked(document.addEventListener).mock.calls.find(call => call[0] === 'visibilitychange')![1] as () => void
    ;(document as { visibilityState: string }).visibilityState = 'visible'
    onWindow('blur')()
    ;(document as { visibilityState: string }).visibilityState = 'hidden'; visibility()
    await vi.advanceTimersByTimeAsync(5_000)
    ;(document as { visibilityState: string }).visibilityState = 'visible'; visibility()
    onWindow('focus')()
    await vi.advanceTimersByTimeAsync(5_000)
    // Every recorded event is mirrored into the durable queue once.
    const recorded = h.add.mock.calls.map(call => (call[0] as { ev: { source: string; attention?: string } }).ev)
    expect(recorded.map(e => [e.source, e.attention])).toEqual([['blur', 'visibility'], ['focus', 'visibility']])
  })
  it('does not rehydrate after the quiz has already drained its queue under the lock', async () => {
    h.read.mockReturnValue(new Promise(() => {}))
    const recorder = mount(true)
    expect(await recorder.ready()).toBe('ready')
    recorder.type()
    await recorder.flushNow()
    expect(h.read).not.toHaveBeenCalled()
    expect(h.post).toHaveBeenCalledOnce()
    expect(recorder.pendingCount()).toBe(0)
  })
  it('excludes flushes during hydration, then sends recovered and new events exactly once', async () => {
    let resolve!: (rows: unknown[]) => void
    h.read.mockReturnValue(new Promise(r => { resolve = r }))
    const recorder = mount()
    recorder.type()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(h.post).not.toHaveBeenCalled()
    resolve([{ id: 1, ev: { clientSeq: 1, ts: 1, steps: [], source: 'input', delta: 1 } }])
    await recorder.ready()
    await vi.advanceTimersByTimeAsync(0)
    const sent = h.post.mock.calls.flatMap(call => call[1])
    expect(sent).toHaveLength(2)
    expect(sent[0].clientSeq).toBe(1)
    expect(new Set(sent.map(e => e.clientSeq)).size).toBe(2)
    expect(recorder.pendingCount()).toBe(0)
  })

  it('both ready and flushNow settle when IndexedDB never answers', async () => {
    h.read.mockReturnValue(new Promise(() => {}))
    const recorder = mount(); recorder.type()
    const ready = recorder.ready()
    await vi.advanceTimersByTimeAsync(8_000)
    expect(await ready).toBe('failed')
    await recorder.flushNow()
    expect(recorder.pendingCount()).toBe(1)
    expect(h.post).not.toHaveBeenCalled()
  })

  it('retains the visible pending count after terminal rejection', async () => {
    h.read.mockResolvedValue([])
    h.post.mockRejectedValue(new Error('409 sealed'))
    const recorder = mount(); await recorder.ready(); recorder.type()
    await recorder.flushNow()
    expect(recorder.pendingCount()).toBe(1)
  })

  it('will not hand over an event whose durable write already failed', async () => {
    h.read.mockResolvedValue([]); h.add.mockRejectedValue(new Error('disk full'))
    const recorder = mount(); await recorder.ready(); recorder.type()
    await vi.advanceTimersByTimeAsync(0)
    await expect(recorder.persistNow()).rejects.toThrow('not durable')
    expect(recorder.pendingCount()).toBe(1)
  })
})
