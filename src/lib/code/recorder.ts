/**
 * Client side of ingest: numbers events, keeps the unsent ones in a durable
 * store, and delivers them in order to POST /api/code/attempts/:id/events.
 *
 * Nothing is dropped until the server has acknowledged it. A page that closes
 * with unsent events finds them in the store on the next visit (`resume`).
 *
 * Storage and network are passed in, so this file has no DOM dependency and
 * the same logic runs under test.
 */
import { LIMITS, changesFiles, type CodeEvent, type FileMap, type Unsequenced } from './protocol'
import { replay } from './replay'

export type RecorderState =
  | 'recording' // everything is flowing
  | 'offline' // the server cannot be reached or asked us to slow down; retrying
  | 'signed-out' // the session cookie is gone; retrying
  | 'superseded' // the attempt was opened in another tab or device
  | 'sealed' // the attempt is submitted
  | 'closed' // the assignment window or time limit is over
  | 'broken' // the server refused the record; a reload is needed
  | 'deleted' // staff deleted the attempt (410): nothing can be saved to it again

/** States in which no further event will be accepted from this page. */
export const FINAL_STATES: readonly RecorderState[] = ['superseded', 'sealed', 'closed', 'broken', 'deleted']

export type RunOutput = { runId: string; output: unknown }
export type IngestBody = { writer: string; events: CodeEvent[]; runs?: RunOutput[] }
/** `runsNotKept`: outputs in the request the server did not store (see server/routes/code.ts storeRuns). */
export type IngestReply = { status: number; body: { code?: string; lastSeq?: number; error?: string; runsNotKept?: Array<{ runId: string; reason?: string }> } | null }

export interface RecorderTransport {
  /** Resolves with the HTTP status and parsed body; rejects when the request did not complete. */
  send(body: IngestBody): Promise<IngestReply>
}
/**
 * Each write is started as soon as it is made, without waiting for earlier ones to finish, so
 * the newest keystrokes reach the store at once even when it is slow (a chain of one write
 * after another fell behind typing, and a page closed then lost what had not been written).
 * The store must therefore apply writes in the order they were started: IndexedDB does, as it
 * runs read-write transactions on the same object store in the order they were created.
 */
export interface RecorderStore {
  put(events: CodeEvent[]): Promise<void>
  /** Forget events with seq <= `seq`. */
  dropThrough(seq: number): Promise<void>
  /** Keep the run outputs not yet acknowledged (the whole list, replacing what was kept). Optional:
   *  without it, output of a run that has not been sent is lost if the page closes. */
  putRuns?(runs: RunOutput[]): Promise<void>
}

export type RecorderOptions = {
  writer: string
  /** Highest seq the server holds. */
  lastSeq: number
  /** Events from an earlier page load that the server does not hold yet (see `resume`). */
  pending?: CodeEvent[]
  /** Run outputs from an earlier page load that were not acknowledged. */
  pendingRuns?: RunOutput[]
  transport: RecorderTransport
  store: RecorderStore
  onChange?: (r: Recorder) => void
  /** Wait this long after an event before sending, so a burst of typing goes as one request. */
  idleMs?: number
  /** Called when the store could not keep something (it is then only in memory until sent). */
  onStoreError?: (error: unknown) => void
}

const MAX_BATCH_BYTES = 1_500_000
const RETRY_MS = [1_000, 2_000, 5_000, 10_000, 30_000]
/** Server errors in a row after which only the oldest event is sent. */
const NARROW_AFTER = 2

