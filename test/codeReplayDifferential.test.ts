/**
 * The replay that labels every character (src/lib/code/origin.ts, files and
 * runs held in pieces) against the one it replaced, kept frozen in
 * test/helpers/legacyOrigin.ts (one string and one run array per file). This
 * code decides what an instructor is told about a student, so the new one
 * must say exactly the same thing: after every event of thousands of random
 * records, the same answer from apply(), the same files, the same runs (not
 * just the same label per character), the same lastOwn, limitedAt and budget
 * spent; then the same summary (server path) and the same record page index
 * and seeks (browser path).
 *
 * Piece sizes are lowered for most records so small files split and merge
 * pieces constantly, and the analysis budget is lowered for some so it runs
 * out part way. FUZZ_CASES=n runs more records (default 800).
 */
import { afterEach, describe, expect, it } from 'vitest'
import { OriginTracker } from '../src/lib/code/origin'
import { LEAF } from '../src/lib/code/pieces'
import { ANALYSIS_LIMITS } from '../src/lib/code/origin'
import { LIMITS, type CodeEvent, type FileMap } from '../src/lib/code/protocol'
import { SummaryBuilder, summarize } from '../src/lib/code/summary'
import { buildIndex, Seeker, type AttemptIndex } from '../src/code/attemptIndex'
import { rng } from '../src/code/fixtures/simulate'
import { longAttempt, multiAttempt, pastesAttempt, typedAttempt, unknownAttempt } from '../src/code/fixtures/attempts'
import { OriginTracker as LegacyTracker } from './helpers/legacyOrigin'
import { summarize as frozenSummarize } from './helpers/legacySummary'
import { buildIndex as legacyBuildIndex, Seeker as LegacySeeker } from './helpers/legacyAttemptIndex'
import { randomRecord } from './helpers/replayFuzz'

/** The frozen summary plus the run counts added after it (runCrashes, runsNotStarted): the
 *  records here have no run that could not start, so the rest, `runs` included, is unchanged. */
function legacySummarize(starter: Parameters<typeof frozenSummarize>[0], events: Parameters<typeof frozenSummarize>[1]) {
  if (events.some((e) => e.type === 'run.end' && e.status === 'not-started')) throw new Error('the frozen summary predates runs that could not start')
  return { ...frozenSummarize(starter, events), runCrashes: events.filter((e) => e.type === 'run.end' && e.status === 'crashed').length, runsNotStarted: 0 }
}

/**
 * One intended change since the frozen tracker, applied to it here and nowhere else: a file
 * created with content takes the labels of the same text removed earlier only where an edit's
 * text would (src/lib/code/origin.ts createMoves): 4 or more characters, and a cause that moves
 * text inside the workspace (tool, internal paste, drop, cut, delete; not undo or redo) or the
 * adapter's restore or save-back of a file (system, detail 'restore' or 'save'). Before, any
 * create recalled them, whatever its cause and length, so text of unknown origin could come out
 * typed. For every other create, and every other event, the frozen tracker runs unchanged; it is
 * patched on its prototype so the frozen summary and record page index (which build their own
 * trackers from the same class) follow the same rule.
 *
 * And one more, the same way: such a restore or save-back whose text recalls nothing (shorter than
 * 4 characters, or no longer in the graveyard) is labelled unknown, not system: it is not the
 * workspace's own writing, and how the text got there is not known. The frozen tracker is given
 * that create with an unknown cause, which labels it so; nothing else about it changes.
 */
function createMayRecall(e: Extract<CodeEvent, { type: 'file.create' }>): boolean {
  const k = e.cause.kind
  const moves = k === 'tool' || k === 'paste.internal' || k === 'drop' || k === 'cut' || k === 'delete' || (k === 'system' && (e.cause.detail === 'restore' || e.cause.detail === 'save'))
  return e.content.length >= 4 && moves
}
const frozenApply = LegacyTracker.prototype.apply
LegacyTracker.prototype.apply = function (this: LegacyTracker, e: CodeEvent) {
  if (e.type !== 'file.create') return frozenApply.call(this, e)
  const graveyard = (this as unknown as { graveyard: Map<string, unknown> }).graveyard
  const restore = e.cause.kind === 'system' && (e.cause.detail === 'restore' || e.cause.detail === 'save')
  if (restore && !(createMayRecall(e) && graveyard.has(e.content))) e = { ...e, cause: { ...e.cause, kind: 'unknown' } }
  if (createMayRecall(e)) return frozenApply.call(this, e)
  graveyard.get = () => undefined
  try {
    return frozenApply.call(this, e)
  } finally {
    delete (graveyard as Partial<Map<string, unknown>>).get
  }
}

