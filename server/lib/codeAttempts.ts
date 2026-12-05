/**
 * Database side of coding attempts: loading events, sealing, live roster
 * summaries and the deadline sweep. Batch checking itself is in codeBatch.ts.
 */
import { createHash } from 'node:crypto'
import { and, asc, eq, gt, isNull, lt, or, sql } from 'drizzle-orm'
import { db, schema } from '../db/client'
import type { CodeTest } from '../db/schema'
import type { CodeEvent, FileMap } from '../../src/lib/code/protocol'
import { SummaryBuilder, boundTestClaims, type AttemptSummary, type LateArrival, type LateArrivals, type SummaryBasis } from '../../src/lib/code/summary'
import { NoteCheckMeter, noteCheckCounts, noteCheckSteps, type NoteCheckResult } from '../../src/lib/code/recordChecks'
import { OUTPUT_NOT_KEPT, cleanRunUpload } from '../../src/lib/code/runUpload'
import { DEADLINE_INGEST_GRACE_MS, LATE_WRITE_GRACE_MS } from './assignmentGate'
import { log } from './log'
import { rowToEvent } from './codeBatch'
import { WarmQueue } from './warmQueue'

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]
type Executor = Tx | typeof db

/**
 * Attempts staff deleted lately (forgetCodeAttempts), so that a roster or record request that read
 * one just before the delete committed cannot put it back into a cache below when it finishes.
 * Kept for DELETED_HOLD_MS (far longer than any one request), and at most DELETED_HOLD_MAX ids.
 */
const recentlyDeleted = new Map<string, number>()
const DELETED_HOLD_MS = 30 * 60_000
const DELETED_HOLD_MAX = 100_000
function wasDeleted(id: string): boolean {
  const at = recentlyDeleted.get(id)
  if (at === undefined) return false
  if (Date.now() - at < DELETED_HOLD_MS) return true
  recentlyDeleted.delete(id)
  return false
}

export async function loadEvents(executor: Executor, attemptId: string, afterSeq = 0): Promise<CodeEvent[]> {
  const rows = await executor
    .select({ seq: schema.codeEvents.seq, ts: schema.codeEvents.ts, type: schema.codeEvents.type, data: schema.codeEvents.data })
    .from(schema.codeEvents)
    .where(afterSeq > 0 ? and(eq(schema.codeEvents.attemptId, attemptId), gt(schema.codeEvents.seq, afterSeq)) : eq(schema.codeEvents.attemptId, attemptId))
    .orderBy(asc(schema.codeEvents.seq))
  return rows.map(rowToEvent)
}

/* ─────────────────────── late arrivals (server time) ─────────────────────── */

/**
 * For each attempt, the events the server received after the attempt's own
 * deadline and after the assignment's close (`lockAt`), by `received_at`.
 * Ingest keeps accepting events for a grace period after both (a laptop that
 * was closed at the bell delivers its queue late), so this is how a record
 * says which events arrived after time was up. Only attempts whose deadline
 * or close has passed are scanned.
 */
export async function lateArrivals(
  executor: Executor,
  attempts: ReadonlyArray<{ id: string; deadlineAt: Date | null }>,
  lockAt: Date | null,
): Promise<Map<string, LateArrivals>> {
  const out = new Map<string, LateArrivals>()
  const now = Date.now()
  const lockPassed = !!lockAt && lockAt.getTime() < now
  const due = attempts.filter((a) => lockPassed || (a.deadlineAt && a.deadlineAt.getTime() < now))
  for (const a of attempts) out.set(a.id, { afterDeadline: null, afterClose: null })
  if (due.length === 0) return out
  const lock = lockPassed ? lockAt!.toISOString() : null
  const ids = due.map((a) => a.id)
  const result = await executor.execute(sql`
    select e.attempt_id as id,
      count(*) filter (where e.received_at > a.deadline_at)::int as dn,
      min(e.seq) filter (where e.received_at > a.deadline_at) as dseq,
      min(e.received_at) filter (where e.received_at > a.deadline_at) as dat,
      count(*) filter (where e.received_at > ${lock}::timestamptz)::int as ln,
      min(e.seq) filter (where e.received_at > ${lock}::timestamptz) as lseq,
      min(e.received_at) filter (where e.received_at > ${lock}::timestamptz) as lat
    from ${schema.codeEvents} e
    join ${schema.codeAttempts} a on a.id = e.attempt_id
    where e.attempt_id in ${ids}
      and (e.received_at > a.deadline_at or e.received_at > ${lock}::timestamptz)
    group by e.attempt_id`)
  const rows = (result as unknown as { rows: Array<Record<string, unknown>> }).rows
  const iso = (v: unknown) => new Date(v as string | Date).toISOString()
  const deadlines = new Map(due.map((a) => [a.id, a.deadlineAt]))
  for (const r of rows) {
    const id = String(r.id)
    const d = deadlines.get(id)
    const afterDeadline: LateArrival | null = Number(r.dn) > 0 && d
      ? { limit: d.toISOString(), events: Number(r.dn), firstSeq: Number(r.dseq), firstReceivedAt: iso(r.dat) }
      : null
    const afterClose: LateArrival | null = Number(r.ln) > 0 && lock
      ? { limit: lock, events: Number(r.ln), firstSeq: Number(r.lseq), firstReceivedAt: iso(r.lat) }
      : null
    out.set(id, { afterDeadline, afterClose })
  }
  return out
}

/** Tests the student is shown, counted, and the names of both kinds. */
export function testFacts(tests: readonly CodeTest[]) {
  const visible = tests.filter((t) => !t.hidden).map((t) => t.name)
  const hidden = tests.filter((t) => t.hidden).map((t) => t.name)
  return { visible, hidden, visibleCount: visible.length }
}