export class Recorder {
  state: RecorderState = 'recording'
  /** Highest seq the server has acknowledged. */
  acked: number
  /** Why the recorder stopped, in the server's words, when it did. */
  reason: string | null = null
  /** When the oldest event the server has not acknowledged was first refused
   *  or not answered (ms, this computer's clock), while sending keeps failing;
   *  null while everything is flowing. A page shows it as "not saved since". */
  unsavedSince: number | null = null
  /** The last failed send while `unsavedSince` is set: the HTTP status (null
   *  when the server could not be reached), how many sends in a row failed,
   *  and the seq of the event at the head of the queue. */
  lastFailure: { status: number | null; attempts: number; seq: number | null } | null = null
  private last: number
  private queue: CodeEvent[]
  private runs: RunOutput[] = []
  private unstored: CodeEvent[] = []
  /** Seqs of unacknowledged events the store has not yet confirmed keeping (see notStored). */
  private unconfirmed = new Set<number>()
  private storing: Promise<void> = Promise.resolve()
  private sending = false
  private failures = 0
  /** Server errors (5xx) in a row, and the highest seq a failing request carried. */
  private serverErrors = 0
  private failedThrough = 0
  /** Events up to this seq go one at a time (see sendNext). */
  private narrowThrough = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private waiters: Array<{ seq: number; runs: RunOutput[]; resolve: (ok: boolean) => void }> = []
  private disposed = false
  private readonly opts: RecorderOptions

  constructor(opts: RecorderOptions) {
    this.opts = opts
    this.acked = opts.lastSeq
    this.queue = [...(opts.pending ?? [])]
    this.runs = [...(opts.pendingRuns ?? [])]
    this.last = this.queue.length ? this.queue[this.queue.length - 1].seq : opts.lastSeq
    if (this.queue.length || this.runs.length) this.schedule(0)
  }

  /** Highest seq handed out. */
  get lastSeq(): number {
    return this.last
  }
  get unsent(): number {
    return this.queue.length
  }
  /** Events waiting to be sent that change files. */
  get unsentFileChanges(): number {
    return this.queue.filter(changesFiles).length
  }
  /** Run outputs waiting to be sent. */
  get unsentRuns(): number {
    return this.runs.length
  }
  get stopped(): boolean {
    return FINAL_STATES.includes(this.state)
  }
  /** Unsent events the store has not confirmed keeping yet: not written, written but not
   *  finished, or refused by the store. A page going away keeps these some other way
   *  (recorderStore's spill), because its unfinished writes may be lost with it. */
  get notStored(): CodeEvent[] {
    return this.queue.filter((e) => this.unconfirmed.has(e.seq))
  }

  /** Numbers and queues one event. Returns its seq, or 0 once the recorder has stopped or been disposed. */
  append(ev: Unsequenced): number {
    if (this.stopped || this.disposed) return 0
    const e = { ...ev, seq: ++this.last } as CodeEvent
    this.queue.push(e)
    this.unstored.push(e)
    this.unconfirmed.add(e.seq)
    if (this.unstored.length === 1) queueMicrotask(() => this.persist())
    this.schedule(this.queue.length >= LIMITS.batchEvents ? 0 : this.opts.idleMs ?? 400)
    this.changed()
    return e.seq
  }

  /** Queues the output of a finished run; it travels with the next request. */
  attachRun(run: RunOutput): void {
    if (this.stopped || this.disposed) return
    this.runs.push(run)
    this.persistRuns()
    this.schedule(this.opts.idleMs ?? 400)
    this.changed()
  }

  private persistRuns(): void {
    const runs = [...this.runs]
    if (!this.opts.store.putRuns) return
    this.write(() => this.opts.store.putRuns?.(runs))
  }

  /** Starts a store write now (see RecorderStore) and counts it in whenStored. */
  private write(start: () => Promise<void> | undefined, stored?: () => void): void {
    let started: Promise<void> | undefined
    try {
      started = start()
    } catch (e) {
      started = Promise.reject(e)
    }
    const done = Promise.resolve(started).then(() => stored?.(), (e) => this.storeFailed(e))
    this.storing = Promise.all([this.storing, done]).then(() => undefined)
  }

  /** Sends now. Resolves true once everything queued at the time of the call
   *  has been acknowledged, false if the recorder stopped or the server could
   *  not be reached on this try. */
  flush(): Promise<boolean> {
    if (this.stopped) return Promise.resolve(false)
    if (this.acked >= this.last && this.runs.length === 0) return Promise.resolve(true)
    const seq = this.last
    const runs = [...this.runs]
    const done = new Promise<boolean>((resolve) => this.waiters.push({ seq, runs, resolve }))
    this.schedule(0)
    return done
  }

