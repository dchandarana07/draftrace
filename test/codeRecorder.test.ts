import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { checkBatch } from '../server/lib/codeBatch'
import type { CodeEvent, FileMap, Unsequenced } from '../src/lib/code/protocol'
import { Recorder, resume, type IngestBody, type IngestReply } from '../src/lib/code/recorder'

/** Stands in for POST /attempts/:id/events, using the server's own batch check. */
class FakeServer {
  state: { files: FileMap; lastSeq: number; chain: string }
  writer = 'w1'
  sealed = false
  requests: IngestBody[] = []
  /** Queue of failures to serve before answering normally: 'drop' loses the request, 'lost-reply' applies it and then fails. */
  faults: Array<'drop' | 'lost-reply' | number> = []
  runs: string[] = []
  constructor(files: FileMap) {
    this.state = { files, lastSeq: 0, chain: '' }
  }
  send = async (body: IngestBody): Promise<IngestReply> => {
    this.requests.push(body)
    const fault = this.faults.shift()
    if (fault === 'drop') throw new Error('network')
    if (typeof fault === 'number') return { status: fault, body: fault === 401 ? { error: 'sign in' } : null }
    if (this.sealed) return { status: 409, body: { code: 'sealed', error: 'This attempt is already submitted.' } }
    if (body.writer !== this.writer) return { status: 409, body: { code: 'writer_superseded', error: 'open elsewhere' } }
    const r = checkBatch(this.state, body.events)
    if (!r.ok) {
      const status = r.code === 'gap' ? 409 : r.code === 'diverged' ? 422 : r.code === 'full' ? 429 : 400
      return { status, body: { code: r.code, error: r.detail, lastSeq: this.state.lastSeq } }
    }
    this.state = { files: r.files, lastSeq: r.lastSeq, chain: r.chain }
    for (const run of body.runs ?? []) this.runs.push(run.runId)
    if (fault === 'lost-reply') throw new Error('network')
    return { status: 200, body: { lastSeq: r.lastSeq } }
  }
}

class MemoryStore {
  events: CodeEvent[] = []
  put = async (evs: CodeEvent[]) => { this.events.push(...evs) }
  dropThrough = async (seq: number) => { this.events = this.events.filter((e) => e.seq > seq) }
}

const typed = (o: number, t: string): Unsequenced => ({ type: 'edit', ts: 1, file: 'a.py', changes: [{ o, r: '', t }], cause: { kind: 'type' } })

function setup(files: FileMap = { 'a.py': '' }) {
  const server = new FakeServer(files)
  const store = new MemoryStore()
  const states: string[] = []
  const recorder = new Recorder({
    writer: 'w1', lastSeq: 0, transport: server, store,
    onChange: (r) => { if (states[states.length - 1] !== r.state) states.push(r.state) },
  })
  return { server, store, recorder, states }
}