/** The summary as stored and served: summarize()'s numbers plus what only the server knows. */
function serverSummary(base: AttemptSummary, basis: SummaryBasis, late: LateArrivals | undefined): AttemptSummary {
  const s = boundTestClaims(base, basis.visibleTests)
  if (late && (late.afterDeadline || late.afterClose)) s.late = late
  s.basis = basis
  return s
}

const basisOf = (asOf: 'seal' | 'now', lockAt: Date | null, deadlineAt: Date | null, visibleTests: number): SummaryBasis =>
  ({ asOf, at: new Date().toISOString(), lockAt: lockAt?.toISOString() ?? null, deadlineAt: deadlineAt?.toISOString() ?? null, visibleTests })

/** What students are shown of an assignment besides the editor: its title,
 *  instructions and visible tests, as one text (see checkWorkspaceNotes). */
export function shownText(a: { title: string; instructions: string | null }, tests: readonly CodeTest[]): string {
  return [a.title, a.instructions ?? '', ...tests.filter((t) => !t.hidden).flatMap((t) => [t.name, t.stdin, t.expected])].join('\n')
}

/** Stored run output as text per run, for checkWorkspaceNotes. */
export function outputTexts(rows: ReadonlyArray<{ runId: string; output: unknown }>): Map<string, { text: string; complete: boolean }> {
  const out = new Map<string, { text: string; complete: boolean }>()
  for (const r of rows) {
    const u = cleanRunUpload(r.output)
    const parts = [u.stdout?.head, u.stdout?.tail, u.stderr?.head, u.stderr?.tail, u.error?.traceback, ...u.tests.map((t) => t.actual)]
    const complete = !u.stdout?.truncated && !u.stderr?.truncated && u.detail !== OUTPUT_NOT_KEPT
    out.set(r.runId, { text: parts.filter(Boolean).join('\n'), complete })
  }
  return out
}

/* ─────────────────────── workspace note checks ─────────────────────── */

/**
 * The server's check of the workspace's notes (checkNotes, bounded by
 * NOTE_CHECK_LIMITS), remembered per attempt for the record it was made on:
 * the last event, the run outputs held and what students are shown. GET
 * /record asks on every view and the workspace on every page load; a sealed
 * attempt keeps the result made at seal instead (sealAttempt).
 *
 * The check itself can take a second or more of work on a long record (an
 * honest one included, the first time the code runs), so it never holds the
 * server's one thread for long: it runs in steps (noteCheckSteps), and lets
 * other requests in whenever NOTE_STRETCH_MS has passed (runInStretches).
 * Views of one record share one check while it runs, and views of
 * different records take at most NOTE_VIEW_LANES turns at once, so many views
 * at once queue rather than each slowing every other request. The seal and
 * warmSummary do not queue (`lane: false`): the seal holds the attempt's row
 * lock and must not wait behind other people's views.
 */
const noteMemo = new Map<string, { key: string; value: NoteCheckResult }>()
const noteInflight = new Map<string, { key: string; promise: Promise<NoteCheckResult> }>()
export const NOTE_MEMO_ENTRIES = 500
/** Longest the note checks run before letting other requests in. */
export const NOTE_STRETCH_MS = 8
/** Record views whose note checks may run at once; more wait their turn. */
export const NOTE_VIEW_LANES = 2

const noteKey = (lastSeq: number, runs: number, reference: string) =>
  `${lastSeq}|${runs}|${createHash('sha256').update(reference).digest('base64')}`

/** For tests: what the last note checks run here measured (work, and the longest stretch without a pause, in ms),
 *  how many were made, and the most that ran at once. */
export const noteCheckStats = { lastTotal: 0, lastLongestMs: 0, lastPauses: 0, runs: 0, running: 0, maxRunning: 0 }

/**
 * Runs a stepped computation, letting other requests in (setImmediate) once
 * `stretchMs` has passed since the last time it did. Each step is bounded by
 * the computation itself (NOTE_CHECK_SLICE), so no stretch runs much past
 * `stretchMs`.
 */
export async function runInStretches<T>(
  steps: Generator<void, T, void>,
  stretchMs = NOTE_STRETCH_MS,
  pause: () => Promise<void> = () => new Promise<void>((resolve) => setImmediate(resolve)),
): Promise<{ value: T; longestMs: number }> {
  let from = performance.now()
  let longest = 0
  for (;;) {
    const r = steps.next()
    const now = performance.now()
    if (r.done) return { value: r.value, longestMs: Math.max(longest, now - from) }
    if (now - from >= stretchMs) {
      longest = Math.max(longest, now - from)
      await pause()
      from = performance.now()
    }
  }
}

let lanesBusy = 0
const laneWaiters: Array<() => void> = []
async function inViewLane<T>(work: () => Promise<T>): Promise<T> {
  while (lanesBusy >= NOTE_VIEW_LANES) await new Promise<void>((resolve) => laneWaiters.push(resolve))
  lanesBusy++
  try {
    return await work()
  } finally {
    lanesBusy--
    laneWaiters.shift()?.()
  }
}

