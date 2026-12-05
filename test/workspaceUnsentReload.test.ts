/**
 * Work typed just before a reload or close, while it has not reached the server: the page keeps
 * it on this computer, and the next visit sends it and opens on it. Seen in the browser test on
 * a slow CI machine: the store wrote one keystroke after another, fell behind the typing, and the
 * reload lost the writes it had not made yet (and a write still unfinished at the reload).
 */
import { describe, expect, it, vi } from 'vitest'
import { checkBatch } from '../server/lib/codeBatch'
import type { CodeEvent, FileMap, Unsequenced } from '../src/lib/code/protocol'
import { Recorder, type IngestBody, type IngestReply } from '../src/lib/code/recorder'
import { parseSpill, withSpill } from '../src/lib/code/recorderStore'
import { drainStored } from '../ide/src/session/drain'

class FakeServer {
  state: { files: FileMap; lastSeq: number; chain: string } = { files: { 'a.py': '' }, lastSeq: 0, chain: '' }
  writer = 'w1'
  down = false
  send = async (body: IngestBody): Promise<IngestReply> => {
    if (this.down) throw new Error('network')
    if (body.writer !== this.writer) return { status: 409, body: { code: 'writer_superseded', error: 'open elsewhere' } }
    const r = checkBatch(this.state, body.events)
    if (!r.ok) return { status: r.code === 'gap' ? 409 : 400, body: { code: r.code, error: r.detail, lastSeq: this.state.lastSeq } }
    this.state = { files: r.files, lastSeq: r.lastSeq, chain: r.chain }
    return { status: 200, body: { lastSeq: r.lastSeq } }
  }
}

/** A store whose writes finish only when the test says so (or never), like IndexedDB on a slow
 *  or closing page. `rows` is what it holds: only writes that finished. */
class SlowStore {
  rows: CodeEvent[] = []
  pending: Array<{ events: CodeEvent[]; finish: () => void; fail: (e: unknown) => void }> = []
  put = (events: CodeEvent[]) => new Promise<void>((resolve, reject) => {
    const p = {
      events,
      finish: () => { this.rows.push(...events); resolve() },
      fail: (e: unknown) => reject(e),
    }
    this.pending.push(p)
  })
  dropThrough = async (seq: number) => { this.rows = this.rows.filter((e) => e.seq > seq) }
  clear = async () => { this.rows = [] }
}

const typed = (o: number, t: string): Unsequenced => ({ type: 'edit', ts: 1, file: 'a.py', changes: [{ o, r: '', t }], cause: { kind: 'type' } })
const tick = () => new Promise<void>((r) => queueMicrotask(r))

