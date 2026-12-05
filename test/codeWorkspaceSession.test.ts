/**
 * The decisions inside the student workspace (ide/src/session) that do not
 * need a browser: terminal line input, time left, how runs are recorded,
 * which program-written files are taken in, the run upload's size and
 * shape, and delivering work an earlier page load left unsent.
 */
import { describe, expect, it } from 'vitest'
import { LineInput } from '../ide/src/session/lineInput'
import { announcement, endsAt, serverOffset, timeLeft } from '../ide/src/session/clock'
import { endWords, normalizeOutput, outputMatches, planWrittenFiles, runEndFields, testRunStatus } from '../ide/src/session/runModel'
import { drainStored } from '../ide/src/session/drain'
import { SubmitHold, deliverAfterSeal, signOutPlan } from '../ide/src/session/submitHold'
import { runSubmit, type SubmitAnswer, type SubmitEnd } from '../ide/src/session/submitFlow'
import { UNSAVED_WARN_MS, unsavedNotice } from '../ide/src/session/saveState'
import { buildRunUpload, RUN_UPLOAD_MAX_JSON } from '../src/lib/code/runUpload'
import { readRunOutput } from '../src/code/runOutput'
import { eventProblem, LIMITS, type CodeEvent } from '../src/lib/code/protocol'
import { Recorder, type IngestBody, type IngestReply, type RunOutput } from '../src/lib/code/recorder'

describe('terminal line input', () => {
  it('echoes typing, sends a line on Enter, and edits with Backspace', () => {
    const l = new LineInput()
    expect(l.feed('Ad')).toEqual([{ type: 'echo', text: 'Ad' }])
    expect(l.feed('x\x7f')).toEqual([{ type: 'echo', text: 'x\b \b' }])
    expect(l.feed('a\r')).toEqual([{ type: 'echo', text: 'a\r\n' }, { type: 'line', text: 'Ada' }])
    expect(l.pending).toBe('')
  })

  it('splits a pasted block into lines and keeps the unfinished rest', () => {
    const l = new LineInput()
    const out = l.feed('3\r\n4\nfive')
    expect(out.filter((a) => a.type === 'line').map((a) => (a as { text: string }).text)).toEqual(['3', '4'])
    expect(l.pending).toBe('five')
  })

  it('removes a whole emoji on Backspace and ignores arrow keys', () => {
    const l = new LineInput()
    l.feed('a😀')
    l.feed('\x1b[D\x1b[A')
    l.feed('\x7f')
    expect(l.pending).toBe('a')
  })

  it('Ctrl+C interrupts, Ctrl+D ends input only on an empty line', () => {
    const l = new LineInput()
    expect(l.feed('ab\x04')).toEqual([{ type: 'echo', text: 'ab' }])
    expect(l.feed('\x03').map((a) => a.type)).toEqual(['echo', 'interrupt'])
    expect(l.feed('\x04')).toEqual([{ type: 'eof' }])
  })
})

describe('time left', () => {
  it('uses the server clock and the earlier of deadline and closing time', () => {
    expect(serverOffset(10_000, 1_000, 3_000)).toBe(8_000)
    expect(endsAt('2026-01-01T10:00:00Z', '2026-01-01T09:00:00Z')).toBe(Date.parse('2026-01-01T09:00:00Z'))
    expect(endsAt(null, null)).toBeNull()
  })

  it('writes minutes, then minutes and seconds, and grows more urgent', () => {
    expect(timeLeft(4 * 3600_000)).toBeNull()
    expect(timeLeft(90 * 60_000)?.text).toBe('1 h 30 min left')
    expect(timeLeft(44 * 60_000 + 1)?.text).toBe('45 min left')
    expect(timeLeft(9 * 60_000 + 5_000)).toMatchObject({ text: '9:05 left', tone: 'plain' })
    expect(timeLeft(4 * 60_000)).toMatchObject({ tone: 'soon', spoken: '4 minutes left' })
    expect(timeLeft(30_000)).toMatchObject({ text: '0:30 left', tone: 'urgent', spoken: '30 seconds left' })
    expect(timeLeft(-5)?.text).toBe('Time is up')
  })

  it('announces each mark once, when it is crossed', () => {
    expect(announcement(10 * 60_000 + 500, 10 * 60_000 - 500)).toBe('10 minutes left.')
    expect(announcement(9 * 60_000, 8 * 60_000)).toBeNull()
    expect(announcement(60_400, 59_400)).toBe('1 minute left.')
    // Two seconds at once (a slow tick): the time actually left, not the mark.
    expect(announcement(61_000, 59_000)).toBe('59 seconds left.')
  })

  it('on the first reading says the time actually left: a 1-minute attempt does not hear "30 minutes left"', () => {
    // session.ts starts with the time left before the first tick unknown (Infinity).
    expect(announcement(Number.POSITIVE_INFINITY, 58_000)).toBe('58 seconds left.')
    expect(announcement(Number.POSITIVE_INFINITY, 29 * 60_000)).toBe('29 minutes left.')
    expect(announcement(Number.NaN, 58_000)).toBe('58 seconds left.')
    // More than the first mark away: nothing yet (the marks say it later).
    expect(announcement(Number.POSITIVE_INFINITY, 45 * 60_000)).toBeNull()
  })

  it('after a jump past several marks (sleep, a corrected clock) says the time left, not a mark it passed', () => {
    expect(announcement(31 * 60_000, 4 * 60_000 + 10_000)).toBe('4 minutes left.')
    expect(announcement(12 * 60_000, 50_000)).toBe('50 seconds left.')
    expect(announcement(2 * 60_000, -1_000)).toBeNull()
  })
})