export async function workspaceNoteChecks(
  attempt: { id: string; starter: FileMap },
  events: readonly CodeEvent[],
  runs: ReadonlyArray<{ runId: string; output: unknown }>,
  shown: { title: string; instructions: string | null; tests: readonly CodeTest[] },
  opts: { lane?: boolean; pause?: () => Promise<void> } = {},
): Promise<NoteCheckResult> {
  const reference = shownText(shown, shown.tests)
  const key = noteKey(events.length ? events[events.length - 1].seq : 0, runs.length, reference)
  const hit = noteMemo.get(attempt.id)
  if (hit && hit.key === key) {
    noteMemo.delete(attempt.id)
    if (!wasDeleted(attempt.id)) noteMemo.set(attempt.id, hit)
    return hit.value
  }
  // A view joins a check of this record already running. The seal and warmSummary do not: the
  // one running may be a view still waiting for its turn.
  const running = noteInflight.get(attempt.id)
  if (running && running.key === key && opts.lane !== false) return running.promise
  const check = async () => {
    const meter = new NoteCheckMeter()
    noteCheckStats.runs++
    noteCheckStats.maxRunning = Math.max(noteCheckStats.maxRunning, ++noteCheckStats.running)
    const { value, longestMs } = await runInStretches(noteCheckSteps(attempt.starter, events, { reference, outputs: outputTexts(runs) }, undefined, meter), NOTE_STRETCH_MS, opts.pause)
      .finally(() => { noteCheckStats.running-- })
    noteCheckStats.lastTotal = meter.total
    noteCheckStats.lastLongestMs = longestMs
    noteCheckStats.lastPauses = meter.pauses
    noteMemo.delete(attempt.id)
    if (!wasDeleted(attempt.id)) noteMemo.set(attempt.id, { key, value })
    while (noteMemo.size > NOTE_MEMO_ENTRIES) noteMemo.delete(noteMemo.keys().next().value as string)
    return value
  }
  const promise = (opts.lane === false ? check() : inViewLane(check)).finally(() => {
    if (noteInflight.get(attempt.id)?.promise === promise) noteInflight.delete(attempt.id)
  })
  noteInflight.set(attempt.id, { key, promise })
  return promise
}

/** The remembered checks for this record, if they were made on exactly it. */
function rememberedNoteChecks(attemptId: string, lastSeq: number, runs: number, reference: string): NoteCheckResult | null {
  const hit = noteMemo.get(attemptId)
  return hit && hit.key === noteKey(lastSeq, runs, reference) ? hit.value : null
}

/** A stored or live summary without the per-note checks, which only the record page needs. */
export function withoutNoteChecks<T>(summary: T): T {
  if (!summary || typeof summary !== 'object' || !('noteChecks' in summary)) return summary
  const { noteChecks: _drop, ...rest } = summary as T & { noteChecks?: unknown }
  return rest as T
}

/* ─────────────────────── live summaries for the roster ─────────────────────── */

/**
 * Summaries of attempts in progress, kept per attempt and advanced with only
 * the events that arrived since the last look. Entries are dropped least
 * recently used first, by count and by the size of the files they hold.
 */
type LiveEntry = { builder: SummaryBuilder; at: number; weight: number }
const live = new Map<string, LiveEntry>()
const inflight = new Map<string, Promise<LiveEntry | null>>()
export const LIVE_LIMITS = { entries: 500, weight: 30_000_000 }
let liveWeight = 0

function forget(id: string): void {
  const e = live.get(id)
  if (!e) return
  liveWeight -= e.weight
  live.delete(id)
}

function remember(id: string, entry: LiveEntry): void {
  forget(id)
  entry.weight = entry.builder.weight
  live.set(id, entry)
  liveWeight += entry.weight
  while (live.size > LIVE_LIMITS.entries || (liveWeight > LIVE_LIMITS.weight && live.size > 1)) {
    forget(live.keys().next().value as string)
  }
}

/** For tests: replays from the first event (in refresh, and under the seal's lock), events fed to
 *  summaries, note checks the seal had to make under its lock, and refreshes replaying at once. */
export const replayStats = { full: 0, events: 0, sealFull: 0, sealNoteChecks: 0, running: 0, maxRunning: 0 }

/** How a refresh reads the database: the pool as it is (the roster), or a warm-up's bounded reads (warmRead). */
type Reader = <T>(read: (executor: Executor) => Promise<T>) => Promise<T>
const plainRead: Reader = (read) => read(db)

/**
 * Brings one attempt's live summary up to date. Concurrent calls for the same attempt share one
 * load. `whole` is handed the event list when this call loaded the record from its first event
 * (a warm-up keeps it for its note checks rather than loading it twice); a call that joins a
 * refresh already under way gets nothing, so no list outlives the call that loaded it.
 */
function refresh(attemptId: string, opts: { read?: Reader; whole?: (events: CodeEvent[]) => void; stop?: () => boolean } = {}): Promise<LiveEntry | null> {
  const running = inflight.get(attemptId)
  if (running) return running
  const read = opts.read ?? plainRead
  const p = (async () => {
    let entry = live.get(attemptId)
    if (!entry) {
      const [attempt] = await read((ex) => ex.select({ starter: schema.codeAttempts.starter }).from(schema.codeAttempts)
        .where(eq(schema.codeAttempts.id, attemptId)).limit(1))
      if (!attempt) return null
      entry = { builder: new SummaryBuilder(attempt.starter), at: 0, weight: 0 }
      replayStats.full++
    }
    const from = entry.builder.lastSeq
    const events = await read((ex) => loadEvents(ex, attemptId, from))
    if (from === 0) opts.whole?.(events)
    replayStats.events += events.length
    replayStats.maxRunning = Math.max(replayStats.maxRunning, ++replayStats.running)
    try {
      // Fed a slice at a time, letting other requests run in between: a long
      // record takes a while to replay, and this thread serves everyone.
      let slice = performance.now()
      for (let i = 0; i < events.length; i += 200) {
        // Its warm-up gave its lane up (WARM.laneMs): it stops here. What it replayed so far is
        // kept (the summary is exact up to its own lastSeq); whoever needs more adds the rest.
        if (opts.stop?.()) break
        entry.builder.add(events.slice(i, i + 200))
        if (performance.now() - slice > 10) {
          await new Promise((r) => setImmediate(r))
          slice = performance.now()
        }
      }
    } finally {
      replayStats.running--
    }
    entry.at = Date.now()
    if (!wasDeleted(attemptId)) remember(attemptId, entry)
    return entry
  })().finally(() => inflight.delete(attemptId))
  inflight.set(attemptId, p)
  return p
}

/** Late arrivals per attempt in progress, remembered until its event count,
 *  deadline or the assignment's close changes: after a close every roster
 *  poll would otherwise scan every event of every open attempt. */