  /** Resolves once every store write started so far has finished. */
  whenStored(): Promise<void> {
    return this.storing
  }

  /** Stops timers and sending; takes no more events. Unsent events stay in the store. */
  dispose(): void {
    this.disposed = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.settle(false)
  }

  private persist(): void {
    const batch = this.unstored
    this.unstored = []
    if (batch.length === 0) return
    this.write(() => this.opts.store.put(batch), () => { for (const e of batch) this.unconfirmed.delete(e.seq) })
  }

  private schedule(ms: number): void {
    if (this.stopped || this.disposed) return
    if (this.timer) {
      if (ms > 0) return
      clearTimeout(this.timer)
    }
    this.timer = setTimeout(() => {
      this.timer = null
      void this.sendNext()
    }, ms)
  }

  private batch(max: number): CodeEvent[] {
    const out: CodeEvent[] = []
    let bytes = 0
    for (const e of this.queue) {
      const size = JSON.stringify(e).length
      if (out.length > 0 && (out.length >= max || bytes + size > MAX_BATCH_BYTES)) break
      out.push(e)
      bytes += size
    }
    return out
  }

  private async sendNext(): Promise<void> {
    if (this.sending || this.stopped || this.disposed) return
    // After repeated server errors, send the events those requests carried one
    // at a time, without run output: if one event or one output is what the
    // server cannot take, the failure is narrowed to it, and the events before
    // it are not held behind it. Whole batches resume after them.
    if (this.serverErrors >= NARROW_AFTER) this.narrowThrough = Math.max(this.narrowThrough, this.failedThrough)
    const narrow = this.serverErrors >= NARROW_AFTER || this.acked < this.narrowThrough
    const events = this.batch(narrow ? 1 : LIMITS.batchEvents)
    // A run's output travels with or after its `run` event, never ahead of it:
    // the record shows only outputs whose run it holds, and an output sent
    // early counts against the attempt's output budget even if its event is
    // later refused. An output whose event is not waiting here (sent already,
    // or never recorded) can go now.
    const later = new Set(this.queue.slice(events.length).flatMap((e) => (e.type === 'run' ? [e.runId] : [])))
    const runs = narrow && events.length ? [] : this.runs.filter((r) => !later.has(r.runId)).slice(0, narrow ? 1 : 5)
    if (events.length === 0 && runs.length === 0) return
    this.sending = true
    let reply: IngestReply | null = null
    try {
      reply = await this.opts.transport.send({ writer: this.opts.writer, events, ...(runs.length ? { runs } : {}) })
    } catch {
      reply = null
    }
    this.sending = false
    if (reply === null) return this.retry('offline', null)
    const { status, body } = reply
    const code = body?.code
    if (status === 200) {
      this.failures = 0
      this.serverErrors = 0
      this.unsavedSince = null
      this.lastFailure = null
      if (runs.length) {
        // Answered, kept or not: an output the server did not keep (its `runsNotKept`,
        // the attempt's output budget spent) is not sent again; recording goes on.
        this.runs = this.runs.filter((r) => !runs.includes(r))
        this.persistRuns()
        this.resolveWaiters()
        this.changed()
      }
      this.acknowledge(typeof body?.lastSeq === 'number' ? body.lastSeq : events.length ? events[events.length - 1].seq : this.acked)
      this.setState('recording')
      if (this.queue.length || this.runs.length) this.schedule(0)
      return
    }
    if (status === 409 && code === 'gap' && typeof body?.lastSeq === 'number') {
      // The server is ahead of what we thought (a reply was lost): skip what it has.
      // Behind our oldest unsent event: events are gone and the record cannot continue from here.
      if (this.queue.length && body.lastSeq >= this.queue[0].seq - 1 && body.lastSeq > this.acked) {
        this.acknowledge(body.lastSeq)
        this.schedule(0)
        return
      }
      return this.stop('broken', body.error)
    }
    // Deleted by staff: whoever asks, signed in or not (the identity may have gone with it).
    if (status === 410 && code === 'deleted') return this.stop('deleted', body?.error)
    if (status === 409 && code === 'writer_superseded') return this.stop('superseded', body?.error)
    if (status === 409 && code === 'sealed') return this.stop('sealed', body?.error)
    if (status === 403) return this.stop('closed', body?.error)
    if (status === 401) return this.retry('signed-out', status)
    if (status === 429 && code === 'full') return this.stop('broken', body?.error)
    if (status >= 500) {
      this.serverErrors++
      this.failedThrough = Math.max(this.failedThrough, events.length ? events[events.length - 1].seq : 0)
    }
    if (status === 429 || status >= 500) return this.retry('offline', status)
    // Anything else is a refusal the same request would get again (422
    // `unstorable` included): stop and say so, never retry it silently.
    return this.stop('broken', body?.error)
  }