describe('recording a run', () => {
  it('maps the runner statuses onto the record and keeps only valid error details', () => {
    expect(runEndFields('ok', null)).toEqual({ status: 'ok' })
    expect(runEndFields('input-timeout', null)).toEqual({ status: 'timeout' })
    expect(runEndFields('output-limit', null)).toEqual({ status: 'error', errorType: 'Too much output' })
    expect(runEndFields('error', { type: 'ZeroDivisionError', message: 'x', file: 'main.py', line: 3, traceback: null }))
      .toEqual({ status: 'error', errorType: 'ZeroDivisionError', errorLine: 3, errorFile: 'main.py' })
    expect(runEndFields('error', { type: 'E', message: '', file: '../etc/passwd', line: -1, traceback: null })).toEqual({ status: 'error', errorType: 'E' })
    // Every combination is a well-formed run.end event.
    for (const s of ['ok', 'error', 'stopped', 'timeout', 'input-timeout', 'output-limit', 'crashed'] as const) {
      expect(eventProblem({ type: 'run.end', seq: 1, ts: 1, runId: 'r', ms: 5, ...runEndFields(s, null) })).toBeNull()
    }
  })

  it('says how a run ended in plain words', () => {
    expect(endWords('ok', 10, null, 340)).toBe('Finished in 340 ms.')
    expect(endWords('ok', 10, null, null)).toBe('Finished.')
    expect(endWords('timeout', 8, null, 8000)).toBe('Stopped after 8 s, the time limit for a run.')
    expect(endWords('error', 10, { type: 'NameError', message: '', file: 'main.py', line: 4, traceback: null }, 1)).toBe('Ended with NameError on line 4 of main.py.')
  })

  it('compares test output without trailing spaces, line endings or final blank lines', () => {
    expect(outputMatches('Hello\nWorld\n', 'Hello  \r\nWorld\n\n')).toBe(true)
    expect(outputMatches('Hello', 'hello')).toBe(false)
    expect(outputMatches('a\n\nb', 'a\nb')).toBe(false)
    expect(normalizeOutput('x \t\n')).toBe('x')
    expect(testRunStatus(['ok', 'error'], false)).toBe('error')
    expect(testRunStatus(['ok', 'input-timeout'], false)).toBe('timeout')
    expect(testRunStatus(['ok'], true)).toBe('stopped')
  })
})

describe('files a program wrote', () => {
  const ws = { 'main.py': 'print(1)\n', 'data.txt': 'old\n', 'notes.txt': 'n\n' }
  it('takes in new and changed text files, never overwrites program files or applies deletions', () => {
    const plan = planWrittenFiles([
      { path: 'out/result.txt', encoding: 'utf-8', content: '42\n', truncated: false },
      { path: 'data.txt', encoding: 'utf-8', content: 'new\n', truncated: false },
      { path: 'main.py', encoding: 'utf-8', content: '', truncated: false },
      { path: 'notes.txt', encoding: 'utf-8', content: 'x', truncated: false },
      { path: 'pic.png', encoding: 'base64', content: 'AAAA', truncated: false },
      { path: 'big.txt', encoding: 'utf-8', content: 'y', truncated: true },
      { path: '.vscode/settings.json', encoding: 'utf-8', content: '{}', truncated: false },
    ], ['data.txt'], ws, (p) => p === 'notes.txt')
    expect(plan.write).toEqual([
      { path: 'out/result.txt', text: '42\n', exists: false },
      { path: 'data.txt', text: 'new\n', exists: true },
    ])
    expect(plan.skipped.map((s) => s.path)).toEqual(['main.py', 'notes.txt', 'pic.png', 'big.txt', '.vscode/settings.json', 'data.txt'])
  })

  it('stops at the workspace file limit', () => {
    const full = Object.fromEntries(Array.from({ length: LIMITS.files }, (_, i) => [`f${i}.txt`, '']))
    const plan = planWrittenFiles([{ path: 'one-more.txt', encoding: 'utf-8', content: 'x', truncated: false }], [], full, () => false)
    expect(plan.write).toHaveLength(0)
  })
})

