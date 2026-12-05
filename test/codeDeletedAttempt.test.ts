/**
 * A coding attempt deleted by staff while its workspace is open, or with work
 * left in this browser (server answers 410 `deleted`, routes/code.ts): every
 * DOM-free part of the workspace stops for good, never retries, and clears
 * what it kept, so nothing is delivered later into this or any other attempt.
 * The page itself is checked in test/code-workspace-browser.mjs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Recorder, FINAL_STATES, type IngestBody, type IngestReply } from '../src/lib/code/recorder'
import { drainAll, drainStored } from '../ide/src/session/drain'
import { runSubmit, type SubmitAnswer } from '../ide/src/session/submitFlow'
import { deliverAfterSeal } from '../ide/src/session/submitHold'
import type { CodeEvent, Unsequenced } from '../src/lib/code/protocol'

const DELETED = { status: 410, body: { code: 'deleted', error: 'This attempt was deleted by your instructor or the site administrator. Nothing more can be saved to it.' } }
const typed = (o: number, t: string): Unsequenced => ({ type: 'edit', ts: 1, file: 'a.py', changes: [{ o, r: '', t }], cause: { kind: 'type' } })
const ev = (seq: number): CodeEvent => ({ seq, ts: 1, type: 'edit', file: 'a.py', changes: [{ o: seq - 1, r: '', t: 'x' }], cause: { kind: 'type' } })

class Store {
  events: CodeEvent[] = []
  cleared = 0
  put = async (evs: CodeEvent[]) => { this.events.push(...evs) }
  dropThrough = async (seq: number) => { this.events = this.events.filter((e) => e.seq > seq) }
  clear = async () => { this.cleared++; this.events = [] }
  load = async () => ({ events: [...this.events], writer: 'w1', runs: [] })
}

describe('the recorder on 410 deleted', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('stops in the final state `deleted` and sends nothing more, whatever is typed after', async () => {
    const sent: IngestBody[] = []
    const transport = { send: async (b: IngestBody): Promise<IngestReply> => { sent.push(b); return DELETED } }
    const recorder = new Recorder({ writer: 'w1', lastSeq: 0, transport, store: new Store(), idleMs: 0 })
    recorder.append(typed(0, 'a'))
    await vi.runAllTimersAsync()
    expect(recorder.state).toBe('deleted')
    expect(recorder.stopped).toBe(true)
    expect(FINAL_STATES).toContain('deleted')
    expect(recorder.reason).toMatch(/deleted by your instructor/)
    expect(recorder.append(typed(1, 'b'))).toBe(0)
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(sent).toHaveLength(1)
    expect(await recorder.flush()).toBe(false)
  })

  it('a plain 410 without the code is not taken for a deletion', async () => {
    const transport = { send: async (): Promise<IngestReply> => ({ status: 410, body: null }) }
    const recorder = new Recorder({ writer: 'w1', lastSeq: 0, transport, store: new Store(), idleMs: 0 })
    recorder.append(typed(0, 'a'))
    await vi.runAllTimersAsync()
    expect(recorder.state).toBe('broken')
  })
})

describe('work left in this browser for a deleted attempt', () => {
  it('drainStored clears the store and ends `deleted` (never waits, never retries)', async () => {
    const store = new Store()
    store.events = [ev(1), ev(2)]
    let sends = 0
    const waiting: string[] = []
    const out = await drainStored({
      stored: { events: store.events, writer: 'w1' }, serverLastSeq: 0, store,
      transport: { send: async () => { sends++; return DELETED } },
      onWaiting: (s) => waiting.push(s),
    })
    expect(out).toEqual({ outcome: 'deleted' })
    expect(store.cleared).toBeGreaterThan(0)
    expect(store.events).toEqual([])
    expect(sends).toBe(1)
    expect(waiting).toEqual([])
  })
  it('drainAll stops at the first deleted answer', async () => {
    const store = new Store()
    store.events = [ev(1)]
    const out = await drainAll({ first: await store.load(), serverLastSeq: 0, store, transport: { send: async () => DELETED } })
    expect(out.last).toEqual({ outcome: 'deleted' })
    expect(out.stopped).toBe(false)
  })
})

describe('submit and after-seal delivery', () => {
  it('the automatic submit gives up at once on 410 deleted instead of retrying until it can', async () => {
    let sends = 0
    let retries = 0
    const end = await runSubmit(true, {
      flush: async () => true,
      stopped: () => false,
      send: async (): Promise<SubmitAnswer> => { sends++; return DELETED },
      timeIsUp: () => true,
      retryLater: async () => { retries++ },
    })
    expect(end).toEqual({ kind: 'deleted' })
    expect(sends).toBe(1)
    expect(retries).toBe(0)
  })
  it('deliverAfterSeal counts a deletion as answered, so the page keeps nothing for a later visit', async () => {
    vi.useFakeTimers()
    try {
      const transport = { send: async (): Promise<IngestReply> => DELETED }
      const recorder = new Recorder({ writer: 'w1', lastSeq: 0, transport, store: new Store(), idleMs: 0 })
      recorder.append(typed(0, 'a'))
      const p = deliverAfterSeal(recorder, 1000)
      await vi.runAllTimersAsync()
      expect(await p).toBe(true)
      expect(recorder.state).toBe('deleted')
    } finally {
      vi.useRealTimers()
    }
  })
})