const lateMemo = new Map<string, { key: string; value: LateArrivals }>()
async function lateFor(attempts: ReadonlyArray<{ id: string; lastSeq: number; deadlineAt: Date | null }>, lockAt: Date | null) {
  const now = Date.now()
  const keyOf = (a: { lastSeq: number; deadlineAt: Date | null }) => {
    // Before a limit passes nothing can be late; the key changes the moment it does.
    const d = a.deadlineAt && a.deadlineAt.getTime() < now ? a.deadlineAt.getTime() : 0
    const l = lockAt && lockAt.getTime() < now ? lockAt.getTime() : 0
    return `${a.lastSeq}|${d}|${l}`
  }
  const out = new Map<string, LateArrivals>()
  const missing = attempts.filter((a) => {
    const hit = lateMemo.get(a.id)
    if (hit && hit.key === keyOf(a)) out.set(a.id, hit.value)
    return !out.has(a.id)
  })
  if (missing.length) {
    const fresh = await lateArrivals(db, missing, lockAt)
    for (const a of missing) {
      const value = fresh.get(a.id) ?? { afterDeadline: null, afterClose: null }
      out.set(a.id, value)
      lateMemo.delete(a.id)
      if (!wasDeleted(a.id)) lateMemo.set(a.id, { key: keyOf(a), value })
    }
    while (lateMemo.size > 5_000) lateMemo.delete(lateMemo.keys().next().value as string)
  }
  return out
}

/** Attempts waiting for a background refresh, oldest request first. One at a time. */
const backlog = new Set<string>()
let draining = false
function refreshLater(attemptId: string): void {
  if (backlog.size >= 5_000 || wasDeleted(attemptId)) return
  backlog.add(attemptId)
  if (draining) return
  draining = true
  void (async () => {
    try {
      while (backlog.size) {
        const id = backlog.values().next().value as string
        backlog.delete(id)
        // A warm-up for a seal is bringing it up to date already (and may be waiting its turn).
        if (warming.has(id)) continue
        try {
          await refresh(id)
        } catch (err) {
          log.error('code_live_summary_failed', { attempt: id, err })
        }
        // Let requests (ingest above all) run between attempts.
        await new Promise((r) => setImmediate(r))
      }
    } finally {
      draining = false
    }
  })()
}

/** Time one roster request may spend bringing summaries up to date before it answers with what it has. */
export const ROSTER_BUDGET_MS = 1_500

export type LiveSummary = {
  summary: AttemptSummary | null
  /** The summary covers events 1..asOfSeq; fewer than the attempt has when it is behind. */
  asOfSeq: number
  /** When it was brought up to asOfSeq (ISO), or null when there is none yet. */
  computedAt: string | null
  /** True while a newer summary is being worked out in the background. */
  pending: boolean
}

/**
 * Summaries for a roster's attempts in progress. Each is brought up to date
 * with the events that arrived since it was last computed; once the request
 * has spent ROSTER_BUDGET_MS, the rest answer with the summary they had (its
 * `asOfSeq` and `computedAt` say how old it is) or none, and are refreshed in
 * the background one at a time, so a large class cannot hold up ingest.
 */
export async function liveSummaries(
  attempts: ReadonlyArray<{ id: string; lastSeq: number; deadlineAt: Date | null }>,
  ctx: { lockAt: Date | null; tests: readonly CodeTest[] },
  budgetMs = ROSTER_BUDGET_MS,
): Promise<Map<string, LiveSummary>> {
  const started = Date.now()
  const out = new Map<string, LiveSummary>()
  const late = await lateFor(attempts, ctx.lockAt)
  const { visibleCount } = testFacts(ctx.tests)
  const view = (a: { id: string; deadlineAt: Date | null }, entry: LiveEntry | null | undefined, pending: boolean): LiveSummary => ({
    // Late arrivals come straight from the event table, so they are current even when the rest is behind.
    summary: entry ? serverSummary(entry.builder.result(), basisOf('now', ctx.lockAt, a.deadlineAt, visibleCount), late.get(a.id)) : null,
    asOfSeq: entry?.builder.lastSeq ?? 0,
    computedAt: entry ? new Date(entry.at).toISOString() : null,
    pending,
  })
  const stale = attempts.filter((a) => live.get(a.id)?.builder.lastSeq !== a.lastSeq)
  for (const a of attempts) if (live.get(a.id)?.builder.lastSeq === a.lastSeq) out.set(a.id, view(a, live.get(a.id), false))
  // Up to four loads at once; summarizing itself runs on this thread either way.
  let next = 0
  const worker = async () => {
    while (next < stale.length) {
      const a = stale[next++]
      // Being brought up to date for a seal, which may be waiting its turn: answered with what there is.
      if (warming.has(a.id)) {
        out.set(a.id, view(a, live.get(a.id), true))
        continue
      }
      if (Date.now() - started > budgetMs) {
        refreshLater(a.id)
        out.set(a.id, view(a, live.get(a.id), true))
        continue
      }
      try {
        const entry = await refresh(a.id)
        // Events can land while this request runs; a summary past the row's lastSeq is still current.
        out.set(a.id, view(a, entry, !!entry && entry.builder.lastSeq < a.lastSeq))
      } catch (err) {
        log.error('code_live_summary_failed', { attempt: a.id, err })
        out.set(a.id, view(a, live.get(a.id), false))
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, stale.length) }, worker))
  return out
}

/** Other in-memory notes keyed by attempt id that live outside this file (routes/code.ts), told
 *  when attempts are deleted. */
const deletedListeners: Array<(ids: readonly string[]) => void> = []
export function onCodeAttemptsDeleted(listener: (ids: readonly string[]) => void): void {
  deletedListeners.push(listener)
}

/**
 * Staff deleted these attempts (lib/dataDeletion.ts, after its transaction committed): everything
 * this process holds about them goes, at once and again when work already under way for one
 * settles. Work that read the attempt before the delete and finishes later (a roster's late
 * arrivals, a record's note checks) stores nothing either: every cache write checks
 * recentlyDeleted first.
 */
