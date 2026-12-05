/**
 * The server's stored session aggregate (session_metrics: the instructor
 * list's wpm / active / revisions / sittings columns and the class-comparison
 * percentiles) must be the same numbers the instructor report computes in the
 * browser with computeSessionMetrics. It used to be a hand copy of that loop
 * in server/lib/cohort.ts; it is now a projection of the shared module.
 *
 * - LEGACY is that hand copy, frozen verbatim from before the refactor. Matching it
 *   on every log shows the refactor changed no stored value (no backfill).
 * - The ordering test reproduces the one real divergence: the server read a
 *   session's events with no ORDER BY, so when two events share a millisecond
 *   the gap before them went to whichever row Postgres returned first, while
 *   the report reads them in recording order (ts, clientSeq, id).
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import type { Transaction } from '@tiptap/pm/state'
import { findWrapping } from '@tiptap/pm/transform'
import { EditSim, S1, S2, S3, S4 } from './helpers/editSim'
import { computeSessionMetrics, insertedText, toSessionAggregate, type SessionAggregate } from '../src/lib/sessionMetrics'
import type { ServerEvent } from '../src/lib/api'

// ---------------------------------------------------------------------------
// Frozen copy of server/lib/cohort.ts computeAggregate before the refactor. Do not edit.
type Ev = { ts: number; source: string; delta: number; pastedTextLen: number | null; steps?: unknown }
const ACTIVE_CAP_MS = 30_000
const SITTING_GAP_MS = 180_000
function LEGACY(events: Ev[]): SessionAggregate {
  const sorted = events
    .filter((e) => e.source !== 'blur' && e.source !== 'focus')
    .sort((a, b) => a.ts - b.ts)
  let prevTs: number | null = null
  let activeMs = 0
  let typedActiveMs = 0
  let typedChars = 0
  let pasteChars = 0
  let aiChars = 0
  let revisions = 0
  let sittings = 1
  let firstTs: number | null = null
  let lastTs = 0
  for (const e of sorted) {
    if (firstTs == null) firstTs = e.ts
    lastTs = e.ts
    if (prevTs != null) {
      const iki = e.ts - prevTs
      if (iki >= SITTING_GAP_MS) sittings++
      else if (iki < ACTIVE_CAP_MS) {
        activeMs += iki
        if (e.source === 'input') typedActiveMs += iki
      }
    }
    if (e.source === 'input') {
      const ins = Array.isArray(e.steps) ? (e.steps as unknown[]).map(insertedText).join('') : ''
      typedChars += ins.length
      if (e.delta < 0) revisions++
    } else if (e.source === 'paste' || e.source === 'drop') {
      pasteChars += e.pastedTextLen ?? Math.max(0, e.delta)
    } else if (e.source === 'ai') {
      aiChars += e.pastedTextLen ?? Math.max(0, e.delta)
    } else if (e.source === 'history') {
      revisions++
    }
    prevTs = e.ts
  }
  const totalChars = typedChars + pasteChars + aiChars
  const elapsedMs = firstTs != null ? lastTs - firstTs : 0
  const wpm = typedActiveMs > 0 ? Math.round(typedChars / 5 / (typedActiveMs / 60_000)) : 0
  return {
    activeMs,
    elapsedMs,
    typedChars,
    pasteChars,
    totalChars,
    typedWords: Math.round(typedChars / 5),
    pastePct: totalChars > 0 ? pasteChars / totalChars : 0,
    revisions,
    sittings,
    wpm,
  }
}
// ---------------------------------------------------------------------------

/** The session_metrics columns the aggregate fills, in schema order. */
const STORED_FIELDS = ['activeMs', 'elapsedMs', 'typedChars', 'pasteChars', 'totalChars', 'typedWords', 'pastePct', 'revisions', 'sittings', 'wpm'] as const
/** Fields the browser report shows under the same name. */
const REPORT_FIELDS = ['activeMs', 'elapsedMs', 'typedChars', 'pasteChars', 'revisions', 'sittings', 'wpm'] as const