const CASES = Number(process.env.FUZZ_CASES ?? 800)
const DEFAULT_LEAF = { ...LEAF }
const DEFAULT_LIMITS = { ...ANALYSIS_LIMITS }

afterEach(() => {
  Object.assign(LEAF, DEFAULT_LEAF)
  Object.assign(ANALYSIS_LIMITS, DEFAULT_LIMITS)
})

type Runs = readonly { n: number; kind: string; seq: number }[]
type Comparable = { files: FileMap; runsOf(p: string): Runs; lastOwn: unknown; limitedAt: number | null }

/** Throws with a precise message at the first difference (much faster than toEqual per event). */
function sameState(a: Comparable, b: Comparable, where: string): void {
  const fa = a.files
  const fb = b.files
  const ka = Object.keys(fa)
  const kb = Object.keys(fb)
  if (ka.join('\u0000') !== kb.join('\u0000')) throw new Error(`${where}: file names ${JSON.stringify(ka)} vs ${JSON.stringify(kb)}`)
  for (const k of ka) {
    if (fa[k] !== fb[k]) throw new Error(`${where}: text of ${k} differs`)
    const ra = a.runsOf(k)
    const rb = b.runsOf(k)
    if (ra.length !== rb.length) throw new Error(`${where}: ${k} has ${ra.length} runs vs ${rb.length}: ${JSON.stringify(ra)} vs ${JSON.stringify(rb)}`)
    for (let i = 0; i < ra.length; i++) {
      if (ra[i].n !== rb[i].n || ra[i].kind !== rb[i].kind || ra[i].seq !== rb[i].seq) throw new Error(`${where}: ${k} run ${i}: ${JSON.stringify(ra[i])} vs ${JSON.stringify(rb[i])}`)
    }
  }
  if (JSON.stringify(a.lastOwn) !== JSON.stringify(b.lastOwn)) throw new Error(`${where}: lastOwn ${JSON.stringify(a.lastOwn)} vs ${JSON.stringify(b.lastOwn)}`)
  if (a.limitedAt !== b.limitedAt) throw new Error(`${where}: limitedAt ${a.limitedAt} vs ${b.limitedAt}`)
  const wa = (a as unknown as { work: number }).work
  const wb = (b as unknown as { work: number }).work
  if (wa !== wb) throw new Error(`${where}: work ${wa} vs ${wb}`)
}

/**
 * The same, for a tracker whose `files` is never read while it replays (as on the server and the
 * record page): reading `files` builds each file's whole text once, and the reads of the next event
 * would then take that text instead of the pieces. Its text is read from a clone, whose whole text
 * is built in the clone only.
 */
function sameStateCold(a: Comparable, cold: OriginTracker, where: string): void {
  const view = cold.clone()
  sameState(a, { files: view.files, runsOf: (p: string) => cold.runsOf(p), lastOwn: cold.lastOwn, limitedAt: cold.limitedAt, work: (cold as unknown as { work: number }).work } as unknown as Comparable, where)
}

let eventsCompared = 0

/** What the branch-coverage counters saw: which paths of the legacy tracker the records reached. */
const seen: Record<string, number> = {}
const count = (k: string) => (seen[k] = (seen[k] ?? 0) + 1)

/** A legacy tracker whose undo/redo matching is counted. */
function counted(t: LegacyTracker): LegacyTracker {
  const anyT = t as unknown as { reverse: (...a: unknown[]) => boolean }
  const reverse = anyT.reverse.bind(t)
  anyT.reverse = (...a: unknown[]) => {
    const ok = reverse(...a)
    count(`${String(a[4])} ${ok ? 'matched' : 'not matched'}`)
    return ok
  }
  return t
}