describe('run upload', () => {
  const base = { kind: 'program' as const, status: 'ok', stdin: 'Ada', error: null, tests: [], files: null, detail: null }

  it('is read back by the record page as written', () => {
    const up = buildRunUpload({
      ...base, status: 'error',
      stdout: { head: 'Name: ', tail: '', truncated: false, bytes: 6 },
      stderr: { head: 'Traceback…\nNameError: x\n', tail: '', truncated: false, bytes: 24 },
      error: { type: 'NameError', message: 'x', file: 'main.py', line: 2, traceback: null },
      tests: [{ name: 't', passed: false, stdin: '1\n', expected: '2', actual: '3', note: null }],
      files: { kept: ['out.txt'], skipped: [{ path: 'main.py', reason: 'a program file' }] },
    })
    const view = readRunOutput(JSON.parse(JSON.stringify(up)))!
    expect(view.stdin).toBe('Ada')
    expect(view.stdout?.text).toBe('Name: ')
    expect(view.stderr?.text).toContain('NameError')
    expect(view.error).toMatchObject({ type: 'NameError', line: 2, file: 'main.py' })
    expect(view.tests[0]).toMatchObject({ name: 't', passed: false, expected: '2', actual: '3' })
    expect(view.files).toEqual({ kept: ['out.txt'], skipped: [{ path: 'main.py', reason: 'a program file' }] })
  })

  it('keeps start and end of a long stream and always fits the server limit', () => {
    const huge = '\u0001'.repeat(200_000) // every character escapes to six in JSON
    const up = buildRunUpload({ ...base, stdin: huge, stdout: { head: huge, tail: 'END', truncated: true, bytes: 30_000_000 }, stderr: { head: huge, tail: '', truncated: false, bytes: 200_000 } })
    expect(JSON.stringify(up).length).toBeLessThanOrEqual(RUN_UPLOAD_MAX_JSON)
    const plain = buildRunUpload({ ...base, stdout: { head: 'a'.repeat(300_000), tail: 'the end', truncated: true, bytes: 9e6 }, stderr: null })
    expect(plain.stdout?.truncated).toBe(true)
    expect(plain.stdout?.tail.endsWith('the end')).toBe(true)
    expect(JSON.stringify(plain).length).toBeLessThanOrEqual(RUN_UPLOAD_MAX_JSON)
  })

  it('never splits an emoji when cutting', () => {
    const up = buildRunUpload({ ...base, stdout: { head: '😀'.repeat(100_000), tail: '', truncated: false, bytes: 400_000 }, stderr: null })
    const head = up.stdout!.head
    expect(head.length % 2).toBe(0)
    expect(/[\uD800-\uDBFF]$/.test(head)).toBe(false)
  })
})

/* ── delivering an earlier page load's work ── */

const edit = (seq: number, t: string, o = 0): CodeEvent => ({ type: 'edit', seq, ts: seq, file: 'main.py', changes: [{ o, r: '', t }], cause: { kind: 'type' } })

class FakeServer {
  lastSeq = 0
  writer = 'w1'
  runs: RunOutput[] = []
  down = false
  bodies: IngestBody[] = []
  async send(body: IngestBody): Promise<IngestReply> {
    this.bodies.push(body)
    if (this.down) throw new Error('offline')
    if (body.writer !== this.writer) return { status: 409, body: { code: 'writer_superseded' } }
    for (const e of body.events) {
      if (e.seq <= this.lastSeq) continue
      if (e.seq !== this.lastSeq + 1) return { status: 409, body: { code: 'gap', lastSeq: this.lastSeq } }
      this.lastSeq = e.seq
    }
    this.runs.push(...(body.runs ?? []))
    return { status: 200, body: { lastSeq: this.lastSeq } }
  }
}

function memStore() {
  const s = {
    events: [] as CodeEvent[],
    runs: [] as RunOutput[],
    cleared: false,
    put: async (evs: CodeEvent[]) => { s.events.push(...evs) },
    dropThrough: async (seq: number) => { s.events = s.events.filter((e) => e.seq > seq) },
    putRuns: async (r: RunOutput[]) => { s.runs = [...r] },
    clear: async () => { s.events = []; s.runs = []; s.cleared = true },
  }
  return s
}

