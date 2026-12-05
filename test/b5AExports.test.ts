/** Export files (server/lib/exportPackage.ts):
 *   - negative numbers stay numbers; formula-looking text is still guarded
 *   - the raw dump never carries the quiz's entry token
 *   - submit_trigger (manual | time | sweeper) in summary.csv, typeflow.csv
 *     and the raw dump, derived from timing; auto_submitted is unchanged */
import { describe, expect, it, vi } from 'vitest'

vi.mock('../server/db/client', async () => ({ db: {}, schema: await import('../server/db/schema'), pool: {} }))
const pkg = await import('../server/lib/exportPackage')
const { submitTrigger, timeUp, TIME_UP_SKEW_MS } = await import('../server/lib/submitTrigger')
const { snapshotsToKeep } = await import('../server/lib/reportSnapshots')

const lines = (csv: string) => csv.split('\r\n').filter(Boolean)

describe('CSV numbers and the formula guard (item 8)', { timeout: 60_000 }, () => {
  it('a deletion row keeps size_delta -1 and a backwards clock keeps a negative gap', () => {
    const out = lines(pkg.timeflowCsv({
      events: [
        { id: 1, ts: 1_700_000_000_000, source: 'input', delta: 5, steps: [], pastedTextLen: null, detectionPayload: null },
        { id: 2, ts: 1_700_000_000_700, source: 'input', delta: -1, steps: [], pastedTextLen: null, detectionPayload: null },
        { id: 3, ts: 1_700_000_000_400, source: 'input', delta: -2, steps: [], pastedTextLen: null, detectionPayload: null },
      ] as never,
    }))
    expect(out[2].split(',')).toEqual(['2023-11-14T22:13:20.700Z', '0.7', 'input', '', '-1', '', '700', ''])
    expect(out[3].split(',')[6]).toBe('-300')
    expect(out.join('\n')).not.toContain("'-")
  })

  it('an Ask AI question asked before the first edit has t_plus_s -40.0', () => {
    const t0 = Date.parse('2026-11-20T10:00:40.000Z')
    const out = lines(pkg.askaiCsv({
      submission: null,
      events: [{ id: 1, ts: t0, source: 'input', steps: [], receivedAt: new Date(t0) }] as never,
      chat: [{ id: 'm1', role: 'user', content: 'What does the prompt mean?', createdAt: new Date(t0 - 40_000), aiLevel: 'coach', aiModel: null }] as never,
    }))
    const head = out[0].split(',')
    const row = out[1].split(',')
    expect(row[head.indexOf('t_plus_s')]).toBe('-40.0')
  })

  it('text that a spreadsheet would run is still prefixed', () => {
    const rows = [
      { sessionId: 's1', userId: 'u1', name: '=1+1', startedAt: null, submittedAt: null, autoSubmitted: null, replayMismatch: null, eventCount: 0, pasteCount: 0, aiInserts: 0, focusLosses: 0, lateEvents: 0, lateArrivals: 0, typedChars: null, pasteChars: null, wpm: null, activeMs: null, elapsedMs: null, revisions: null, sittings: null, catWords: null, catEngineVersion: null, aiCondition: null, noticeVersion: null, noticeMode: null, noticeVariant: null },
    ]
    for (const name of ['=1+1', '-2+3', '@SUM(A1)', '+cmd', '-1+cmd|x', '-', '1-1']) {
      const cell = lines(pkg.summaryCsv([{ ...rows[0], name }], { blind: false }))[1].split(',')[0]
      expect(cell).toBe(name === '1-1' ? '1-1' : `'${name}`)
    }
    for (const n of ['-1', '-40.0', '+3', '2e-3', '-1.5E+2']) {
      expect(lines(pkg.summaryCsv([{ ...rows[0], name: n }], { blind: false }))[1].split(',')[0]).toBe(n)
    }
  })

  it('the README tells analysts about the change', () => {
    expect(pkg.PACKAGE_README).toMatch(/leading\s+apostrophe/)
  })
})

describe('raw dump assignment (item 11)', { timeout: 60_000 }, () => {
  it('keeps the settings and leaves out the entry token', () => {
    const a = { id: 'a1', title: 'Quiz', instructions: 'Go', questions: [{ prompt: 'Q1' }], timeLimitMin: 30, blind: true, aiEnabled: false, aiLevel: 'coach', policy: null, entryToken: 'SECRET-LINK-TOKEN', mode: 'quiz' }
    const out = pkg.rawAssignment(a as never)
    const json = JSON.stringify(out)
    expect(json).not.toContain('SECRET-LINK-TOKEN')
    expect(out).not.toHaveProperty('entryToken')
    expect(out).toMatchObject({ id: 'a1', title: 'Quiz', questions: [{ prompt: 'Q1' }], timeLimitMin: 30, blind: true, aiEnabled: false, mode: 'quiz' })
  })

  it('rawExport builds the assignment through rawAssignment', async () => {
    const { readFileSync } = await import('node:fs')
    const src = readFileSync('server/lib/exportPackage.ts', 'utf8')
    const body = src.slice(src.indexOf('export async function* rawExport('))
    expect(body).toMatch(/const assignment = row \? rawAssignment\(row\) : null/)
    expect(body).toMatch(/"assignment":\$\{JSON\.stringify\(assignment \?\? null\)\}/)
  })
})