const projection = (evs: ServerEvent[]) => toSessionAggregate(computeSessionMetrics(evs))

let nextId = 0
const ins = (from: number, to: number, text: string) => ({ stepType: 'replace', from, to, slice: { content: [{ type: 'text', text }] } })
const del = (from: number, to: number) => ({ stepType: 'replace', from, to })
const ev = (ts: number, source: string, delta: number, steps: unknown = [], pastedTextLen: number | null = null): ServerEvent =>
  ({ id: ++nextId, sessionId: 's', ts, source, delta, steps, pastedTextLen }) as ServerEvent

const fixtures: Record<string, ServerEvent[]> = {
  empty: [],
  attentionOnly: [ev(0, 'blur', 0), ev(5000, 'focus', 0)],
  blurSandwich: [ev(0, 'input', 1, [ins(1, 1, 'a')]), ev(1000, 'blur', 0), ev(20000, 'focus', 0), ev(25000, 'input', 1, [ins(2, 2, 'b')])],
  typeOverSelection: [ev(0, 'input', 5, [ins(1, 1, 'hello')]), ev(800, 'input', -3, [ins(1, 6, 'yo')])],
  undoRedo: [ev(0, 'input', 3, [ins(1, 1, 'abc')]), ev(500, 'history', -3, [del(1, 4)]), ev(900, 'history', 3, [ins(1, 1, 'abc')])],
  ai: [ev(0, 'input', 3, [ins(1, 1, 'abc')]), ev(1000, 'ai', 40, [ins(4, 4, 'x'.repeat(40))], 40), ev(2000, 'paste', 10, [], 10)],
  tiedTs: [ev(0, 'input', 1, [ins(1, 1, 'a')]), ev(3000, 'paste', 5, [], 5), ev(3000, 'input', 1, [ins(7, 7, 'b')]), ev(3500, 'input', 1, [ins(8, 8, 'c')])],
  sittings: [ev(0, 'input', 1, [ins(1, 1, 'a')]), ev(400_000, 'input', 1, [ins(2, 2, 'b')]), ev(401_000, 'drop', 3, [], null)],
  exactThresholds: [
    ev(0, 'input', 1, [ins(1, 1, 'a')]), ev(30_000, 'input', 1, [ins(2, 2, 'b')]), ev(59_999, 'input', 1, [ins(3, 3, 'c')]),
    ev(239_999, 'input', 1, [ins(4, 4, 'd')]), ev(419_999, 'input', 1, [ins(5, 5, 'e')]),
  ],
  oddSteps: [
    ev(0, 'input', 2, null as unknown), ev(10, 'input', -4, { from: 1 } as unknown), ev(20, 'paste', -6, [], null),
    ev(30, 'ai', -2, [], null), ev(40, 'format', 0, [{ stepType: 'addMark', from: 1, to: 5 }]), ev(50, 'unknown', 3, []), ev(60, 'image', 1, []),
  ],
}

/** Deterministic PRNG so a failure reproduces. */
function mulberry32(seed: number) {
  return () => {
    seed |= 0
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function fuzzLogs(count: number, seed: number): ServerEvent[][] {
  const rnd = mulberry32(seed)
  const pick = <T,>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)]
  const sources = ['input', 'input', 'input', 'input', 'paste', 'drop', 'ai', 'history', 'blur', 'focus', 'format', 'unknown', 'image'] as const
  const gaps = [0, 0, 1, 50, 150, 1999, 2000, 2001, 29_999, 30_000, 30_001, 179_999, 180_000, 180_001, 400_000] as const
  const logs: ServerEvent[][] = []
  for (let k = 0; k < count; k++) {
    const arr: ServerEvent[] = []
    let t = 1_700_000_000_000
    const n = 1 + Math.floor(rnd() * 80)
    for (let i = 0; i < n; i++) {
      t += pick(gaps)
      const source = pick(sources)
      const delta = Math.floor(rnd() * 13) - 6
      const from = 1 + Math.floor(rnd() * 40)
      const text = 'z'.repeat(Math.floor(rnd() * 6))
      const shape = rnd()
      const steps =
        shape < 0.05 ? null
        : shape < 0.1 ? { not: 'an array' }
        : shape < 0.2 ? [{ stepType: 'replaceAround', from, to: from + 6, gapFrom: from + 2, gapTo: from + 4, insert: 0, slice: { openStart: 1, openEnd: 1 } }]
        : shape < 0.6 ? [ins(from, from + Math.max(0, -delta), text)]
        : [del(from, from + Math.max(0, -delta))]
      const pastedTextLen = source === 'paste' || source === 'drop' || source === 'ai' ? (rnd() < 0.4 ? null : Math.floor(rnd() * 200)) : null
      arr.push(ev(t, source, delta, steps, pastedTextLen))
    }
    // Shuffle so the sort (and its stability on ties) is exercised.
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1))
      ;[arr[i], arr[j]] = [arr[j], arr[i]]
    }
    logs.push(arr)
  }
  return logs
}