export function forgetCodeAttempts(ids: readonly string[]): void {
  const clear = (id: string) => {
    forget(id)
    noteMemo.delete(id)
    lateMemo.delete(id)
    backlog.delete(id)
    sealBackoff.delete(id)
  }
  const now = Date.now()
  for (const [id, at] of recentlyDeleted) {
    if (now - at < DELETED_HOLD_MS && recentlyDeleted.size + ids.length <= DELETED_HOLD_MAX) break
    recentlyDeleted.delete(id)
  }
  for (const id of ids) {
    recentlyDeleted.set(id, now)
    clear(id)
    const again = () => clear(id)
    inflight.get(id)?.then(again, again)
    noteInflight.get(id)?.promise.then(again, again)
    warming.get(id)?.promise.then(again, again)
  }
  for (const listener of deletedListeners) listener(ids)
}

/** For tests: whether this process holds anything about the attempt. */
export function heldAbout(id: string): string[] {
  return [
    live.has(id) && 'live', inflight.has(id) && 'inflight', noteMemo.has(id) && 'noteMemo', noteInflight.has(id) && 'noteInflight',
    lateMemo.has(id) && 'lateMemo', backlog.has(id) && 'backlog', warming.has(id) && 'warming', sealBackoff.has(id) && 'sealBackoff',
  ].filter((x): x is string => !!x)
}

/** For tests: forget every live summary. */
export function resetLiveSummaries(): void {
  recentlyDeleted.clear()
  sealBackoff.clear()
  noteMemo.clear()
  noteInflight.clear()
  live.clear()
  lateMemo.clear()
  liveWeight = 0
  backlog.clear()
}

/* ─────────────────────────────── sealing ─────────────────────────────── */

/** Warm-ups under way, one per attempt: callers for the same attempt share it. `wanted`: callers
 *  still waiting for it (waitForWarm); one whose callers all stopped waiting before its turn came
 *  does nothing when its turn comes. */
type Warming = { promise: Promise<void>; wanted: number; overran: boolean }
const warming = new Map<string, Warming>()
/**
 * Warm-ups hold no lock, so they take turns (lib/warmQueue.ts): a class submitting at the bell,
 * or one student repeating a submit, never replays more than `lanes` records at once. A record
 * with more than `longEvents` events is long, and at most `longLanes` (fewer than `lanes`) long
 * ones run at once, so the other lane only ever holds short records: a short submit waits for
 * the short ones that came before it, never for a long replay. Within each kind, first come
 * first served.
 *
 * Long or short is the event count, read before any replay; it is not a measure of time, so a
 * busy server does not make ordinary records long. (A record short by count but slow to replay
 * still takes a short lane for as long as it needs; replay cost is near linear in events.)
 *
 * Nothing waits for a warm-up for ever:
 *  - Its own reads run with a statement timeout of their own, `queryMs` (warmRead): a query that
 *    never returns ends with an error and gives its connection back. Nothing else on the pool
 *    gets that timeout.
 *  - It holds its lane at most `laneMs`, timed from the moment it gets the lane. Then the lane
 *    goes to the next one waiting, and everyone waiting for this warm-up stops waiting for it (it
 *    has ended, as far as they are concerned). A replay still going stops at its next pause,
 *    keeping what it did; work stuck where no timeout reaches goes on unwatched, and anything it
 *    computes later is at most a summary nobody asked for. `queryMs` is below `laneMs`, so a hung
 *    query has given its connection back first.
 *  - A caller about to seal waits at most a bound of its own, its turn included (waitForWarm:
 *    `submitWaitMs` for a student's submit, SWEEP.warmWaitMs for the sweep), then goes to the
 *    row lock anyway: the seal replays the record itself when no warm summary is ready. For a
 *    submit that bound is a backstop, far above a class's queue at the bell: seals that replay
 *    under their lock each hold one of the pool's connections, so submits must not leave the
 *    queue just because it is long.
 *
 * The server has one thread, so lanes do not add speed: two let one warm-up wait on the
 * database while the other replays, and keep one lane for short records. Records held in memory
 * by warm-ups: one per lane, plus any warm-up that overran its lane and is still going.
 */
export const WARM_DEFAULTS = Object.freeze({ lanes: 2, longLanes: 1, longEvents: 50_000, laneMs: 60_000, queryMs: 30_000, submitWaitMs: 120_000 })
export const WARM = { ...WARM_DEFAULTS }
const warmQueue = new WarmQueue(WARM)
/** For tests only: work a warm-up does once it holds its lane, and the pause its note checks take
 *  between stretches, so a test can hold a warm-up where it wants it. Unset in the server. */
export const warmTestHooks: { inLane?: (attemptId: string) => Promise<void> | void; notePause?: () => Promise<void> } = {}
/** For tests: warm-ups started, holding a lane now (long ones too), the most at once, waiting;
 *  those that gave their lane up at `laneMs`, and those skipped because nobody waited any more. */
export const warmStats = {
  runs: 0,
  overran: 0,
  skipped: 0,
  get running() { return warmQueue.running },
  get longRunning() { return warmQueue.longRunning },
  get waiting() { return warmQueue.waitingCount },
  get maxRunning() { return warmQueue.maxRunning },
  set maxRunning(v: number) { warmQueue.maxRunning = v },
  get maxLongRunning() { return warmQueue.maxLongRunning },
  set maxLongRunning(v: number) { warmQueue.maxLongRunning = v },
}

/**
 * One read of a warm-up, in a transaction of its own with `statement_timeout` set for it alone
 * (SET LOCAL ends with the transaction; the pool's other users never see it).
 */
export function warmRead<T>(read: (executor: Executor) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql.raw(`set local statement_timeout = ${Math.max(1, Math.floor(WARM.queryMs))}`))
    return read(tx)
  })
}