  private acknowledge(seq: number): void {
    if (seq <= this.acked) return
    this.acked = seq
    this.queue = this.queue.filter((e) => e.seq > seq)
    for (const s of this.unconfirmed) if (s <= seq) this.unconfirmed.delete(s)
    this.write(() => this.opts.store.dropThrough(seq))
    this.resolveWaiters()
    this.changed()
  }

  private retry(state: 'offline' | 'signed-out', status: number | null): void {
    this.unsavedSince ??= Date.now()
    this.lastFailure = { status, attempts: (this.lastFailure?.attempts ?? 0) + 1, seq: this.queue[0]?.seq ?? null }
    this.setState(state)
    this.settle(false)
    this.schedule(RETRY_MS[Math.min(this.failures++, RETRY_MS.length - 1)])
  }

  private stop(state: RecorderState, reason?: string): void {
    this.reason = reason ?? null
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.setState(state)
    this.settle(false)
  }

  /** Resolves the flushes whose events and run outputs have all been acknowledged. */
  private resolveWaiters(): void {
    const done = (w: (typeof this.waiters)[number]) => w.seq <= this.acked && !w.runs.some((r) => this.runs.includes(r))
    const ready = this.waiters.filter(done)
    this.waiters = this.waiters.filter((w) => !done(w))
    for (const w of ready) w.resolve(true)
  }

  private storeFailed(error: unknown): void {
    this.opts.onStoreError?.(error)
  }

  private settle(ok: boolean): void {
    const waiting = this.waiters
    this.waiters = []
    for (const w of waiting) w.resolve(ok)
  }

  private setState(state: RecorderState): void {
    if (this.state === state) return
    this.state = state
    this.changed()
  }

  private changed(): void {
    this.opts.onChange?.(this)
  }
}

/**
 * Decides what to do with events left in the store by an earlier page load.
 * They are kept only when this browser was still the attempt's writer
 * (`continues`, from the claim reply: nobody else wrote in between), they
 * continue exactly where the server stopped, and they replay cleanly over the
 * server's files; the workspace then opens on the replayed files. Otherwise
 * the server's copy wins and they are discarded (`discarded` says how many,
 * so the page can tell the student).
 */
export function resume(serverFiles: FileMap, serverLastSeq: number, stored: readonly CodeEvent[], continues: boolean): {
  files: FileMap
  pending: CodeEvent[]
  discarded: number
} {
  const later = stored.filter((e) => e.seq > serverLastSeq).sort((a, b) => a.seq - b.seq)
  if (later.length === 0) return { files: { ...serverFiles }, pending: [], discarded: 0 }
  const contiguous = continues && later.every((e, i) => e.seq === serverLastSeq + 1 + i)
  const replayed = contiguous ? replay(serverFiles, later) : null
  if (!replayed || replayed.problem) return { files: { ...serverFiles }, pending: [], discarded: later.length }
  return { files: replayed.files, pending: later, discarded: 0 }
}