/** Record a transaction the way useSessionRecorder does (EditSim's private rec). */
function record(s: EditSim, build: (tr: Transaction) => Transaction, source = 'input') {
  s.t += 800
  ;(s as unknown as { rec: (tr: Transaction, source: string) => void }).rec(build(s.state.tr), source)
}

/** Sessions recorded through a real ProseMirror editor. */
function recordedSessions(): Record<string, ServerEvent[]> {
  const a = new EditSim()
  a.type(S1)
  a.wait(4000)
  a.type(S2, 180)
  a.selectDelete(12)
  a.type('rewritten words ')
  a.undo()
  a.redo()
  a.backspace(5)
  a.paste('A quoted passage from the reading that the student pasted in.')
  a.wait(45_000)
  a.paste('An Ask AI answer inserted into the draft.', 'ai')
  a.type(S3, 120)
  const { bulletList, blockquote } = a.state.schema.nodes
  const range = a.state.doc.resolve(2).blockRange()!
  record(a, (tr) => tr.wrap(range, findWrapping(range, bulletList)!))
  a.wait(240_000)
  a.type(S4, 200)
  const qRange = a.state.doc.resolve(a.end()).blockRange()!
  record(a, (tr) => tr.wrap(qRange, findWrapping(qRange, blockquote)!))
  a.cut(5, 40)
  a.undo()

  const b = new EditSim()
  b.type(S1 + S2, 90)
  const at = b.find('grandmother')
  b.dragMove(at, at + 11, 3)
  b.sel(b.find('river'), b.find('river') + 5)
  b.paste('creek')
  b.type('\nNew paragraph after Enter.', 140)
  b.undo()
  b.undo()
  b.redo()

  const c = new EditSim()
  c.paste(S1 + S2 + S3, 'ai')
  c.type(' My own closing thought.', 160)

  return { recordedRevising: a.events, recordedDragAndUndo: b.events, recordedMostlyAi: c.events }
}