describe('code recorder', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('sends a burst of typing as one request and forgets it only after the server has it', async () => {
    const { server, store, recorder } = setup()
    for (let i = 0; i < 5; i++) expect(recorder.append(typed(i, 'x'))).toBe(i + 1)
    await vi.advanceTimersByTimeAsync(0)
    expect(store.events).toHaveLength(5)
    expect(server.requests).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(400)
    expect(server.requests).toHaveLength(1)
    expect(server.state.files['a.py']).toBe('xxxxx')
    expect(recorder.acked).toBe(5)
    expect(recorder.unsent).toBe(0)
    expect(store.events).toHaveLength(0)
  })

  it('keeps events through an outage and delivers them in order afterwards', async () => {
    const { server, store, recorder, states } = setup()
    server.faults = ['drop', 503, 'drop']
    recorder.append(typed(0, 'a'))
    await vi.advanceTimersByTimeAsync(400)
    expect(recorder.state).toBe('offline')
    recorder.append(typed(1, 'b'))
    recorder.append(typed(2, 'c'))
    expect(store.events.length).toBeGreaterThan(0)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(server.state.files['a.py']).toBe('abc')
    expect(recorder.state).toBe('recording')
    expect(states).toEqual(['recording', 'offline', 'recording'])
    expect(store.events).toHaveLength(0)
  })

  it('recovers when the server applied a batch but the reply was lost', async () => {
    const { server, recorder } = setup()
    server.faults = ['lost-reply']
    recorder.append(typed(0, 'a'))
    recorder.append(typed(1, 'b'))
    await vi.advanceTimersByTimeAsync(400)
    expect(server.state.lastSeq).toBe(2)
    expect(recorder.acked).toBe(0)
    recorder.append(typed(2, 'c'))
    await vi.advanceTimersByTimeAsync(5_000)
    expect(server.state.files['a.py']).toBe('abc')
    expect(recorder.acked).toBe(3)
    expect(recorder.state).toBe('recording')
  })

  it('narrows to the oldest event after repeated server errors, so one event the server cannot take does not hold up the rest, and says since when work is unsaved', async () => {
    const { server, recorder } = setup()
    // The server fails any request that carries event 3 (as a NUL once did), until it is fixed.
    let broken = true
    const real = server.send
    server.send = async (body) => {
      if (broken && body.events.some((e) => e.seq === 3)) {
        server.requests.push(body)
        return { status: 500, body: { error: 'internal server error' } }
      }
      return real(body)
    }
    for (let i = 0; i < 6; i++) recorder.append(typed(i, 'x'))
    await vi.advanceTimersByTimeAsync(400)
    expect(recorder.state).toBe('offline')
    expect(recorder.unsavedSince).not.toBeNull()
    await vi.advanceTimersByTimeAsync(4_000)
    // After two failures the oldest event goes alone: 1 and 2 reach the server, 3 keeps failing.
    expect(server.state.lastSeq).toBe(2)
    expect(recorder.lastFailure).toMatchObject({ status: 500, seq: 3 })
    expect(recorder.lastFailure!.attempts).toBeGreaterThanOrEqual(1)
    expect(server.requests.at(-1)!.events.map((e) => e.seq)).toEqual([3])
    broken = false
    await vi.advanceTimersByTimeAsync(31_000)
    expect(server.state.lastSeq).toBe(6)
    expect(recorder.state).toBe('recording')
    expect(recorder.unsavedSince).toBeNull()
    expect(recorder.lastFailure).toBeNull()
    // Back to whole batches once it flows again.
    for (let i = 6; i < 10; i++) recorder.append(typed(i, 'x'))
    await vi.advanceTimersByTimeAsync(400)
    expect(server.requests.at(-1)!.events).toHaveLength(4)
  })

  it('stops and says so when the server answers that it cannot store an event, instead of retrying it for ever', async () => {
    const { server, recorder } = setup()
    server.faults = [422]
    const real = server.send
    server.send = async (body) => {
      const r = await real(body)
      return r.status === 422 ? { status: 422, body: { code: 'unstorable', error: 'The server could not store this part of your work.' } } : r
    }
    recorder.append(typed(0, 'a'))
    await vi.advanceTimersByTimeAsync(400)
    expect(recorder.state).toBe('broken')
    expect(recorder.reason).toBe('The server could not store this part of your work.')
    expect(server.requests).toHaveLength(1)
  })

  it('splits a long backlog into requests the server accepts', async () => {
    const { server, recorder } = setup()
    for (let i = 0; i < 1203; i++) recorder.append(typed(i, 'x'))
    const done = recorder.flush()
    await vi.advanceTimersByTimeAsync(100)
    expect(await done).toBe(true)
    expect(server.requests.map((r) => r.events.length)).toEqual([500, 500, 203])
    expect(server.state.files['a.py']).toHaveLength(1203)
  })

  it('stops for good when another tab takes over, the attempt is sealed, or the record is refused', async () => {
    const a = setup()
    a.server.writer = 'w2'
    a.recorder.append(typed(0, 'a'))
    const flushed = a.recorder.flush()
    await vi.advanceTimersByTimeAsync(10)
    expect(await flushed).toBe(false)
    expect(a.recorder.state).toBe('superseded')
    expect(a.recorder.append(typed(1, 'b'))).toBe(0)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(a.server.requests).toHaveLength(1)
    // Nothing was acknowledged, so nothing was forgotten.
    expect(a.store.events).toHaveLength(1)

    const b = setup()
    b.server.sealed = true
    b.recorder.append(typed(0, 'a'))
    await vi.advanceTimersByTimeAsync(400)
    expect(b.recorder.state).toBe('sealed')

    const c = setup()
    c.recorder.append({ type: 'edit', ts: 1, file: 'a.py', changes: [{ o: 0, r: 'not there', t: '' }], cause: { kind: 'delete' } })
    await vi.advanceTimersByTimeAsync(400)
    expect(c.recorder.state).toBe('broken')
    expect(c.recorder.reason).toBeTruthy()

    const d = setup()
    d.server.faults = [403]
    d.recorder.append(typed(0, 'a'))
    await vi.advanceTimersByTimeAsync(400)
    expect(d.recorder.state).toBe('closed')
  })

  it('keeps retrying while signed out, and sends run output with the events', async () => {
    const { server, recorder } = setup()
    server.faults = [401]
    recorder.append({ type: 'run', ts: 1, runId: 'r1', language: 'python', entry: 'a.py' })
    recorder.attachRun({ runId: 'r1', output: { stdout: 'hi' } })
    await vi.advanceTimersByTimeAsync(400)
    expect(recorder.state).toBe('signed-out')
    await vi.advanceTimersByTimeAsync(2_000)
    expect(recorder.state).toBe('recording')
    expect(server.runs).toEqual(['r1'])
    // A run that finishes with nothing else pending still goes out.
    recorder.attachRun({ runId: 'r2', output: { stdout: '' } })
    await vi.advanceTimersByTimeAsync(400)
    expect(server.runs).toEqual(['r1', 'r2'])
  })

  it('never sends a run output ahead of its run event', async () => {
    const { server, recorder } = setup()
    server.faults = ['drop']
    // A backlog longer than one request, with the run at its end.
    for (let i = 0; i < 520; i++) recorder.append(typed(i, 'a'))
    recorder.append({ type: 'run', ts: 1, runId: 'late-run', language: 'python', entry: 'a.py' })
    recorder.attachRun({ runId: 'late-run', output: { stdout: 'hi' } })
    recorder.attachRun({ runId: 'old-run', output: { stdout: '' } })
    await vi.advanceTimersByTimeAsync(5_000)
    const sent = server.requests.filter((r) => r.events.length || r.runs?.length)
    const first = sent.findIndex((r) => r.runs?.some((x) => x.runId === 'late-run'))
    const withEvent = sent.findIndex((r) => r.events.some((e) => e.type === 'run' && e.runId === 'late-run'))
    expect(withEvent).toBeGreaterThan(0)
    expect(first).toBeGreaterThanOrEqual(withEvent)
    // An output whose event is not waiting goes with the first request.
    expect(sent[0].runs?.map((x) => x.runId)).toEqual(['old-run'])
    expect(server.runs).toEqual(['old-run', 'late-run'])
    expect(recorder.unsentRuns).toBe(0)
  })

  it('picks up unsent events from an earlier page load only when they continue the server record', async () => {
    const first = setup({ 'a.py': 'x' })
    first.server.faults = ['drop']
    first.recorder.append(typed(1, 'y'))
    first.recorder.append(typed(2, 'z'))
    await vi.advanceTimersByTimeAsync(400)
    first.recorder.dispose()
    const left = first.store.events
    expect(left).toHaveLength(2)

    // Same server state: the workspace reopens on the replayed files and delivery continues.
    const kept = resume(first.server.state.files, first.server.state.lastSeq, left, true)
    expect(kept).toMatchObject({ files: { 'a.py': 'xyz' }, discarded: 0 })
    const again = new Recorder({ writer: 'w1', lastSeq: 0, pending: kept.pending, transport: first.server, store: first.store })
    expect(again.lastSeq).toBe(2)
    await vi.advanceTimersByTimeAsync(10)
    expect(first.server.state.files['a.py']).toBe('xyz')
    expect(again.append(typed(3, '!'))).toBe(3)

    // Someone else held the attempt in between: the leftovers are dropped even though they would apply.
    expect(resume({ 'a.py': 'other' }, 0, left, false)).toMatchObject({ files: { 'a.py': 'other' }, pending: [], discarded: 2 })
    // Already delivered, nothing to do.
    expect(resume({ 'a.py': 'xyz!' }, 3, left, true)).toMatchObject({ pending: [], discarded: 0 })
    // A hole in what is left, or leftovers that do not fit the files.
    expect(resume({ 'a.py': 'x' }, 0, [left[1]], true)).toMatchObject({ pending: [], discarded: 1 })
    expect(resume({}, 0, left, true)).toMatchObject({ pending: [], discarded: 2 })
  })
})