describe('work typed just before a reload', () => {
  it('starts each store write at once, without waiting for the one before to finish', async () => {
    const store = new SlowStore()
    const server = new FakeServer()
    server.down = true
    const r = new Recorder({ writer: 'w1', lastSeq: 0, transport: server, store, idleMs: 60_000 })
    r.append(typed(0, 'a'))
    await tick()
    r.append(typed(1, 'b'))
    await tick()
    r.append(typed(2, 'c'))
    await tick()
    // Three keystrokes in three tasks: three writes under way, none finished.
    expect(store.pending.map((p) => p.events.map((e) => e.seq))).toEqual([[1], [2], [3]])
    r.dispose()
  })

  it('lists the events the store has not confirmed, until it does or the server has them', async () => {
    const store = new SlowStore()
    const server = new FakeServer()
    server.down = true
    const failed = vi.fn()
    const r = new Recorder({ writer: 'w1', lastSeq: 0, transport: server, store, idleMs: 60_000, onStoreError: failed })
    r.append(typed(0, 'a'))
    r.append(typed(1, 'b'))
    expect(r.notStored.map((e) => e.seq)).toEqual([1, 2])
    await tick()
    store.pending[0].finish()
    await r.whenStored()
    expect(r.notStored).toEqual([])
    r.append(typed(2, 'c'))
    await tick()
    store.pending[1].fail(new Error('quota'))
    await r.whenStored()
    expect(failed).toHaveBeenCalledOnce()
    // Refused by the store: still to be kept some other way.
    expect(r.notStored.map((e) => e.seq)).toEqual([3])
    server.down = false
    expect(await r.flush()).toBe(true)
    expect(r.notStored).toEqual([])
    expect(server.state.files['a.py']).toBe('abc')
    r.dispose()
  })

  it('whenStored waits for every write started so far, the later ones too', async () => {
    const store = new SlowStore()
    const server = new FakeServer()
    server.down = true
    const r = new Recorder({ writer: 'w1', lastSeq: 0, transport: server, store, idleMs: 60_000 })
    r.append(typed(0, 'a'))
    await tick()
    r.append(typed(1, 'b'))
    await tick()
    let stored = false
    void r.whenStored().then(() => { stored = true })
    store.pending[0].finish()
    await tick(); await tick(); await tick()
    expect(stored).toBe(false)
    store.pending[1].finish()
    await r.whenStored()
    expect(stored).toBe(true)
    r.dispose()
  })

  it('a reload whose last writes never finish: the spill brings them back, the next visit sends them all once', async () => {
    // The first page: offline, the store keeps up with the first two keystrokes only.
    const store = new SlowStore()
    const server = new FakeServer()
    server.down = true
    const first = new Recorder({ writer: 'w1', lastSeq: 0, transport: server, store, idleMs: 60_000 })
    for (const [i, ch] of [...'hello'].entries()) {
      first.append(typed(i, ch))
      await tick()
    }
    store.pending[0].finish()
    store.pending[1].finish()
    await tick()
    // As it goes away (pagehide), it keeps what the store has not confirmed, synchronously.
    expect(first.notStored.map((e) => e.seq)).toEqual([3, 4, 5])
    const spilled = JSON.stringify({ writer: 'w1', events: first.notStored })
    first.dispose()
    // One write under way finishes after all; the other two are lost with the page.
    store.pending[2].finish()
    expect(store.rows.map((e) => e.seq)).toEqual([1, 2, 3])

    // The next visit: stored rows plus the spill, each seq once, in order; then delivered.
    expect(withSpill({ events: store.rows, writer: 'w1' }, null).events).toHaveLength(3)
    const loaded = withSpill({ events: store.rows, writer: 'w1' }, parseSpill(spilled))
    expect(loaded.events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5])
    server.down = false
    const drained = await drainStored({ stored: { ...loaded, runs: [] }, serverLastSeq: 0, transport: server, store })
    expect(drained).toEqual({ outcome: 'delivered', count: 5, dropped: 0 })
    expect(server.state.files['a.py']).toBe('hello')
    expect(server.state.lastSeq).toBe(5)
  })
})

describe('reading a spill back', () => {
  const ev = (seq: number, t: string): CodeEvent => ({ ...typed(seq - 1, t), seq } as CodeEvent)

  it('adds spilled events the store lacks, keeps the store copy of one it has, in seq order', () => {
    const got = withSpill({ events: [ev(2, 'b'), ev(1, 'a')], writer: 'w1' }, { writer: 'w1', events: [ev(3, 'c'), ev(2, 'x')] })
    expect(got.writer).toBe('w1')
    expect(got.events.map((e) => [e.seq, e.type === 'edit' ? e.changes[0].t : ''])).toEqual([[1, 'a'], [2, 'b'], [3, 'c']])
  })

  it('ignores a spill made under another writer (the attempt was claimed since)', () => {
    const stored = { events: [ev(1, 'a')], writer: 'w2' }
    expect(withSpill(stored, { writer: 'w1', events: [ev(2, 'b')] })).toBe(stored)
  })

  it('takes the spill writer when the store has none yet', () => {
    expect(withSpill({ events: [], writer: null }, { writer: 'w1', events: [ev(1, 'a')] })).toMatchObject({ writer: 'w1', events: [{ seq: 1 }] })
  })

  it('reads nothing from a missing or malformed spill, and skips entries that are not events', () => {
    expect(parseSpill(null)).toBeNull()
    expect(parseSpill('{')).toBeNull()
    expect(parseSpill(JSON.stringify({ events: [] }))).toBeNull()
    expect(parseSpill(JSON.stringify({ writer: 'w1', events: [null, 3, { seq: 0 }, { seq: 1.5 }, ev(4, 'd')] }))?.events.map((e) => e.seq)).toEqual([4])
  })
})