function warmingOf(attemptId: string, events: number): Warming {
  const running = warming.get(attemptId)
  if (running) return running
  const w: Warming = { wanted: 0, overran: false, promise: Promise.resolve() }
  w.promise = (async () => {
    // A roster refresh of this record already under way is waited for here, before taking a
    // turn, so no lane is held while someone else's replay runs. None can start after this
    // point: the roster and the background refresh skip attempts being warmed.
    await inflight.get(attemptId)?.catch(() => undefined)
    await warmQueue.run(events > WARM.longEvents, () => new Promise<void>((done) => {
      // Everyone who asked for it gave up waiting before its turn: the lane goes straight on.
      if (w.wanted === 0) { warmStats.skipped++; done(); return }
      warmStats.runs++
      const overrun = setTimeout(() => {
        w.overran = true
        warmStats.overran++
        log.warn('code_warm_overran', { attempt: attemptId, ms: WARM.laneMs })
        done()
      }, WARM.laneMs)
      overrun.unref?.()
      void (async () => {
        await warmTestHooks.inLane?.(attemptId)
        await warmNow(attemptId, () => w.overran)
      })().catch(() => undefined).finally(() => {
        clearTimeout(overrun)
        done()
      })
    }))
  })().finally(() => {
    if (warming.get(attemptId) === w) warming.delete(attemptId)
  })
  warming.set(attemptId, w)
  return w
}

/**
 * Brings the attempt's summary (and its note checks) up to its latest event without holding any
 * lock, and resolves when that is done or the warm-up gave its lane up (WARM.laneMs). `events`:
 * the attempt's event count as last read (its lastSeq), which says whether it is long. Never
 * rejects. Callers about to seal use waitForWarm, which also bounds the wait for a turn.
 */
export function warmSummary(attemptId: string, events: number): Promise<void> {
  const w = warmingOf(attemptId, events)
  w.wanted++
  return w.promise
}

/**
 * For a caller about to seal: warms the attempt's summary (see warmSummary), waiting at most
 * `waitMs` in all, its turn included. True when the warm-up ended in time; false when the caller
 * stopped waiting (the seal then replays what it needs itself). A warm-up nobody waits for any
 * more by the time its turn comes is skipped.
 */
export async function waitForWarm(attemptId: string, events: number, waitMs: number): Promise<boolean> {
  const w = warmingOf(attemptId, events)
  w.wanted++
  let timer: NodeJS.Timeout | undefined
  const ended = await Promise.race([
    w.promise.then(() => true),
    new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), waitMs) }),
  ])
  clearTimeout(timer)
  if (!ended) {
    w.wanted--
    log.warn('code_warm_wait_ended', { attempt: attemptId, ms: waitMs })
  }
  return ended
}

/** `stop`: true once the warm-up has given its lane up; the work still going stops at its next pause. */
async function warmNow(attemptId: string, stop: () => boolean = () => false): Promise<void> {
  try {
    // The whole list, only when this replay loaded it from the first event: kept for the note
    // checks below and let go when this warm-up ends.
    let loaded: CodeEvent[] | undefined
    const entry = await refresh(attemptId, { read: warmRead, whole: (events) => { loaded = events }, stop })
    if (stop()) return
    // The note checks too, so the seal finds them made on this record and does not redo them under its lock.
    if (entry?.builder.hasWorkspaceNotes) {
      const got = await warmRead(async (ex) => {
        const [row] = await ex
          .select({ starter: schema.codeAttempts.starter, title: schema.assignments.title, instructions: schema.assignments.instructions, tests: schema.codeConfigs.tests })
          .from(schema.codeAttempts)
          .innerJoin(schema.assignments, eq(schema.assignments.id, schema.codeAttempts.assignmentId))
          .leftJoin(schema.codeConfigs, eq(schema.codeConfigs.assignmentId, schema.assignments.id))
          .where(eq(schema.codeAttempts.id, attemptId)).limit(1)
        if (!row) return null
        const events = loaded && entry.builder.lastSeq === (loaded.at(-1)?.seq ?? 0) ? loaded : await loadEvents(ex, attemptId)
        const runs = await ex.select({ runId: schema.codeRuns.runId, output: schema.codeRuns.output }).from(schema.codeRuns).where(eq(schema.codeRuns.attemptId, attemptId))
        return { row, events, runs }
      })
      loaded = undefined
      if (!got) return
      const { row, events, runs } = got
      // Not in a view lane, and never waiting for anything but its own work: a record view
      // that joins this check waits for the check alone (workspaceNoteChecks).
      await workspaceNoteChecks({ id: attemptId, starter: row.starter }, events, runs, { ...row, tests: row.tests ?? [] }, { lane: false, pause: warmTestHooks.notePause })
    }
  } catch (err) {
    log.error('code_live_summary_failed', { attempt: attemptId, err })
  }
}

/** Adds events to a builder a slice at a time, letting other requests run in between. */
async function addYielding(builder: SummaryBuilder, events: readonly CodeEvent[]): Promise<void> {
  let slice = performance.now()
  for (let i = 0; i < events.length; i += 200) {
    builder.add(events.slice(i, i + 200))
    if (performance.now() - slice > 10) {
      await new Promise((r) => setImmediate(r))
      slice = performance.now()
    }
  }
}

/**
 * Seals an attempt inside `tx`. The caller must hold the attempt row lock and
 * have checked it is not already sealed. The submitted files are the server's
 * replayed copy; a client never supplies them. Run outputs whose run never
 * appeared in the event list are kept as they are (nothing recorded is
 * deleted automatically); the record serves none of them (routes/code.ts).
 *
 * The summary is the live one (see warmSummary) brought up to date with the
 * events since, read in `tx` (with the row lock held no batch can land); when
 * there is none, the whole record is replayed here. It
 * records what it was measured against (`basis`: the close, the deadline and
 * the visible tests at this moment), so the record and the roster say the
 * same thing whatever is edited later.
 *
 * `submittedAt` (the attempt's submitted_at) is when the submit was made: for a
 * student's submit, the moment it reached the server, at which it was judged
 * (routes/code.ts submit), however long it then waited for its turn; for the
 * sweep, now. The submission row's created_at stays the moment of the seal.
 */