describe('stored session aggregate = projection of computeSessionMetrics', () => {
  const recorded = recordedSessions()
  const fuzz = fuzzLogs(400, 20261117)
  const all: [string, ServerEvent[]][] = [
    ...Object.entries(fixtures),
    ...Object.entries(recorded),
    ...fuzz.map((l, i) => [`fuzz${i}`, l] as [string, ServerEvent[]]),
  ]

  it('matches the retired hand copy on every log, so no stored value changes', () => {
    for (const [name, evs] of all) {
      const legacy = LEGACY(evs.map((e) => ({ ...e, pastedTextLen: e.pastedTextLen ?? null })))
      expect({ name, ...projection(evs) }).toEqual({ name, ...legacy })
    }
  }, 30_000)

  it('stores exactly the report numbers for every field the report shows', () => {
    for (const [name, evs] of all) {
      const m = computeSessionMetrics(evs)
      const agg = projection(evs)
      for (const k of REPORT_FIELDS) expect({ name, k, v: agg[k] }).toEqual({ name, k, v: m[k] })
    }
  }, 30_000)

  it('keeps the stored shape: exactly the session_metrics columns, nothing more', () => {
    expect(Object.keys(projection(fixtures.ai)).sort()).toEqual([...STORED_FIELDS].sort())
  })

  it('counts Ask AI text in the total so it does not inflate paste % (typed 3, paste 10, ai 40)', () => {
    const agg = projection(fixtures.ai)
    expect(computeSessionMetrics(fixtures.ai).aiChars).toBe(40)
    expect(agg.totalChars).toBe(53)
    expect(agg.pastePct).toBeCloseTo(10 / 53, 12)
  })

  it('aiChars is purely additive: an ai event otherwise behaves exactly like a non-text event', () => {
    const withAi = [...Object.entries(fixtures), ...Object.entries(recorded), ...fuzz.map((l, i) => [`fuzz${i}`, l] as const)]
      .filter(([, evs]) => evs.some((e) => e.source === 'ai'))
    expect(withAi.length).toBeGreaterThan(50)
    for (const [name, evs] of withAi) {
      const { aiChars, pauseLocations, ...rest } = computeSessionMetrics(evs)
      const relabeled = computeSessionMetrics(evs.map((e) => (e.source === 'ai' ? { ...e, source: 'format' } : e)))
      expect(aiChars).toBeGreaterThanOrEqual(0)
      expect(relabeled.aiChars).toBe(0)
      const { aiChars: _drop, pauseLocations: relabeledLocations, ...relabeledRest } = relabeled
      expect({ name, ...rest }).toEqual({ name, ...relabeledRest })
      // The one deliberate difference: like a paste, an Ask AI insert leaves
      // its last character before the cursor, so the display reading of a
      // pause after it (pauseLocations) can move between buckets. The same
      // pauses are counted.
      const total = (p: Record<string, number>) => Object.values(p).reduce((s, v) => s + v, 0)
      expect(total(pauseLocations)).toBe(total(relabeledLocations))
    }
  }, 30_000)
})

describe('server/lib/cohort.ts keeps no copy of the metric loop', () => {
  const src = readFileSync(new URL('../server/lib/cohort.ts', import.meta.url), 'utf8')
  // Narrow on purpose: other loops or timeouts in cohort.ts (caching, queues)
  // are fine; re-deriving a metric is not.
  it('delegates to the shared module', () => {
    expect(src).toMatch(/import\s*\{[^}]*\bcomputeSessionMetrics\b[^}]*\}\s*from\s*'\.\.\/\.\.\/src\/lib\/sessionMetrics'/)
    expect(src).toMatch(/export function computeAggregate\([^)]*\)[^{]*\{\s*return toSessionAggregate\(computeSessionMetrics\(\w+\)\)\s*\}/)
    expect(src).not.toMatch(/\binsertedText\b|\btypedActiveMs\b|\bACTIVE_CAP_MS\b|\bSITTING_GAP_MS\b|\bpastedTextLen\s*\?\?/)
  })
})

// ---------------------------------------------------------------------------
// upsertSessionMetrics against a fake node-postgres client: real drizzle builds
// the real SQL; the fake answers the SELECT the way Postgres would (heap order
// without ORDER BY, sorted with one) and captures the INSERT's values.
const fake = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown>>,
  queries: [] as string[],
  inserted: null as Record<string, unknown> | null,
}))

