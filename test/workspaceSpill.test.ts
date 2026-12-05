/**
 * The copy of unsent work a page keeps in localStorage as it goes away (src/lib/code/recorderStore.ts
 * spill), in the cases round 7 found wrong: a page with nothing to keep removed another page's
 * copy; without IndexedDB the copy was never read back; and a copy that could not be written
 * (storage full or blocked) was lost without a word. Storage is a stand-in here (no browser), and
 * there is no IndexedDB in this test run, so openAttemptStore takes its in-memory fallback.
 */
import { describe, expect, it } from 'vitest'
import { checkBatch } from '../server/lib/codeBatch'
import type { CodeEvent, FileMap, Unsequenced } from '../src/lib/code/protocol'
import type { IngestBody, IngestReply } from '../src/lib/code/recorder'
import { openAttemptStore, spillKey, spillSlot, unkeptKey } from '../src/lib/code/recorderStore'
import { drainAll, dropLeftovers, drainStored } from '../ide/src/session/drain'

/** localStorage as a page has it; `room` bytes in all (a full one refuses a write), or none at all when `blocked`. */
class FakeStorage implements Storage {
  data = new Map<string, string>()
  constructor(public room = Infinity, public blocked = false) {}
  get length() { return this.data.size }
  key(i: number) { return [...this.data.keys()][i] ?? null }
  getItem(k: string) { if (this.blocked) throw new Error('SecurityError'); return this.data.get(k) ?? null }
  removeItem(k: string) { if (this.blocked) throw new Error('SecurityError'); this.data.delete(k) }
  clear() { this.data.clear() }
  setItem(k: string, v: string) {
    if (this.blocked) throw new Error('SecurityError')
    const used = [...this.data].reduce((n, [key, val]) => n + (key === k ? 0 : key.length + val.length), 0)
    if (used + k.length + v.length > this.room) throw new DOMException('full', 'QuotaExceededError')
    this.data.set(k, v)
  }
}

class FakeServer {
  state: { files: FileMap; lastSeq: number; chain: string } = { files: { 'a.py': '' }, lastSeq: 0, chain: '' }
  writer = 'w1'
  send = async (body: IngestBody): Promise<IngestReply> => {
    if (body.writer !== this.writer) return { status: 409, body: { code: 'writer_superseded', error: 'open elsewhere' } }
    const r = checkBatch(this.state, body.events)
    if (!r.ok) return { status: r.code === 'gap' ? 409 : 400, body: { code: r.code, error: r.detail, lastSeq: this.state.lastSeq } }
    this.state = { files: r.files, lastSeq: r.lastSeq, chain: r.chain }
    return { status: 200, body: { lastSeq: r.lastSeq } }
  }
}

const typed = (o: number, t: string): Unsequenced => ({ type: 'edit', ts: 1, file: 'a.py', changes: [{ o, r: '', t }], cause: { kind: 'type' } })
const ev = (seq: number, t: string): CodeEvent => ({ ...typed(seq - 1, t), seq } as CodeEvent)
const ID = '44444444-4444-4444-8444-444444444444'

describe('a page with nothing to keep', () => {
  it('removes only its own copy, never one another page kept under another writer', () => {
    const storage = new FakeStorage()
    const slot = spillSlot(ID, () => storage)
    expect(slot.write('w2', [ev(1, 'a')])).toBe(true)
    // An older page (writer w1) going away with nothing unsaved.
    expect(slot.write('w1', [])).toBe(true)
    expect(slot.read()).toEqual({ writer: 'w2', events: [ev(1, 'a')] })
    // The page that kept it, once it has nothing unsaved.
    expect(slot.write('w2', [])).toBe(true)
    expect(storage.getItem(spillKey(ID))).toBeNull()
  })

  it('trims what the server has, whoever kept it, and clears it all at sign-out', () => {
    const storage = new FakeStorage()
    const slot = spillSlot(ID, () => storage)
    slot.write('w2', [ev(1, 'a'), ev(2, 'b')])
    slot.trim(1)
    expect(slot.read()?.events.map((e) => e.seq)).toEqual([2])
    slot.trim(2)
    expect(storage.getItem(spillKey(ID))).toBeNull()
    slot.write('w2', [ev(3, 'c')])
    storage.setItem(unkeptKey(ID), JSON.stringify({ through: 9 }))
    slot.clear()
    expect(storage.data.size).toBe(0)
  })
})

describe('without IndexedDB', () => {
  it('the store kept in memory still reads back what the last page kept as it closed, and the next visit sends it', async () => {
    expect(typeof indexedDB).toBe('undefined')
    const storage = new FakeStorage()
    // The last page (no IndexedDB either) kept its unsent events as it closed.
    const last = await openAttemptStore(ID, () => storage)
    expect(last.durable).toBe(false)
    expect(last.spill('w1', [ev(1, 'h'), ev(2, 'i')])).toBe(true)
    // This visit: a new store, empty memory, the copy in localStorage.
    const store = await openAttemptStore(ID, () => storage)
    const loaded = await store.load()
    expect(loaded).toMatchObject({ writer: 'w1', unkept: null })
    expect(loaded.events.map((e) => e.seq)).toEqual([1, 2])
    const server = new FakeServer()
    const drained = await drainStored({ stored: loaded, serverLastSeq: 0, transport: server, store })
    expect(drained).toEqual({ outcome: 'delivered', count: 2, dropped: 0 })
    expect(server.state.files['a.py']).toBe('hi')
    // Delivered, so no longer kept: a later visit does not send it again.
    expect(storage.getItem(spillKey(ID))).toBeNull()
    expect((await store.load()).events).toEqual([])
  })

  it('clear removes the copy, for sign-out', async () => {
    const storage = new FakeStorage()
    const store = await openAttemptStore(ID, () => storage)
    store.spill('w1', [ev(1, 'a')])
    await store.clear()
    expect(storage.data.size).toBe(0)
    expect((await store.load()).events).toEqual([])
  })
})