export async function sealAttempt(
  tx: Tx,
  attempt: { id: string; assignmentId: string; starter: FileMap; files: FileMap; deadlineAt: Date | null; lastSeq: number },
  opts: { reflection?: string | null; auto: boolean; byWriter?: boolean; submittedAt?: Date },
): Promise<void> {
  const [ctx] = await tx
    .select({ lockAt: schema.assignments.lockAt, title: schema.assignments.title, instructions: schema.assignments.instructions, tests: schema.codeConfigs.tests })
    .from(schema.assignments)
    .leftJoin(schema.codeConfigs, eq(schema.codeConfigs.assignmentId, schema.assignments.id))
    .where(eq(schema.assignments.id, attempt.assignmentId)).limit(1)
  // Everything here reads through `tx`, never the pool: a class sealing at once
  // holds a connection per transaction, and waiting for a second one would
  // deadlock the pool. The live builder is taken only when no refresh is
  // working on it, and taken out of the cache at once, so nothing else adds to it.
  const cached = inflight.has(attempt.id) ? undefined : live.get(attempt.id)
  forget(attempt.id)
  let builder: SummaryBuilder
  // Without a warm summary (a refresh was under way, or it was dropped) the whole record is
  // replayed here, a slice at a time so the server's one thread keeps serving others.
  if (cached && cached.builder.lastSeq <= attempt.lastSeq) {
    builder = cached.builder
    if (builder.lastSeq < attempt.lastSeq) await addYielding(builder, await loadEvents(tx, attempt.id, builder.lastSeq))
  } else {
    builder = new SummaryBuilder(attempt.starter)
    replayStats.sealFull++
    await addYielding(builder, await loadEvents(tx, attempt.id))
  }
  const late = await lateArrivals(tx, [attempt], ctx?.lockAt ?? null)
  const tests = ctx?.tests ?? []
  const summary = serverSummary(builder.result(), basisOf('seal', ctx?.lockAt ?? null, attempt.deadlineAt, testFacts(tests).visibleCount), late.get(attempt.id))
  if (builder.hasWorkspaceNotes && ctx) {
    // What the workspace noted about pastes, checked against what the server holds, once, and
    // kept with the summary: the record shows these from now on. Made before the lock
    // (warmSummary) when nothing arrived since; otherwise here, within NOTE_CHECK_LIMITS.
    const runs = await tx.select({ runId: schema.codeRuns.runId, output: schema.codeRuns.output }).from(schema.codeRuns).where(eq(schema.codeRuns.attemptId, attempt.id))
    const shown = { title: ctx.title, instructions: ctx.instructions, tests }
    // Not made on this record yet: made here, under the lock, in stretches (workspaceNoteChecks),
    // within NOTE_CHECK_LIMITS, and without waiting behind anyone's record view.
    const result = rememberedNoteChecks(attempt.id, attempt.lastSeq, runs.length, shownText(shown, tests))
      ?? (replayStats.sealNoteChecks++, await workspaceNoteChecks(attempt, await loadEvents(tx, attempt.id), runs, shown, { lane: false }))
    summary.workspaceNotes = noteCheckCounts(result.checks, result.limited)
    summary.noteChecks = result.checks
    if (result.limited) summary.noteChecksLimited = result.limited
  }
  await tx.insert(schema.codeSubmissions).values({
    attemptId: attempt.id,
    files: attempt.files,
    reflection: opts.reflection ?? null,
    autoSubmitted: opts.auto,
    summary,
  })
  // A page's own submit keeps its writer token: what that page still sends in the moment of its
  // own seal is told apart from work sent late (routes/code.ts noteRefused). The sweep clears it.
  await tx.update(schema.codeAttempts)
    .set({ submittedAt: opts.submittedAt ?? new Date(), ...(opts.byWriter ? {} : { writer: null }) })
    .where(eq(schema.codeAttempts.id, attempt.id))
  forget(attempt.id)
  lateMemo.delete(attempt.id)
  noteMemo.delete(attempt.id)
}

/**
 * Seals attempts whose time is over and which the student did not submit:
 * a timed attempt past its deadline, or any attempt on an assignment whose
 * window closed. Both wait out the ingest grace first, so a laptop reopened
 * a few minutes late can still deliver what it recorded.
 *
 * Short and long records (WARM.longEvents) are sealed in two lines side by
 * side, each oldest due first, one at a time: a long record's warm-up never
 * holds up the short ones of the same pass, and a pass never has more than two
 * warm-ups waiting among the students' own submits.
 *
 * No attempt holds its line for long: the wait for its warm-up is bounded
 * (SWEEP.warmWaitMs, then the seal replays the record itself), and an attempt
 * whose row another transaction has locked (a student's own submit sealing it,
 * or an earlier pass stuck in its seal) is passed over (SKIP LOCKED) and left
 * for a later pass.
 */
/** Attempts whose seal failed, and when they may be tried again: a seal
 *  that keeps failing must not hold up the others every pass. */
const sealBackoff = new Map<string, { until: number; failures: number }>()
/** Attempts one sweep pass seals at most; the longest it waits for one attempt's warm-up (its
 *  turn included) before sealing it anyway; and how old a pass may be before the timer starts
 *  another beside it anyway (one stuck in a seal on a query that never returns: the new pass
 *  passes over the row that seal holds locked and seals the others). */
export const SWEEP = { batch: 50, warmWaitMs: 30_000, stuckMs: 10 * 60_000 }
/** For tests only: runs inside a sweep seal's transaction, after the seal and before the commit. */
export const sweepTestHooks: { sealed?: (attemptId: string) => Promise<void> | void } = {}
/** For tests: sweep warm-ups waiting or running now, and the most at once. */
export const sweepStats = { warming: 0, maxWarming: 0 }

