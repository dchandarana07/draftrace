/** A set-aside marker (source 'set_aside:<reason>', no steps, delta 0) stands
 *  for a change the student's device could not upload. It is a gap in the
 *  recording, not writing, so no measure of the writing may move because of
 *  it: typing cadence (Flag B features), automation patterns, the advisory
 *  flags, category time, the revision replay, and the event counts the list,
 *  the class CSV and the report's "Recorded:" line show. Only the report's
 *  "could not be uploaded" note counts it (reportEvidence.ts setAsideCount). */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { PgDialect } from 'drizzle-orm/pg-core'
import { EditSim, schema, S1, S2, S3 } from './helpers/editSim'
import { typingCadence } from '../src/lib/typingCadence'
import { computeAutomationPatterns } from '../src/lib/automationPatterns'
import { computeTypeDetection } from '../src/lib/typeDetection'
import { computeCategoryProcess } from '../src/lib/categoryProcess'
import { computeWritingProcess } from '../src/lib/writingProcess'
import { setAsideCount } from '../src/components/reportEvidence'
import { recordedEventFilter } from '../server/lib/eventCountSql'
import type { ServerEvent } from '../src/lib/api'

const marker = (ts: number, clientSeq: number, id = 9_000 + clientSeq) =>
  ({ id, sessionId: 's', ts, source: 'set_aside:too_large', delta: 0, steps: [], clientSeq, detectionPayload: null }) as unknown as ServerEvent
const key = (ts: number, pos: number, ch: string, i: number) =>
  ({ id: i, sessionId: 's', ts, source: 'input', delta: 1, clientSeq: i, steps: [{ stepType: 'replace', from: pos, to: pos, slice: { content: [{ type: 'text', text: ch }] } }], detectionPayload: null }) as unknown as ServerEvent

/** A marker after every `every`-th event, at that event's time, sequence numbers renumbered in stream order. */
function withMarkers(events: ServerEvent[], every: number): ServerEvent[] {
  const out: ServerEvent[] = []
  events.forEach((e, i) => {
    out.push(e)
    if (i % every === every - 1) out.push(marker(e.ts, 0, 20_000 + i))
  })
  return out.map((e, i) => ({ ...e, clientSeq: i + 1 }) as ServerEvent)
}

function stream(): ServerEvent[] {
  const s = new EditSim()
  s.type(S1)
  s.paste(S2)
  s.type(S3)
  s.backspace(4)
  return s.events.map((e, i) => ({ ...e, clientSeq: i + 1 })) as unknown as ServerEvent[]
}

describe('set-aside markers are left out of every measure of the writing', () => {
  const plain = stream()
  const marked = withMarkers(plain, 7)

  it('typing cadence: a marker between keystrokes neither ends a run nor a word', () => {
    const run: ServerEvent[] = []
    for (let i = 0; i < 10; i++) run.push(key(i * 200, 1 + i, 'x', i + 1))
    const withM = [...run.slice(0, 5), marker(900, 6), ...run.slice(5).map((e) => ({ ...e, clientSeq: (e as { clientSeq: number }).clientSeq + 1 }) as ServerEvent)]
    expect(typingCadence(withM)).toEqual(typingCadence(run))
    expect(typingCadence(marked)).toEqual(typingCadence(plain))
  })

  it('automation patterns and the advisory flags', () => {
    expect(computeAutomationPatterns(marked, { includeExperimentalPassages: true })).toEqual(computeAutomationPatterns(plain, { includeExperimentalPassages: true }))
    expect(computeTypeDetection(marked, { totalWords: 60 })).toEqual(computeTypeDetection(plain, { totalWords: 60 }))
  })

  it('category time: a marker is no step in the active-time chain', () => {
    const totals = { typed: { words: 1, sentences: 0 } } as never
    const a = [key(0, 1, 'a', 1), key(25_000, 2, 'b', 3)]
    const b = [key(0, 1, 'a', 1), marker(10_000, 2), key(25_000, 2, 'b', 3)]
    expect(computeCategoryProcess(b, [], totals, [])).toEqual(computeCategoryProcess(a, [], totals, []))
  })

  it('the revision replay counts and pauses the same, and a stand-in time cannot make it noncausal', () => {
    expect(computeWritingProcess(schema, marked)).toEqual(computeWritingProcess(schema, plain))
    // A marker whose time is a stand-in (later than the next change's) must not void the analysis.
    const late = [...plain.slice(0, 3), marker(plain[5].ts + 1, 0), ...plain.slice(3)].map((e, i) => ({ ...e, clientSeq: i + 1 }) as ServerEvent)
    expect(computeWritingProcess(schema, late).reason).toBeUndefined()
  })

  it('event counts: the list and the CSV count every event but markers; the report counts markers apart', () => {
    const { sql, params } = new PgDialect().sqlToQuery(recordedEventFilter)
    expect(sql).toBe(`"events"."source" not like 'set_aside%'`)
    expect(params).toEqual([])
    const instructor = readFileSync('server/routes/instructor.ts', 'utf8')
    // Both event_count queries (the submissions list and the class summary CSV).
    expect(instructor.match(/n: sql<number>`count\(\*\) filter \(where \$\{recordedEventFilter\}\)::int`\.as\('n'\)/g)).toHaveLength(2)
    expect(instructor).not.toMatch(/n: sql<number>`count\(\*\)::int`/)
    const detail = readFileSync('src/pages/InstructorDetail.tsx', 'utf8')
    expect(detail).toContain('snapshotCountText(detail.events.length - setAsideCount(detail.events),')
    expect(detail).toContain('events: detail.events.length - setAsideCount(detail.events),')
    expect(setAsideCount(marked)).toBe(marked.length - plain.length)
  })
})