function classify(e: CodeEvent, reason: string | null, t: LegacyTracker, limitedBefore: number | null): void {
  if (reason) return void count(`refused: ${reason}`)
  if (t.limitedAt !== null && limitedBefore === null) count('budget ran out')
  if (e.type !== 'edit') return void count(`applied ${e.type}`)
  const k = e.cause.kind
  const withText = e.changes.filter((c) => c.t).length
  const own = t.lastOwn?.changes.length ?? 0
  if (withText > own && k !== 'undo' && k !== 'redo') count(`inherited (${k}${e.pasteId && k === 'paste.internal' ? ', linked copy' : ''})`)
  if (k === 'paste.internal' && t.lastOwn?.kind === 'unknown') count('internal paste unknown (budget)')
  if (e.changes.length > 1) count('multi-change edit')
}

function runRecord(seed: number): void {
  const r = rng(seed)
  // Piece sizes: tiny for most records, so pieces split and merge all the time.
  if (r() < 0.75) {
    LEAF.chars = 2 + Math.floor(r() * 14)
    LEAF.runs = 2 + Math.floor(r() * 6)
  }
  if (r() < 0.3) {
    ANALYSIS_LIMITS.perEvent = [20, 60, 200, 1000][Math.floor(r() * 4)]
    ANALYSIS_LIMITS.total = [100, 600, 3000, 20_000][Math.floor(r() * 4)]
  }
  // Half the records fit the files throughout: the summary and the record page stop at the first
  // event that does not, so only those exercise them (checkpoints, grouped rows) to the end.
  const clean = seed % 2 === 0
  const { starter, events } = randomRecord(r, { events: clean ? 300 + Math.floor(r() * 400) : 40 + Math.floor(r() * 220), bigFile: r() < 0.05, clean })
  const legacy = counted(new LegacyTracker(starter))
  const fresh = new OriginTracker(starter)
  const cold = new OriginTracker(starter)
  sameState(legacy, fresh, `seed ${seed} start`)
  const cloneAt = Math.floor(r() * events.length)
  let legacyClone: LegacyTracker | null = null
  let freshClone: OriginTracker | null = null
  for (let i = 0; i < events.length; i++) {
    const e = events[i]
    if (i === cloneAt) {
      legacyClone = counted(legacy.clone())
      freshClone = fresh.clone()
    }
    const limitedBefore = legacy.limitedAt
    const a = legacy.apply(e)
    const b = fresh.apply(e)
    const c = cold.apply(e)
    if (a !== b || a !== c) throw new Error(`seed ${seed} event ${i} (seq ${e.seq}): apply ${a} vs ${b} vs ${c} (cold)`)
    classify(e, a, legacy, limitedBefore)
    eventsCompared++
    const where = `seed ${seed} event ${i} (seq ${e.seq}, ${e.type}${e.type === 'edit' ? ` ${e.cause.kind}` : ''})`
    sameState(legacy, fresh, where)
    sameStateCold(legacy, cold, `${where} [files never read]`)
    // Its files were never read since this event changed them: the next event reads pieces.
    if (a === null && e.type === 'edit' && (cold as unknown as { view: unknown }).view !== null) throw new Error(`${where}: the cold tracker's files were built`)
  }
  // The clones go their own way: the same events from the clone point, some dropped and
  // some moved, so they differ from the originals. Sharing anything mutable would show.
  if (legacyClone && freshClone) {
    const rest = events.slice(cloneAt).filter(() => r() < 0.7)
    for (let i = rest.length - 1; i > 0 && r() < 0.5; i--) [rest[i], rest[i - 1]] = [rest[i - 1], rest[i]]
    for (const e of rest) {
      const a = legacyClone.apply(e)
      const b = freshClone.apply(e)
      if (a !== b) throw new Error(`seed ${seed} clone seq ${e.seq}: apply ${a} vs ${b}`)
      sameState(legacyClone, freshClone, `seed ${seed} clone seq ${e.seq}`)
    }
    sameState(legacy, fresh, `seed ${seed} originals after clones moved on`)
    count('clone diverged')
  }

  // Server path: the summary, fed in random slices as the live builder is.
  const builder = new SummaryBuilder(starter)
  for (let i = 0; i < events.length; ) {
    const k = 1 + Math.floor(r() * 50)
    builder.add(events.slice(i, i + k))
    i += k
  }
  expect(builder.result(), `seed ${seed} summary`).toEqual(legacySummarize(starter, events))
  if (builder.result().analysisLimitedAt !== undefined) count('summary analysisLimitedAt')
  if (builder.result().replayOk) count('summary replayed to the end')
  else if (clean) throw new Error(`seed ${seed}: a clean record did not replay: ${builder.result().problemSeq}`)

  // Browser path: the record page's index and seeks.
  if (clean || seed % 3 === 0) compareIndexes(starter, events, r, `seed ${seed}`)
}