export async function sealExpiredCodeAttempts(now = Date.now()): Promise<number> {
  // Past the grace by as long as a student's own submit may still be waiting for its turn
  // (WARM.submitWaitMs): the sweep must not seal, as automatic and without the reflection,
  // an attempt whose submit arrived in the last seconds of the grace and is about to seal.
  const margin = 15_000 + WARM.submitWaitMs
  const deadlineCut = new Date(now - DEADLINE_INGEST_GRACE_MS - margin)
  const lockCut = new Date(now - LATE_WRITE_GRACE_MS - margin)
  const waiting = [...sealBackoff].filter(([, b]) => b.until > now).map(([id]) => id)
  // Oldest due first, so attempts that have waited longest are sealed first.
  const due = (await db
    .select({ id: schema.codeAttempts.id, lastSeq: schema.codeAttempts.lastSeq })
    .from(schema.codeAttempts)
    .innerJoin(schema.assignments, eq(schema.assignments.id, schema.codeAttempts.assignmentId))
    .where(and(
      isNull(schema.codeAttempts.submittedAt),
      or(lt(schema.codeAttempts.deadlineAt, deadlineCut), lt(schema.assignments.lockAt, lockCut)),
    ))
    .orderBy(sql`least(${schema.codeAttempts.deadlineAt}, ${schema.assignments.lockAt}) asc nulls last`, asc(schema.codeAttempts.id))
    .limit(SWEEP.batch + Math.min(waiting.length, 1_000)))
    .filter(({ id }) => !waiting.includes(id))
    .slice(0, SWEEP.batch)
  let sealed = 0
  const sealOne = async ({ id, lastSeq }: { id: string; lastSeq: number }) => {
    try {
      sweepStats.maxWarming = Math.max(sweepStats.maxWarming, ++sweepStats.warming)
      await waitForWarm(id, lastSeq, SWEEP.warmWaitMs).finally(() => { sweepStats.warming-- })
      const done = await db.transaction(async (tx) => {
        // Locked by someone else (a submit sealing it, a stuck pass): not waited for; a later pass looks again.
        const [a] = await tx.select().from(schema.codeAttempts)
          .where(eq(schema.codeAttempts.id, id)).for('update', { skipLocked: true }).limit(1)
        if (!a || a.submittedAt) return false
        await sealAttempt(tx, a, { auto: true })
        await sweepTestHooks.sealed?.(id)
        return true
      })
      sealBackoff.delete(id)
      if (done) {
        sealed++
        log.info('code_auto_sealed', { attempt: id })
      }
    } catch (err) {
      const failures = (sealBackoff.get(id)?.failures ?? 0) + 1
      if (!wasDeleted(id)) sealBackoff.set(id, { until: now + Math.min(60 * 60_000, 30_000 * 2 ** Math.min(failures, 7)), failures })
      while (sealBackoff.size > 10_000) sealBackoff.delete(sealBackoff.keys().next().value as string)
      log.error('code_auto_seal_failed', { attempt: id, err })
    }
  }
  const inTurn = async (line: typeof due) => { for (const a of line) await sealOne(a) }
  await Promise.all([inTurn(due.filter((a) => a.lastSeq <= WARM.longEvents)), inTurn(due.filter((a) => a.lastSeq > WARM.longEvents))])
  return sealed
}

/** The pass under way, if any, and when it started. */
let sweeping: { since: number; pass: Promise<number> } | null = null

/**
 * What the sweep timer does: starts a pass unless one is still running (a pass can outlast the
 * timer's interval: a long record, a slow database). A pass older than SWEEP.stuckMs is taken to
 * be stuck and another starts beside it; two passes are safe (each seal takes the row lock and
 * checks the attempt is not sealed), only wasteful. A hung warm-up does not make a pass stuck
 * (every wait for one is bounded, see WARM); what this is for is a pass stuck inside a seal, on
 * a query that never returns: the new pass passes over the row that seal holds locked and
 * seals the others. Returns the pass started, or null.
 */
export function sweepTick(now = Date.now()): Promise<number> | null {
  if (sweeping && now - sweeping.since < SWEEP.stuckMs) return null
  if (sweeping) log.error('code_sweep_stuck', { since: new Date(sweeping.since).toISOString() })
  const entry = {
    since: now,
    pass: sealExpiredCodeAttempts().catch((err) => {
      log.error('code_sweep_failed', { err })
      return 0
    }).finally(() => {
      if (sweeping === entry) sweeping = null
    }),
  }
  sweeping = entry
  return entry.pass
}

let sweepTimer: NodeJS.Timeout | null = null
/** Starts the periodic sweep. Safe to call once at boot. */
export function startCodeSweeper(everyMs = 30_000): void {
  if (sweepTimer) return
  sweepTimer = setInterval(() => { void sweepTick() }, everyMs)
  sweepTimer.unref()
}

/** Event and attempt counts per assignment, for the instructor list. */
export async function attemptCounts(assignmentIds: string[]): Promise<Map<string, { attempts: number; submitted: number; lastActivity: string | null }>> {
  const out = new Map<string, { attempts: number; submitted: number; lastActivity: string | null }>()
  if (assignmentIds.length === 0) return out
  const rows = await db
    .select({
      assignmentId: schema.codeAttempts.assignmentId,
      attempts: sql<number>`count(*)::int`,
      submitted: sql<number>`count(${schema.codeAttempts.submittedAt})::int`,
      lastActivity: sql<string | null>`max(${schema.codeAttempts.lastSeenAt})`,
    })
    .from(schema.codeAttempts)
    .where(sql`${schema.codeAttempts.assignmentId} in ${assignmentIds}`)
    .groupBy(schema.codeAttempts.assignmentId)
  for (const r of rows) out.set(r.assignmentId, { attempts: r.attempts, submitted: r.submitted, lastActivity: r.lastActivity })
  return out
}