describe('submit_trigger (item 29)', { timeout: 60_000 }, () => {
  const deadline = new Date('2026-11-20T05:25:50.089Z')
  it('classifies the audit case (page handed in 0.2 s after the deadline) as time', () => {
    const s = { deadlineAt: deadline, submittedAt: new Date('2026-11-20T05:25:50.290Z'), autoSubmitted: false }
    expect(timeUp(s)).toBe(true)
    expect(submitTrigger(s)).toBe('time')
  })
  it('manual with time left, sweeper for a server seal, blank when not submitted, untimed is manual', () => {
    expect(submitTrigger({ deadlineAt: deadline, submittedAt: new Date(deadline.getTime() - TIME_UP_SKEW_MS - 1), autoSubmitted: false })).toBe('manual')
    expect(submitTrigger({ deadlineAt: deadline, submittedAt: new Date(deadline.getTime() - TIME_UP_SKEW_MS), autoSubmitted: false })).toBe('time')
    expect(submitTrigger({ deadlineAt: deadline, submittedAt: new Date(deadline.getTime() + 90_000), autoSubmitted: true })).toBe('sweeper')
    expect(timeUp({ deadlineAt: deadline, submittedAt: new Date(deadline.getTime() + 90_000), autoSubmitted: true })).toBe(false)
    expect(submitTrigger({ deadlineAt: deadline, submittedAt: null, autoSubmitted: null })).toBe('')
    expect(submitTrigger({ deadlineAt: null, submittedAt: new Date(), autoSubmitted: false })).toBe('manual')
  })

  it('summary.csv appends submit_trigger after the conditions and leaves auto_submitted alone', () => {
    // Later columns go after it (the review columns, 2026-11-22).
    expect(pkg.SUMMARY_CSV_HEADER.indexOf('submit_trigger')).toBe(pkg.SUMMARY_CSV_HEADER.indexOf('attention_definition') + 1)
    expect(pkg.SUMMARY_CSV_HEADER.indexOf('auto_submitted')).toBe(4)
    const base = { sessionId: 's1', userId: 'u1', name: 'Ada', startedAt: new Date(deadline.getTime() - 60_000), submittedAt: new Date('2026-11-20T05:25:50.290Z'), deadlineAt: deadline, autoSubmitted: false, replayMismatch: false, eventCount: 0, pasteCount: 0, aiInserts: 0, focusLosses: 0, lateEvents: 0, lateArrivals: 0, typedChars: null, pasteChars: null, wpm: null, activeMs: null, elapsedMs: null, revisions: null, sittings: null, catWords: null, catEngineVersion: null, aiCondition: null, noticeVersion: null, noticeMode: null, noticeVariant: null }
    const [head, row] = lines(pkg.summaryCsv([base], { blind: false })).map((l) => l.split(','))
    expect(row[head.indexOf('auto_submitted')]).toBe('no')
    expect(row[head.indexOf('submit_trigger')]).toBe('time')
  })

  it('typeflow.csv has submit_trigger next to auto_submitted', () => {
    const out = lines(pkg.typeflowCsv({
      session: { id: 's1', startedAt: new Date(deadline.getTime() - 60_000), submittedAt: new Date(deadline.getTime() + 100), deadlineAt: deadline, aiCondition: null, noticeVersion: null, noticeMode: null, noticeVariant: null },
      user: { name: 'Ada', handle: 'h' },
      submission: { autoSubmitted: false, replayMismatch: null },
      events: [], cats: [], chat: [], snapshots: [], sources: [],
    } as never)).map((l) => l.split(','))
    const i = out.findIndex((r) => r[0] === 'auto_submitted')
    expect(out[i]).toEqual(['auto_submitted', 'no'])
    expect(out[i + 1]).toEqual(['submit_trigger', 'time'])
  })
})

describe('report snapshot dedupe (item 41)', { timeout: 60_000 }, () => {
  it('keeps the first of a run with no edit between, and any copy after an edit', () => {
    const m = (id: string, ts: number, hash: string, bytes = 10) => ({ id, ts, hash, bytes })
    const { keep, dropped, bytes } = snapshotsToKeep(
      [m('a', 0, 'E'), m('b', 30, 'E'), m('c', 60, 'X'), m('d', 90, 'X'), m('e', 120, 'X'), m('f', 150, 'X', 11)],
      [100, 45],
    )
    // b: same as a, no event in (0,30]. d: same as c, none in (60,90]. e: an
    // event at 100 lies between d's keeper c and e. f: same hash, other size.
    expect(keep.map((k) => k.id)).toEqual(['a', 'c', 'e', 'f'])
    expect(dropped).toBe(2)
    expect(bytes).toBe(41)
  })
  it('an event exactly at the kept snapshot ts does not separate the copies', () => {
    const { keep } = snapshotsToKeep([{ id: 'a', ts: 10, hash: 'E', bytes: 1 }, { id: 'b', ts: 20, hash: 'E', bytes: 1 }], [10])
    expect(keep.map((k) => k.id)).toEqual(['a'])
  })
})