describe('delivering unsent work before claiming', () => {
  it('sends stored events and run output under the writer they were made with', async () => {
    const server = new FakeServer()
    server.lastSeq = 2
    const store = memStore()
    store.events = [edit(1, 'a'), edit(2, 'b'), edit(3, 'c'), edit(4, 'd')]
    const r = await drainStored({
      stored: { events: store.events, writer: 'w1', runs: [{ runId: 'r1', output: { v: 1 } }] },
      serverLastSeq: 2, transport: server, store,
    })
    expect(r).toEqual({ outcome: 'delivered', count: 2, dropped: 0 })
    expect(server.lastSeq).toBe(4)
    expect(server.runs.map((x) => x.runId)).toEqual(['r1'])
    expect(store.events).toEqual([])
    expect(store.runs).toEqual([])
  })

  it('delivers run output alone', async () => {
    const server = new FakeServer()
    const store = memStore()
    const r = await drainStored({ stored: { events: [], writer: 'w1', runs: [{ runId: 'r9', output: { v: 1 } }] }, serverLastSeq: 0, transport: server, store })
    expect(r).toEqual({ outcome: 'none' })
    expect(server.runs.map((x) => x.runId)).toEqual(['r9'])
  })

  it('drops them, and says how many, when the attempt was continued elsewhere since', async () => {
    const server = new FakeServer()
    server.writer = 'w2'
    const store = memStore()
    store.events = [edit(1, 'a')]
    const r = await drainStored({ stored: { events: store.events, writer: 'w1' }, serverLastSeq: 0, transport: server, store })
    expect(r).toMatchObject({ outcome: 'discarded', count: 1, why: 'elsewhere' })
    expect(store.cleared).toBe(true)
    expect(server.lastSeq).toBe(0)
  })

  it('delivers the part that continues where the server stopped and counts the rest', async () => {
    const server = new FakeServer()
    const store = memStore()
    store.events = [edit(1, 'a'), edit(2, 'b'), edit(4, 'd')]
    const r = await drainStored({ stored: { events: store.events, writer: 'w1' }, serverLastSeq: 0, transport: server, store })
    expect(r).toEqual({ outcome: 'delivered', count: 2, dropped: 1 })
    expect(server.lastSeq).toBe(2)
    expect(store.events).toEqual([])
  })

  it('reports the time as over when the server refuses for that', async () => {
    const store = memStore()
    const transport = { send: async (): Promise<IngestReply> => ({ status: 403, body: { code: 'deadline_passed' } }) }
    const r = await drainStored({ stored: { events: [edit(1, 'a')], writer: 'w1' }, serverLastSeq: 0, transport, store })
    expect(r).toMatchObject({ outcome: 'closed', count: 1 })
  })

  it('does not send events that do not continue where the server stopped', async () => {
    const server = new FakeServer()
    const store = memStore()
    const r = await drainStored({ stored: { events: [edit(3, 'x')], writer: 'w1' }, serverLastSeq: 1, transport: server, store })
    expect(r).toMatchObject({ outcome: 'discarded', count: 1, why: 'gap' })
    expect(server.bodies).toHaveLength(0)
  })

  it('keeps trying while offline and finishes once the server is back', async () => {
    const server = new FakeServer()
    server.down = true
    const store = memStore()
    store.events = [edit(1, 'a')]
    const waits: string[] = []
    const done = drainStored({ stored: { events: store.events, writer: 'w1' }, serverLastSeq: 0, transport: server, store, onWaiting: (s) => waits.push(s) })
    await new Promise((r) => setTimeout(r, 50))
    expect(waits).toContain('offline')
    server.down = false
    expect(await done).toEqual({ outcome: 'delivered', count: 1, dropped: 0 })
  }, 10_000)
})

describe('recorder keeps run output until the server has it', () => {
  it('flush waits for queued run output too, beyond one request of five', async () => {
    const server = new FakeServer()
    server.down = true
    const store = memStore()
    const rec = new Recorder({ writer: 'w1', lastSeq: 0, transport: server, store, idleMs: 0 })
    for (let i = 0; i < 7; i++) rec.attachRun({ runId: `r${i}`, output: { v: 1 } })
    await new Promise((r) => setTimeout(r, 20))
    server.down = false
    expect(await rec.flush()).toBe(true)
    expect(server.runs).toHaveLength(7)
    expect(rec.unsentRuns).toBe(0)
    rec.dispose()
  })

  it('a disposed recorder takes nothing more and sends nothing more', async () => {
    const server = new FakeServer()
    const store = memStore()
    const rec = new Recorder({ writer: 'w1', lastSeq: 0, transport: server, store, idleMs: 0 })
    rec.dispose()
    expect(rec.append({ type: 'attention', ts: 1, state: 'blur' })).toBe(0)
    await new Promise((r) => setTimeout(r, 20))
    expect(server.bodies).toHaveLength(0)
  })

  it('stores pending run output and forgets it once acknowledged', async () => {
    const server = new FakeServer()
    server.down = true
    const store = memStore()
    const rec = new Recorder({ writer: 'w1', lastSeq: 0, transport: server, store, idleMs: 0 })
    rec.append({ type: 'run', ts: 1, runId: 'r1', language: 'python', entry: 'main.py' })
    rec.attachRun({ runId: 'r1', output: { v: 1 } })
    await new Promise((r) => setTimeout(r, 30))
    expect(store.runs.map((r) => r.runId)).toEqual(['r1'])
    expect(rec.unsentRuns).toBe(1)
    server.down = false
    expect(await rec.flush()).toBe(true)
    await new Promise((r) => setTimeout(r, 10))
    expect(rec.unsentRuns).toBe(0)
    expect(store.runs).toEqual([])
    rec.dispose()
  })
})