vi.mock('../server/db/client', async () => {
  const schema = await import('../server/db/schema')
  const { drizzle } = await import('drizzle-orm/node-postgres')
  const ident = (s: string) => s.replace(/"/g, '').split('.').pop()!
  const client = {
    async query(config: string | { text: string }, params: unknown[] = []) {
      const text = typeof config === 'string' ? config : config.text
      fake.queries.push(text)
      if (/^select/i.test(text)) {
        const cols = text.slice(6, text.search(/\sfrom\s/i)).split(',').map((c) => ident(c.trim()))
        let rows = [...fake.rows]
        const order = /order by (.+)$/i.exec(text)?.[1]
        if (order) {
          const keys = order.split(',').map((p) => ident(p.trim().split(/\s+/)[0]))
          rows.sort((a, b) => {
            for (const k of keys) {
              const x = a[k] as number | null
              const y = b[k] as number | null
              if (x === y) continue
              if (x == null) return 1 // Postgres: NULLS LAST for asc
              if (y == null) return -1
              return x < y ? -1 : 1
            }
            return 0
          })
        }
        return { rows: rows.map((r) => cols.map((c) => r[c])), fields: [] }
      }
      if (/^insert into "session_metrics"/i.test(text)) {
        const cols = /\(([^)]*)\)\s*values/i.exec(text)![1].split(',').map((c) => ident(c.trim()))
        const placeholders = /values\s*\(([^)]*)\)/i.exec(text)![1].split(',').map((p) => p.trim())
        fake.inserted = Object.fromEntries(cols.map((c, i) => {
          const m = /^\$(\d+)$/.exec(placeholders[i])
          return [c, m ? params[Number(m[1]) - 1] : placeholders[i]]
        }))
        return { rows: [], fields: [] }
      }
      throw new Error(`unexpected query: ${text}`)
    },
  }
  return { db: drizzle(client as never, { schema }), schema, pool: client }
})

describe('upsertSessionMetrics reads events in recording order', () => {
  it('a paste and a keystroke in the same millisecond: the stored wpm equals the report wpm', async () => {
    const { upsertSessionMetrics } = await import('../server/lib/cohort')
    const row = (id: number, ts: number, client_seq: number | null, source: string, steps: unknown[], pasted_text_len: number | null = null) =>
      ({ id, session_id: 's', ts, client_seq, source, delta: 1, steps, pasted_text_len })
    // Heap (id) order differs from recording order: the keystroke recorded
    // AFTER the paste (seq 3) was stored first (id 2).
    fake.rows = [
      row(1, 1_000, 1, 'input', [ins(1, 1, 'Hello there')]),
      row(2, 3_000, 3, 'input', [ins(30, 30, 'x')]),
      row(3, 3_000, 2, 'paste', [], 18),
      row(4, 3_200, 4, 'input', [ins(31, 31, 'y')]),
    ]
    // What the instructor report sees: GET /sessions/:id orders by ts, clientSeq, id.
    const reportOrder: ServerEvent[] = [fake.rows[0], fake.rows[2], fake.rows[1], fake.rows[3]].map((r) =>
      ({ id: r.id, sessionId: 's', ts: r.ts, source: r.source, delta: r.delta, steps: r.steps, pastedTextLen: r.pasted_text_len }) as ServerEvent)
    const report = computeSessionMetrics(reportOrder)
    const heapOrder = computeSessionMetrics([fake.rows[0], fake.rows[1], fake.rows[2], fake.rows[3]].map((r) =>
      ({ id: r.id, sessionId: 's', ts: r.ts, source: r.source, delta: r.delta, steps: r.steps, pastedTextLen: r.pasted_text_len }) as ServerEvent))
    expect(heapOrder.wpm).not.toBe(report.wpm) // the fixture really does depend on order

    const agg = await upsertSessionMetrics({ sessionId: '00000000-0000-4000-8000-000000000001', assignmentId: null, userId: null })
    expect(agg).toEqual(toSessionAggregate(report))
    expect(fake.queries[0]).toMatch(/order by "events"\."ts" asc, "events"\."client_seq" asc, "events"\."id" asc$/i)
    const stored = fake.inserted!
    for (const [col, k] of [['active_ms', 'activeMs'], ['elapsed_ms', 'elapsedMs'], ['typed_chars', 'typedChars'], ['paste_chars', 'pasteChars'],
      ['total_chars', 'totalChars'], ['typed_words', 'typedWords'], ['paste_pct', 'pastePct'], ['revisions', 'revisions'], ['sittings', 'sittings'], ['wpm', 'wpm']] as const) {
      expect({ col, v: Number(stored[col]) }).toEqual({ col, v: agg[k] })
    }
    expect(Number(stored.wpm)).toBe(report.wpm)
    // The dynamic import of server/lib/cohort (and the mocked db client) can
    // take over 5 s when the suite runs in parallel with other heavy files.
  }, 60_000)
})