function projection(index: AttemptIndex | ReturnType<typeof legacyBuildIndex>) {
  const { checkpoints, final, ...rest } = index
  // The run counts added to the summary after the frozen index (see legacySummarize) are compared there.
  const { runCrashes: _c, runsNotStarted: _n, ...summary } = rest.summary as typeof rest.summary & { runCrashes?: number; runsNotStarted?: number }
  // limits.beyondHistory was added after the frozen index (undos unmatched within the history kept
  // for a file; test/codeOrigin.test.ts covers it). It changes no label, so the rest must still agree.
  const { beyondHistory: _b, ...limits } = rest.limits as typeof rest.limits & { beyondHistory?: unknown }
  return { ...rest, limits, summary, checkpointsAt: checkpoints.map((c) => c.k), finalFiles: { ...final.files } }
}

function compareIndexes(starter: FileMap, events: readonly CodeEvent[], r: () => number, where: string): void {
  const opts = { receivedAt: events.map((e) => e.ts + 50), visibleTests: 5 }
  const a = legacyBuildIndex(starter, events, opts)
  const b = buildIndex(starter, events, opts)
  expect(projection(b), `${where} index`).toEqual(projection(a))
  if (b.checkpoints.length >= 3) count('index with 3+ checkpoints')
  for (const row of b.insertions) if (row.seqs.length > 1 && row.pieces.length > 1) count('grouped row of several pieces')
  const sa = new LegacySeeker(a)
  const sb = new Seeker(b)
  const positions = [0, events.length, ...Array.from({ length: 8 }, () => Math.floor(r() * (events.length + 1)))]
  for (const p of positions) {
    if (p > b.checkpoints[1]?.k && p <= b.applied) count('seek from a checkpoint past 0')
    const x = sa.at(p)
    const y = sb.at(p)
    expect(y.position).toBe(x.position)
    expect(y.files, `${where} seek ${p} files`).toEqual(x.files)
    expect([...y.runs.entries()], `${where} seek ${p} runs`).toEqual([...x.runs.entries()])
  }
  count('index compared')
}