describe('telling the student when work is not reaching the server', () => {
  const since = Date.UTC(2026, 10, 18, 15, 0, 0)
  it('says nothing for the first minute, then says since when, why, and what to do', () => {
    expect(unsavedNotice(null, null, since, true)).toBeNull()
    expect(unsavedNotice(since, { status: 503, attempts: 3 }, since + UNSAVED_WARN_MS - 1, true)).toBeNull()
    const said = unsavedNotice(since, { status: 503, attempts: 3 }, since + UNSAVED_WARN_MS, true)!
    expect(said).toMatch(/^Your work since .+ has not reached the server: the server answered with an error \(503\), after 3 tries\. It is kept on this computer and the workspace keeps trying\. Keep this tab open, and download a copy/)
    expect(unsavedNotice(since, { status: null, attempts: 1 }, since + 5 * UNSAVED_WARN_MS, false)).toMatch(/the server cannot be reached\. This browser is not keeping a copy, so keep this tab open until it says Saved/)
    expect(unsavedNotice(since, { status: 429, attempts: 2 }, since + UNSAVED_WARN_MS, true)).toMatch(/the server is busy/)
  })
})

/* ── Round 4 review: events recorded during a submit, and signing out with unsent work ── */

describe('events recorded while a submit is under way', () => {
  type Ev = { type: string; n: number }
  const ev = (type: string, n: number): Ev => ({ type, n })

  it('holds only events that are not work; a file change goes at once, after what was held, in order', () => {
    const hold = new SubmitHold<Ev>()
    expect(hold.pass(ev('attention', 0))).toEqual([ev('attention', 0)])
    hold.start()
    expect(hold.pass(ev('attention', 1))).toEqual([])
    expect(hold.pass(ev('active', 2))).toEqual([])
    expect(hold.pass(ev('meta', 3))).toEqual([])
    // An open editor reloading a program's write just after the runs stopped.
    expect(hold.pass(ev('edit', 4))).toEqual([ev('attention', 1), ev('active', 2), ev('meta', 3), ev('edit', 4)])
    for (const type of ['file.create', 'file.delete', 'file.rename', 'paste', 'copy', 'run', 'run.end', 'note']) {
      expect(hold.pass(ev(type, 5)), type).toEqual([ev(type, 5)])
    }
    expect(hold.holding).toBe(true)
    expect(hold.pass(ev('attention', 6))).toEqual([])
    // Back to work: what was held is recorded.
    expect(hold.release()).toEqual([ev('attention', 6)])
    expect(hold.holding).toBe(false)
    hold.start()
    hold.pass(ev('attention', 7))
    // Sealed: what was held is dropped.
    hold.drop()
    expect(hold.release()).toEqual([])
  })

  /** A server that seals at `sealAt`: later events are refused as sealed (and counted, see noteRefused). */
  class SealingServer extends FakeServer {
    sealAt = Infinity
    refused: number[] = []
    override async send(body: IngestBody): Promise<IngestReply> {
      if (!this.down && body.events.some((e) => e.seq > this.sealAt)) {
        this.bodies.push(body)
        this.refused.push(...body.events.map((e) => e.seq))
        return { status: 409, body: { code: 'sealed' } }
      }
      return super.send(body)
    }
  }

  it('after the seal, a file change made after the submit reaches the server, which notes it; the page may then forget it', async () => {
    const server = new SealingServer()
    const store = memStore()
    const rec = new Recorder({ writer: 'w1', lastSeq: 0, transport: server, store, idleMs: 60_000 })
    rec.append(edit(1, 'a'))
    expect(await rec.flush()).toBe(true)
    server.sealAt = 1
    // Recorded after the submit named seq 1, not yet sent.
    rec.append({ type: 'edit', ts: 2, file: 'main.py', changes: [{ o: 1, r: '', t: 'b' }], cause: { kind: 'program' } } as never)
    expect(await deliverAfterSeal(rec)).toBe(true)
    expect(server.refused).toEqual([2])
    rec.dispose()
  })

  it('kept when the server cannot be reached, so a later visit sends it', async () => {
    const server = new SealingServer()
    const store = memStore()
    const rec = new Recorder({ writer: 'w1', lastSeq: 0, transport: server, store, idleMs: 60_000 })
    rec.append(edit(1, 'a'))
    await rec.flush()
    server.down = true
    rec.append(edit(2, 'b', 1))
    expect(await deliverAfterSeal(rec, 200)).toBe(false)
    rec.dispose()
    await rec.whenStored()
    expect(store.events.map((e) => e.seq)).toEqual([2])
  })

  it('nothing left over: nothing to send', async () => {
    const server = new SealingServer()
    const rec = new Recorder({ writer: 'w1', lastSeq: 0, transport: server, store: memStore(), idleMs: 0 })
    expect(await deliverAfterSeal(rec)).toBe(true)
    expect(server.bodies).toEqual([])
    rec.dispose()
  })
})