describe('a copy that cannot be written', () => {
  it('says so, and leaves a short note for the next visit when that fits', async () => {
    // Room for a note, not for the events (each carries text).
    const storage = new FakeStorage(200)
    const store = await openAttemptStore(ID, () => storage)
    const big = [ev(7, 'x'.repeat(300)), ev(8, 'y')]
    expect(store.spill('w1', big)).toBe(false)
    expect(storage.getItem(spillKey(ID))).toBeNull()
    const next = await openAttemptStore(ID, () => storage)
    expect((await next.load()).unkept).toBe(8)
    // The page has told the student (or found the server has them): the note goes.
    next.forgetUnkept()
    expect((await next.load()).unkept).toBeNull()
  })

  it('a later failure keeps the furthest seq; nothing at all fits or storage is blocked: still false, never a throw', async () => {
    const storage = new FakeStorage(200)
    const slot = spillSlot(ID, () => storage)
    expect(slot.write('w1', [ev(9, 'z'.repeat(300))])).toBe(false)
    expect(slot.write('w1', [ev(4, 'z'.repeat(300))])).toBe(false)
    expect(slot.unkept()).toBe(9)
    const none = new FakeStorage(0)
    expect(spillSlot(ID, () => none).write('w1', [ev(1, 'a')])).toBe(false)
    expect(none.data.size).toBe(0)
    const blocked = new FakeStorage(Infinity, true)
    const b = spillSlot(ID, () => blocked)
    expect(b.write('w1', [ev(1, 'a')])).toBe(false)
    expect(b.write('w1', [])).toBe(true)
    expect(b.read()).toBeNull()
    expect(b.unkept()).toBeNull()
    expect(spillSlot(ID, () => null).write('w1', [ev(1, 'a')])).toBe(false)
    expect(spillSlot(ID, () => { throw new Error('no access') }).write('w1', [ev(1, 'a')])).toBe(false)
  })
})

/** A store whose writes the last page started land late: `lateAt.get(n)` arrives just before its n-th load. */
class LateStore {
  rows: CodeEvent[] = []
  loads = 0
  constructor(rows: CodeEvent[], public lateAt = new Map<number, CodeEvent[]>(), public writer: string | null = 'w1') { this.rows = rows }
  load = async () => {
    this.rows.push(...(this.lateAt.get(++this.loads) ?? []))
    return { events: [...this.rows].sort((a, b) => a.seq - b.seq), writer: this.writer, runs: [] }
  }
  put = async (events: CodeEvent[]) => { for (const e of events) if (!this.rows.some((r) => r.seq === e.seq)) this.rows.push(e) }
  dropThrough = async (seq: number) => { this.rows = this.rows.filter((e) => e.seq > seq) }
  clear = async () => { this.rows = [] }
}

describe('opening the workspace again', () => {
  it('a write the last page finished only after the first look is still sent, before the claim', async () => {
    // The last page left 1 and 2; its write of 3 lands after this page first read the store.
    const store = new LateStore([ev(1, 'a'), ev(2, 'b')], new Map([[2, [ev(3, 'c')]]]))
    const server = new FakeServer()
    const first = await store.load()
    expect(first.events.map((e) => e.seq)).toEqual([1, 2])
    const r = await drainAll({ first, serverLastSeq: 0, transport: server, store })
    expect(r).toMatchObject({ serverLastSeq: 3, lost: 0, stopped: false })
    expect(server.state.files['a.py']).toBe('abc')
    // Nothing left for the claim to drop.
    expect(await dropLeftovers(store, server.state.lastSeq)).toBe(0)
  })

  it('a write that lands after the last look is counted, not dropped without a word', async () => {
    const store = new LateStore([ev(1, 'a')], new Map([[2, [ev(2, 'b')]], [3, [ev(3, 'c')]], [4, [ev(4, 'd')]]]))
    const server = new FakeServer()
    const r = await drainAll({ first: await store.load(), serverLastSeq: 0, transport: server, store, looks: 3 })
    // Three looks: 1, then 2, then 3 delivered; 4 lands after the last one.
    expect(r.serverLastSeq).toBe(3)
    // The claim says the server holds 3: event 4 cannot follow it, and the student is told of it.
    expect(await dropLeftovers(store, 3)).toBe(1)
    expect(store.rows).toEqual([])
  })

  it('stops looking once the attempt is sealed, or this page was taken over', async () => {
    const sealedServer = new FakeServer()
    sealedServer.send = async () => ({ status: 409, body: { code: 'sealed', error: 'sealed' } })
    const store = new LateStore([ev(1, 'a')], new Map([[2, [ev(2, 'b')]]]))
    expect((await drainAll({ first: await store.load(), serverLastSeq: 0, transport: sealedServer, store })).last).toEqual({ outcome: 'sealed' })
    expect(store.loads).toBe(1)
    const other = new LateStore([ev(1, 'a')], new Map([[2, [ev(2, 'b')]]]))
    expect(await drainAll({ first: await other.load(), serverLastSeq: 0, transport: new FakeServer(), store: other, stop: () => true })).toMatchObject({ stopped: true })
    expect(other.loads).toBe(1)
  })
})