describe('replay in pieces matches the single-string replay it replaced', () => {
  it(`${CASES} random records: every event, the summary, the record page index and seeks`, () => {
    for (let seed = 1; seed <= CASES; seed++) {
      try {
        runRecord(seed)
      } finally {
        Object.assign(LEAF, DEFAULT_LEAF)
        Object.assign(ANALYSIS_LIMITS, DEFAULT_LIMITS)
      }
    }
    // The records reached every path that matters, not just the easy ones.
    console.log(`replay differential, ${CASES} records, ${eventsCompared} events compared one by one:`, JSON.stringify(Object.fromEntries(Object.entries(seen).sort())))
    for (const k of [
      'undo matched', 'redo matched', 'undo not matched', 'redo not matched', 'budget ran out', 'summary analysisLimitedAt',
      'inherited (paste.internal, linked copy)', 'inherited (paste.internal)', 'inherited (tool)', 'inherited (drop)', 'inherited (cut)', 'inherited (delete)',
      'internal paste unknown (budget)', 'multi-change edit', 'clone diverged', 'index compared',
      'refused: removed text does not match file', 'refused: range past end of file', 'refused: overlapping ranges',
      'refused: edit to a file that does not exist', 'refused: file already exists', 'refused: deleted content does not match file', 'refused: rename does not fit files',
      'applied file.create', 'applied file.delete', 'applied file.rename', 'applied copy',
      'summary replayed to the end', 'index with 3+ checkpoints', 'grouped row of several pieces', 'seek from a checkpoint past 0',
    ]) expect(seen[k] ?? 0, k).toBeGreaterThan(5)
  }, 600_000)

  it('fixtures: the same summary and the same record page, with real piece sizes and tiny ones', () => {
    for (const leaf of [DEFAULT_LEAF, { chars: 3, runs: 2 }]) {
      Object.assign(LEAF, leaf)
      for (const rec of [typedAttempt(), pastesAttempt(), multiAttempt(), unknownAttempt(), longAttempt(8)]) {
        expect(summarize(rec.starter, rec.events)).toEqual(legacySummarize(rec.starter, rec.events))
        compareIndexes(rec.starter, rec.events, rng(7), 'fixture')
      }
    }
  }, 120_000)

  it('a file at the size limit refuses the edit that would pass it, the same way', () => {
    const big = 'ab\r\n'.repeat(LIMITS.fileChars / 4 - 2)
    const events: CodeEvent[] = [
      { seq: 1, ts: 1, type: 'edit', file: 'a.py', changes: [{ o: 3, r: '', t: 'xyz' }], cause: { kind: 'type' } },
      { seq: 2, ts: 2, type: 'edit', file: 'a.py', changes: [{ o: 0, r: '', t: 'q'.repeat(20) }], cause: { kind: 'paste.external' } },
      { seq: 3, ts: 3, type: 'edit', file: 'a.py', changes: [{ o: 3, r: 'xyz', t: '' }], cause: { kind: 'undo' } },
      { seq: 4, ts: 4, type: 'edit', file: 'a.py', changes: [{ o: 3, r: '', t: 'xyz' }], cause: { kind: 'redo' } },
    ]
    const legacy = new LegacyTracker({ 'a.py': big })
    const fresh = new OriginTracker({ 'a.py': big })
    for (const e of events) {
      const a = legacy.apply(e)
      expect(fresh.apply(e)).toBe(a)
      sameState(legacy, fresh, `seq ${e.seq}`)
    }
    expect(legacy.apply(events[1])).toBe('file too large')
  })

  it('one edit with thousands of changes across a large file (replace all), and its undo', () => {
    const line = 'value = old_name(1)\r\n'
    const text = line.repeat(8000)
    const changes = Array.from({ length: LIMITS.editChanges }, (_, i) => ({ o: i * line.length + 8, r: 'old_name', t: 'nm' }))
    const after = text.split('old_name').join('nm')
    const events: CodeEvent[] = [
      { seq: 1, ts: 1, type: 'edit', file: 'a.py', changes, cause: { kind: 'tool' } },
      { seq: 2, ts: 2, type: 'edit', file: 'a.py', changes: [{ o: 0, r: after.slice(0, -1), t: text.slice(0, -1) }], cause: { kind: 'undo' } },
      { seq: 3, ts: 3, type: 'edit', file: 'a.py', changes: [{ o: 5, r: '', t: 'x' }], cause: { kind: 'type' } },
      { seq: 4, ts: 4, type: 'edit', file: 'a.py', changes: [{ o: 5, r: 'x', t: '' }], cause: { kind: 'undo' } },
      { seq: 5, ts: 5, type: 'edit', file: 'a.py', changes: [{ o: 5, r: '', t: 'x' }], cause: { kind: 'redo' } },
    ]
    const legacy = new LegacyTracker({ 'a.py': text })
    const fresh = new OriginTracker({ 'a.py': text })
    for (const e of events) {
      const a = legacy.apply(e)
      expect(fresh.apply(e)).toBe(a)
      sameState(legacy, fresh, `seq ${e.seq}`)
    }
    expect(summarize({ 'a.py': text }, events)).toEqual(legacySummarize({ 'a.py': text }, events))
  })
})