describe('signing out of a browser that holds work the server never took', () => {
  it('clears when there is nothing, or the attempt is sealed; keeps it for an account; asks first for a typed name', () => {
    expect(signOutPlan({ unsent: 0, sealed: false, linkIdentity: true })).toBe('clear')
    expect(signOutPlan({ unsent: 3, sealed: true, linkIdentity: false })).toBe('clear')
    expect(signOutPlan({ unsent: 3, sealed: true, linkIdentity: true })).toBe('clear')
    expect(signOutPlan({ unsent: 3, sealed: false, linkIdentity: false })).toBe('keep')
    expect(signOutPlan({ unsent: 3, sealed: false, linkIdentity: true })).toBe('ask')
  })
})

/* ── Submitting against the clock (round 8: the time limit passing while a submit is under way) ── */

describe('a submit and the time limit', () => {
  /**
   * The server as the workspace meets it (server/routes/code.ts submit), on a clock the test moves:
   * each request is judged at its own arrival; copies of one attempt are handled in the order they
   * arrived (a copy waiting its turn holds the ones after it); the submit grace is two minutes;
   * an automatic submit more than 5 s early is refused `not_due`.
   */
  class Server {
    now = 0
    deadline = 60_000
    lastSeq = 0
    sealed: { at: number; auto: boolean } | null = null
    requests: Array<{ auto: boolean; at: number }> = []
    /** Copies whose turn the test holds: handled in order once let go. */
    private turn: Promise<void> = Promise.resolve()
    judge(body: { lastSeq: number; auto: boolean }, arrived: number): NonNullable<SubmitAnswer> {
      if (this.sealed) return { status: 200, body: { already: true } }
      if (body.lastSeq !== this.lastSeq) return { status: 409, body: { code: 'unsent' } }
      if (arrived - this.deadline > 120_000) return { status: 403, body: { code: 'deadline_passed' } }
      if (body.auto && this.deadline > arrived + 5_000) return { status: 409, body: { code: 'not_due', serverNow: arrived, endsAt: null } }
      this.sealed = { at: arrived, auto: body.auto }
      return { status: 200, body: { already: false } }
    }
    /** A request reaching the server now. `wait`: its turn comes when this resolves. */
    receive(body: { lastSeq: number; auto: boolean }, wait?: Promise<void>): Promise<NonNullable<SubmitAnswer>> {
      const arrived = this.now
      this.requests.push({ auto: body.auto, at: arrived })
      const mine = this.turn.then(() => wait).then(() => this.judge(body, arrived))
      this.turn = mine.then(() => undefined)
      return mine
    }
  }

  type Net = 'ok' | 'down' | { hold: Promise<void>; answer?: 'lost' | Promise<void> }
  /**
   * The workspace's submit and countdown, as session.ts runs them: one submit at a time
   * (runSubmit); the countdown reaching zero during the student's own submit starts nothing
   * beside it; held events stay held while "Not submitted yet" is shown.
   */
  function workspace(server: Server, opts: { lastSeq?: number } = {}) {
    const w = {
      lastSeq: opts.lastSeq ?? 0,
      submitting: false,
      submitted: false,
      timeUpStarted: false,
      net: 'ok' as Net,
      hold: new SubmitHold<{ type: string }>(),
      ends: [] as SubmitEnd[],
      shown: [] as string[],
    }
    const flush = async () => {
      if (w.net === 'down') return false
      server.lastSeq = w.lastSeq
      return true
    }
    const send = async (auto: boolean): Promise<SubmitAnswer> => {
      const net = w.net
      if (net === 'down') return null
      if (net === 'ok') return server.receive({ lastSeq: w.lastSeq, auto })
      const reply = server.receive({ lastSeq: w.lastSeq, auto }, net.hold)
      if (net.answer === 'lost') { await reply.catch(() => undefined); return null }
      if (net.answer) { await net.answer; return null } // the 25 s timeout: the page stops listening
      return reply
    }
    const doSubmit = async (auto: boolean) => {
      if (w.submitting || w.submitted) return
      w.submitting = true
      w.hold.start()
      const end = await runSubmit(auto, {
        flush, stopped: () => false, send, timeIsUp: () => w.timeUpStarted,
        retryLater: async () => { await new Promise((r) => setTimeout(r, 1)) },
      })
      w.ends.push(end)
      w.submitting = false
      if (end.kind === 'sealed') {
        w.submitted = true
        w.hold.drop()
        w.shown.push(end.auto && !end.already ? 'Time is up, so your work was submitted.' : 'Your work is in.')
      } else if (end.kind === 'not-due') {
        w.timeUpStarted = false
        w.lastSeq += w.hold.release().length
        w.shown.push('Time is not up yet. Keep working.')
      } else if (end.kind === 'not-submitted') {
        w.shown.push('Not submitted yet')
      }
    }
    const timeUp = async () => {
      if (w.timeUpStarted || w.submitted) return
      w.timeUpStarted = true
      if (w.submitting) return
      await doSubmit(true)
    }
    /** Recorded events go to the server at once (the recorder sends them) unless it cannot be reached. */
    const record = (n: number) => { w.lastSeq += n; if (w.net !== 'down') server.lastSeq = w.lastSeq }
    /** The window losing focus (not work): held while a submit is under way. */
    const blur = () => record(w.hold.pass({ type: 'attention' }).length)
    const keepWorking = () => record(w.hold.release().length)
    return { w, doSubmit, timeUp, blur, keepWorking }
  }
  const gate = () => {
    let open!: () => void
    const shut = new Promise<void>((r) => { open = r })
    return { shut, open }
  }
  const tick = () => new Promise((r) => setTimeout(r, 5))

  it('the limit passes while the student\'s submit waits for its answer: nothing is started beside it; sealed as the student\'s, on time', async () => {
    const server = new Server()
    const ws = workspace(server, { lastSeq: 40 })
    server.now = 55_000
    const answer = gate()
    ws.w.net = { hold: answer.shut }
    const submitting = ws.doSubmit(false)
    await tick()
    ws.blur() // the window loses focus as the cover opens: held
    server.now = 60_500
    await ws.timeUp()
    server.now = 75_000
    answer.open()
    await submitting
    expect(server.requests).toEqual([{ auto: false, at: 55_000 }])
    expect(server.sealed).toEqual({ at: 55_000, auto: false })
    expect(ws.w.shown).toEqual(['Your work is in.'])
    expect(ws.w.shown).not.toContain('Time is not up yet. Keep working.')
  })

  it('the student\'s submit fails after the limit: it goes on as the automatic submit, and an earlier copy the server took still decides', async () => {
    // The request reached the server and sealed; only its answer was lost.
    const server = new Server()
    const ws = workspace(server, { lastSeq: 40 })
    server.now = 58_000
    const answer = gate()
    ws.w.net = { hold: answer.shut, answer: 'lost' }
    const submitting = ws.doSubmit(false)
    await tick()
    server.now = 60_200
    await ws.timeUp()
    ws.w.net = 'ok'
    answer.open()
    server.now = 61_000
    await submitting
    expect(server.requests.map((r) => r.auto)).toEqual([false, true])
    expect(server.sealed).toEqual({ at: 58_000, auto: false })
    expect(ws.w.shown).toEqual(['Your work is in.'])
    // It never reached the server: the automatic submit, after the limit, is what seals.
    const s2 = new Server()
    const ws2 = workspace(s2, { lastSeq: 40 })
    s2.now = 58_000
    ws2.w.net = 'down'
    const p = ws2.doSubmit(false)
    await tick()
    // Failed before the limit: the student is told, and what is held stays held.
    await p
    expect(ws2.w.shown).toEqual(['Not submitted yet'])
    s2.now = 60_100
    ws2.w.net = 'ok'
    await ws2.timeUp()
    expect(s2.sealed).toEqual({ at: 60_100, auto: true })
    expect(ws2.w.shown.at(-1)).toBe('Time is up, so your work was submitted.')
  })

  it('the 25 s timeout before the limit, the copy still waiting at the server: held events stay held, the copy seals on time, the automatic submit is told `already`', async () => {
    const server = new Server()
    const ws = workspace(server, { lastSeq: 40 })
    server.now = 20_000
    const turn = gate()
    const timeout = gate()
    ws.w.net = { hold: turn.shut, answer: timeout.shut }
    const submitting = ws.doSubmit(false)
    await tick()
    ws.blur()
    server.now = 45_000
    timeout.open()
    await submitting
    expect(ws.w.shown).toEqual(['Not submitted yet'])
    // The blur is still held: sending it would leave the waiting copy behind the record (`unsent`).
    expect(ws.w.lastSeq).toBe(40)
    expect(ws.w.hold.holding).toBe(true)
    // The limit: the automatic submit goes after the waiting copy.
    ws.w.net = 'ok'
    server.now = 60_300
    const auto = ws.timeUp()
    await tick()
    turn.open()
    await auto
    expect(server.requests).toEqual([{ auto: false, at: 20_000 }, { auto: true, at: 60_300 }])
    expect(server.sealed).toEqual({ at: 20_000, auto: false })
    expect(ws.w.shown.at(-1)).toBe('Your work is in.')
  })

  it('the 25 s timeout, then Keep working: a held event is recorded and the waiting copy no longer covers the record; with nothing held, that copy still seals at its turn', async () => {
    const server = new Server()
    const ws = workspace(server, { lastSeq: 40 })
    server.now = 20_000
    const turn = gate()
    const timeout = gate()
    ws.w.net = { hold: turn.shut, answer: timeout.shut }
    const submitting = ws.doSubmit(false)
    await tick()
    ws.blur()
    timeout.open()
    await submitting
    ws.keepWorking()
    expect(ws.w.lastSeq).toBe(41)
    ws.w.net = 'ok'
    turn.open()
    await tick()
    expect(server.sealed).toBeNull()
    // Nothing held: the copy the page gave up on still matches the record when its turn comes, and
    // seals it (as made when it arrived). What the student types after that is refused as sealed.
    // Not changed here: the server cannot tell an abandoned copy from one still wanted.
    const s2 = new Server()
    const ws2 = workspace(s2, { lastSeq: 40 })
    s2.now = 20_000
    const turn2 = gate()
    const timeout2 = gate()
    ws2.w.net = { hold: turn2.shut, answer: timeout2.shut }
    const p2 = ws2.doSubmit(false)
    await tick()
    timeout2.open()
    await p2
    ws2.keepWorking()
    turn2.open()
    await tick()
    expect(s2.sealed).toEqual({ at: 20_000, auto: false })
  })

  it('work still on its way when the limit passes (`unsent`): the submit goes on as the automatic one and nothing typed is lost', async () => {
    const server = new Server()
    const ws = workspace(server, { lastSeq: 40 })
    server.now = 59_000
    const turn = gate()
    ws.w.net = { hold: turn.shut }
    const submitting = ws.doSubmit(false)
    await tick()
    // A file change lands at the server before the copy's turn (an editor reloading a program's write).
    server.lastSeq = 41
    ws.w.lastSeq = 41
    server.now = 60_100
    await ws.timeUp()
    ws.w.net = 'ok'
    server.now = 60_400
    turn.open()
    await submitting
    expect(server.requests.map((r) => r.auto)).toEqual([false, true])
    expect(server.sealed).toEqual({ at: 60_400, auto: true })
    expect(server.lastSeq).toBe(41)
  })

  it('offline at the limit: the automatic submit keeps trying, and is taken within the grace; past it the server seals by itself', async () => {
    const server = new Server()
    const ws = workspace(server, { lastSeq: 40 })
    ws.w.lastSeq = 42 // two edits made before the limit, not sent yet
    ws.w.net = 'down'
    server.now = 60_000
    const auto = ws.timeUp()
    await tick()
    expect(server.requests).toEqual([])
    server.now = 150_000
    ws.w.net = 'ok'
    await auto
    expect(server.lastSeq).toBe(42)
    expect(server.sealed).toEqual({ at: 150_000, auto: true })
    // Back after the grace: refused, and the page says the server will seal what it holds.
    const s2 = new Server()
    const ws2 = workspace(s2, { lastSeq: 40 })
    s2.now = 300_000
    await ws2.timeUp()
    expect(ws2.w.ends.at(-1)).toEqual({ kind: 'closed' })
    expect(s2.lastSeq).toBe(40)
  })

  it('a tab hidden at the limit (its countdown late by a minute): the automatic submit is taken within the grace', async () => {
    const server = new Server()
    const ws = workspace(server, { lastSeq: 40 })
    server.now = 60_000 + 61_000
    await ws.timeUp()
    expect(server.sealed).toEqual({ at: 121_000, auto: true })
  })

  it('this computer\'s clock ahead: the student\'s submit fails after the countdown, the automatic one is refused as early, and the student goes back to work', async () => {
    const server = new Server()
    const ws = workspace(server, { lastSeq: 40 })
    server.now = 30_000
    const answer = gate()
    ws.w.net = { hold: answer.shut, answer: 'lost' }
    // This one never reached the server.
    ws.w.net = 'down'
    const submitting = ws.doSubmit(false)
    ws.w.net = 'ok'
    await ws.timeUp() // the page's countdown, 30 s early
    await submitting
    // Down at the moment of sending: becomes automatic, then is refused as early.
    expect(ws.w.ends.at(-1)?.kind).toBe('not-due')
    expect(ws.w.shown.at(-1)).toBe('Time is not up yet. Keep working.')
    expect(ws.w.timeUpStarted).toBe(false)
    expect(server.sealed).toBeNull()
  })

  it('another tab took the attempt over during the submit: it ends there, nothing is retried', async () => {
    const steps = (reply: SubmitAnswer, stopped = false) => ({
      flush: async () => !stopped, stopped: () => stopped, send: async () => reply, timeIsUp: () => true,
      retryLater: async () => { throw new Error('no retry') },
    })
    expect(await runSubmit(false, steps({ status: 409, body: { code: 'writer_superseded' } }))).toEqual({ kind: 'superseded' })
    expect(await runSubmit(false, steps(null, true))).toEqual({ kind: 'stopped' })
    expect(await runSubmit(true, steps({ status: 409, body: { code: 'sealed' } }))).toEqual({ kind: 'sealed-before' })
    expect(await runSubmit(true, steps({ status: 401, body: null }))).toEqual({ kind: 'signed-out' })
  })
})
