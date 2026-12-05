import { describe, expect, it } from 'vitest'
import { createElement, Fragment } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { NoteLine } from '../src/code/ui/Insertions'
import type { CodeEvent, NoteEvent } from '../src/lib/code/protocol'
import { WORKSPACE_FACTS } from '../src/lib/code/protocol'
import { runnableFiles, testOutcome } from '../src/code/instructorRun'
import { beyondWords, claimWords, recordTestBound, summaryTestClaim, testClaim, visibleTestCount } from '../src/code/testClaims'
import { sealChip, sealLimit, sealWords } from '../src/code/sealLimit'
import { buildIndex } from '../src/code/attemptIndex'
import { attemptLimits } from '../src/code/ui/Limits'
import { describeEvent } from '../src/code/ui/describe'
import { Timeline, runTone } from '../src/code/ui/Timeline'
import { Legend, OriginBar } from '../src/code/ui/OriginSummary'
import { COUNTED_ORIGINS, ORIGIN_META, originMeans } from '../src/code/originMeta'
import { checksAttempt, claimsAttempt, lateAttempt, rosterFixture, stoppedTestsAttempt, typedAttempt } from '../src/code/fixtures/attempts'
import { boundTestClaims, summarize } from '../src/lib/code/summary'
import { OUTPUT_NOT_KEPT } from '../src/lib/code/runUpload'

const STATS_TESTS = [
  { name: 'a', stdin: '', expected: '' },
  { name: 'b', stdin: '', expected: '' },
  { name: 'h', stdin: '', expected: '', hidden: true },
]

describe('test claims on the record pages', () => {
  it('bounds a reported count by the tests students are shown', () => {
    expect(visibleTestCount(STATS_TESTS)).toBe(2)
    expect(testClaim(undefined, undefined, 2)).toBeNull()
    expect(testClaim(2, 0, 2, { status: 'ok' })).toEqual({ kind: 'counts', passed: 2, failed: 0, ran: 2, total: null, complete: true })
    expect(testClaim(50, 0, 2)).toEqual({ kind: 'beyond', passed: 50, failed: 0, visibleTests: 2 })
  })

  it('reads the server bound on a summary, and bounds an old one when the count is known', () => {
    const base = summarize({ 'a.py': '' }, [])
    const forged = { ...base, testsPassed: 50, testsFailed: 0 }
    expect(summaryTestClaim(boundTestClaims(forged, 2))).toEqual({ kind: 'beyond', passed: 50, failed: 0, visibleTests: 2 })
    expect(summaryTestClaim(forged, 2)?.kind).toBe('beyond')
    expect(summaryTestClaim({ ...base, testsPassed: 1, testsFailed: 1 })).toEqual({ kind: 'counts', passed: 1, failed: 1, ran: 2, total: null, complete: null })
  })

  it('never states a forged count as a result anywhere on the record', () => {
    const rec = claimsAttempt()
    const index = buildIndex(rec.starter, rec.events, { receivedAt: rec.receivedAt, runOutputs: rec.runs, visibleTests: visibleTestCount(rec.config.tests) })
    const forged = index.runs[index.runs.length - 1]
    expect(runTone(forged, index.visibleTests)).toEqual({ shape: 'other', label: 'tests: reported 12 of 12 passed' })
    expect(runTone(index.runs[0], index.visibleTests).label).toBe('tests: 0 of 2 passed')
    const end = rec.events.find((e) => e.type === 'run.end' && e.runId === forged.runId)!
    expect(describeEvent(end, () => null, index.visibleTests)).toMatch(/reported 12 of 12 tests passed, more tests than the 2 students are shown now/)
    const keys = attemptLimits(index, rec).map((l) => l.key)
    expect(keys).toContain('tests-beyond')
    expect(keys).toContain('output-not-kept')
    expect(index.runs.filter((r) => r.output?.detail === OUTPUT_NOT_KEPT)).toHaveLength(2)
  })

  it('states late arrivals once, from receipt time', () => {
    const rec = lateAttempt()
    expect(rec.late?.afterDeadline?.events).toBeGreaterThan(0)
    expect(rec.late?.afterClose?.firstSeq).toBe(rec.late?.afterDeadline?.firstSeq)
    const index = buildIndex(rec.starter, rec.events, { receivedAt: rec.receivedAt })
    expect(attemptLimits(index, rec).filter((l) => l.key === 'late-arrivals')).toHaveLength(1)
  })

  it('gives the roster several attempts under one typed name, with live and pending summaries', () => {
    const rows = rosterFixture([claimsAttempt()]).attempts
    const mei = rows.filter((r) => r.studentName === 'Mei Lin')
    expect(mei.length).toBe(3)
    expect(mei.every((r) => r.sameNameAttempts === 3 && r.nameTyped)).toBe(true)
    expect(mei.some((r) => r.summaryPending && r.summary === null)).toBe(true)
    expect(mei.some((r) => r.summary && (r.summaryAsOfSeq ?? 0) < r.events)).toBe(true)
    expect(summaryTestClaim(rows.find((r) => r.id === 'att-claims')!.summary!)?.kind).toBe('beyond')
  })
})

describe('a test run that did not run every test', () => {
  const run = (end: Record<string, unknown>) => ({ runId: 'r', idx: 0, seq: 1, ts: 0, entry: 'main.py', language: 'python', tests: true, output: null, end: { idx: 1, ms: 900, ...end } }) as never
  const runEnd = (end: Record<string, unknown>) => ({ type: 'run.end', seq: 2, ts: 1, runId: 'r', ms: 900, ...end }) as never

  it('says how many of the tests ran, and a stopped run never gets the pass glyph', () => {
    // Five tests, stopped after two passed (Stop, or time up).
    const stopped = runTone(run({ status: 'stopped', passed: 2, failed: 0, total: 5 }), 5)
    expect(stopped.shape).not.toBe('tests-pass')
    expect(stopped.label).toBe('tests stopped: 2 of 5 run, 2 passed')
    expect(describeEvent(runEnd({ status: 'stopped', passed: 2, failed: 0, total: 5 }), () => null, 5)).toBe('The test run was stopped after under a second; the browser reported 2 of 5 tests run, 2 passed')
    // A full pass still reads as one.
    expect(runTone(run({ status: 'ok', passed: 5, failed: 0, total: 5 }), 5)).toEqual({ shape: 'tests-pass', label: 'tests: 5 of 5 passed' })
  })

  it('reads a stopped run recorded before runs said how many tests they set out to run as not known to be complete', () => {
    const old = runTone(run({ status: 'stopped', passed: 2, failed: 0 }), 5)
    expect(old.shape).not.toBe('tests-pass')
    expect(old.label).not.toMatch(/2 of 2/)
    expect(old.label).toBe('tests stopped: 2 run, 2 passed')
    // An old run that was not stopped ran every test.
    expect(runTone(run({ status: 'ok', passed: 2, failed: 0 }), 5)).toEqual({ shape: 'tests-pass', label: 'tests: 2 of 2 passed' })
  })

  it('never draws the pass glyph for a run of no tests, nor for a total beyond the visible tests', () => {
    expect(runTone(run({ status: 'ok', passed: 0, failed: 0, total: 0 }), 5).shape).not.toBe('tests-pass')
    expect(runTone(run({ status: 'ok', passed: 0, failed: 0 }), 5).shape).not.toBe('tests-pass')
    expect(testClaim(2, 0, 2, { total: 9 })?.kind).toBe('beyond')
  })

  it('words every run ending as a sentence', () => {
    expect(describeEvent(runEnd({ status: 'stopped' }), () => null)).toBe('The run was stopped after under a second')
    expect(describeEvent(runEnd({ status: 'timeout' }), () => null)).toBe('The run reached its time limit after under a second')
    expect(describeEvent(runEnd({ status: 'crashed' }), () => null)).toBe('The runner crashed after under a second')
    expect(describeEvent(runEnd({ status: 'ok' }), () => null)).toBe('The run ended without an error after under a second')
    expect(runTone(run({ status: 'stopped' })).label).toBe('stopped before it finished')
  })

  it('on the roster, a summary without the planned count is never written as a fraction', () => {
    const base = summarize({ 'a.py': '' }, [])
    expect(summaryTestClaim({ ...base, testsPassed: 2, testsFailed: 0 })).toMatchObject({ kind: 'counts', ran: 2, total: null, complete: null })
    expect(summaryTestClaim({ ...base, testsPassed: 2, testsFailed: 0, testsTotal: 5 } as never)).toMatchObject({ kind: 'counts', ran: 2, total: 5, complete: false })
    expect(claimWords(summaryTestClaim({ ...base, testsPassed: 2, testsFailed: 0, testsTotal: 5 } as never)!)).toBe('2 of 5 run, 2 passed')
    expect(claimWords(summaryTestClaim({ ...base, testsPassed: 2, testsFailed: 0 })!)).toBe('2 run, 2 passed')
  })

  it('records how many tests a run set out to run', () => {
    const rec = stoppedTestsAttempt()
    const ends = rec.events.filter((e) => e.type === 'run.end' && e.passed !== undefined)
    expect(ends.length).toBeGreaterThan(0)
    const index = buildIndex(rec.starter, rec.events, { runOutputs: rec.runs, visibleTests: visibleTestCount(rec.config.tests) })
    const last = index.runs[index.runs.length - 1]
    expect(last.end?.total).toBe(2)
    expect(runTone(last, index.visibleTests).shape).not.toBe('tests-pass')
  })
})

describe('what the server checked about the record itself', () => {
  it('states refused work, edits of an unrecorded shape, workspace notes that do not hold, and where analysis stopped', () => {
    const rec = checksAttempt()
    const index = buildIndex(rec.starter, rec.events, { receivedAt: rec.receivedAt, noteChecks: rec.workspaceNoteChecks })
    const notes = attemptLimits(index, rec)
    const keys = notes.map((l) => l.key)
    for (const k of ['refused', 'shapes', 'notes-not-held']) expect(keys).toContain(k)
    expect([...index.noteChecks.values()]).toEqual([false, null])
    expect(index.summary.unlinkedExternalPastes).toBe(1)
    const limited = { ...index, summary: { ...index.summary, analysisLimitedAt: 40 } }
    expect(attemptLimits(limited, rec).map((l) => l.key)).toContain('analysis-limited')
    const row = rosterFixture([rec]).attempts.find((r) => r.id === 'att-checks')!
    expect(row.refused?.events).toBe(3)
    expect(row.summary?.unproducedShapes?.events).toBe(1)
    expect(row.summary?.workspaceNotes).toEqual({ held: 0, notHeld: 1, unknown: 1 })
  })
})

describe('limits the record page states only when they happened', () => {
  const plain = (n: unknown) => renderToStaticMarkup(createElement(Fragment, null, n as never)).replace(/<[^>]+>/g, '')

  it('an "already in the files" note the server could not check because the replay broke says so, on the note and in the list', () => {
    const rec = checksAttempt()
    const checks = rec.workspaceNoteChecks!.map((c, k) => (k === 1 ? { ...c, fact: 'in-files' as const } : c))
    const broke = { ...rec, workspaceNoteChecks: checks }
    const index = buildIndex(broke.starter, broke.events, { receivedAt: broke.receivedAt, noteChecks: checks })
    const entry = attemptLimits(index, broke).find((l) => l.key === 'notes-replay-broke')
    expect(entry).toBeDefined()
    expect(plain(entry!.text)).toBe(`One note marked as written by the workspace says the pasted text was already in the files, but the record stops replaying before that paste (first: event ${checks[1].seq}), so the server could not check it. It is not counted as holding or not holding.`)
    // Not for the facts whose "could not check" has the other reason, nor for notes past the server's work limit.
    expect(attemptLimits(buildIndex(rec.starter, rec.events, { noteChecks: rec.workspaceNoteChecks }), rec).map((l) => l.key)).not.toContain('notes-replay-broke')
    const limited = { ...rec, workspaceNoteChecks: checks.map((c, k) => (k === 1 ? { ...c, unchecked: true as const } : c)) }
    expect(attemptLimits(index, limited).map((l) => l.key)).not.toContain('notes-replay-broke')

    const note = (fact: 'in-files' | 'instructions'): NoteEvent => ({ seq: 9, ts: 9, type: 'note', by: 'workspace', fact, ref: 5, kind: WORKSPACE_FACTS[fact].kind, text: WORKSPACE_FACTS[fact].text })
    const line = (fact: 'in-files' | 'instructions') => renderToStaticMarkup(createElement(NoteLine, { note: note(fact), viewer: 'instructor', check: null }))
    expect(line('in-files')).toContain('The server could not check this: the record stops replaying before this paste.')
    expect(line('in-files')).not.toContain('the workspace showed more than the server keeps')
    expect(line('instructions')).toContain('The server could not check this: the workspace showed more than the server keeps.')
  })

  it('an undo the replay could not match within the history it keeps for the file is stated, with where', () => {
    let seq = 0
    const ev = (o: number, r: string, t: string, kind: 'paste.external' | 'delete' | 'undo'): CodeEvent => ({ seq: ++seq, ts: seq * 100, type: 'edit', file: 'a.py', changes: [{ o, r, t }], cause: { kind } })
    const pasted = 'x'.repeat(501)
    const events = [ev(0, '', pasted, 'paste.external')]
    for (let i = 0; i < 501; i++) events.push(ev(500 - i, 'x', '', 'delete'))
    events.push(ev(0, '', pasted, 'undo'))
    const index = buildIndex({ 'a.py': '' }, events)
    expect(index.limits.beyondHistory).toEqual({ first: 503, count: 1 })
    const entry = attemptLimits(index, typedAttempt()).find((l) => l.key === 'undo-beyond-history')
    expect(plain(entry!.text)).toBe('One undo or redo could not be matched to the edits it reverses within the part of the file’s history the record keeps, at most its newest 500 edits (first: event 503). What it brought back is labelled unknown, rather than keep its earlier label.')
    // An ordinary record says nothing of it.
    const rec = typedAttempt()
    expect(attemptLimits(buildIndex(rec.starter, rec.events), rec).map((l) => l.key)).not.toContain('undo-beyond-history')
  })
})

describe('instructor test run', () => {
  it('leaves out files the runner refuses, by name, and refuses only what cannot run', () => {
    const r = runnableFiles({ 'main.py': 'print(1)', 'notes (old)!.txt': 'x' }, 'main.py')
    expect(r.blocked).toBeNull()
    expect(Object.keys(r.files)).toEqual(['main.py'])
    expect(r.left).toEqual([{ path: 'notes (old)!.txt', why: 'the code runner does not accept this file name' }])
    expect(runnableFiles({ 'my main!.py': 'x' }, 'my main!.py').blocked).toMatch(/^my main!\.py cannot be run: the code runner does not accept this file name\.$/)
    expect(runnableFiles({ 'a.py': 'x' }, 'main.py').blocked).toMatch(/main\.py is not among the files/)
    const big = 'x'.repeat(900_000)
    expect(runnableFiles(Object.fromEntries(Array.from({ length: 6 }, (_, k) => [`f${k}.py`, big])), 'f0.py').blocked).toMatch(/5\.4 MB together; the code runner takes at most 5 MB/)
  })

  it('a crash after the program started did not pass; only a runner that never started gives no result', () => {
    const base = { expected: '1\n', actual: '', error: null, seconds: 10, detail: null, stoppedHere: false }
    expect(testOutcome({ ...base, status: 'crashed', started: true })).toMatchObject({ passed: false })
    expect(testOutcome({ ...base, status: 'crashed', started: true }).note).toMatch(/runs out of memory/)
    expect(testOutcome({ ...base, status: 'crashed', started: false })).toMatchObject({ passed: null })
    expect(testOutcome({ ...base, status: 'stopped', started: true })).toMatchObject({ passed: false })
    expect(testOutcome({ ...base, status: 'stopped', started: true, stoppedHere: true })).toMatchObject({ passed: null })
    expect(testOutcome({ ...base, status: 'timeout', started: true })).toMatchObject({ passed: false })
    expect(testOutcome({ ...base, status: 'ok', started: true, actual: '1' })).toEqual({ passed: true, note: null })
  })
})

describe('words for what the capture layer now records', () => {
  it('names the new details in plain words', async () => {
    const { detailWords } = await import('../src/code/originMeta')
    expect(detailWords('unrecorded file')).toMatch(/^the file was outside what the record can hold for a while .*so how this text got there was not recorded$/)
    expect(detailWords('indentation')).toBe('indentation the editor rewrote while typing')
    expect(detailWords('input method')).toMatch(/^the input method put in more characters than keys were pressed in it/)
  })

  it('describes input-method text, predicted text and rewritten indentation as such', () => {
    const at = (cause: object, t = 'こんにちは') => ({ type: 'edit', seq: 1, ts: 1, file: 'a.py', changes: [{ o: 0, r: '', t }], cause }) as never
    expect(describeEvent(at({ kind: 'type.ime' }), () => 1)).toBe('Typed “こんにちは” through an input method in a.py, line 1')
    expect(describeEvent(at({ kind: 'completion', detail: 'input method' }), () => 1)).toBe('The input method put in “こんにちは” in a.py, line 1, more characters than keys were pressed in it')
    expect(describeEvent(at({ kind: 'auto', detail: 'indentation' }, '    '), () => 3)).toBe('The editor rewrote the indentation while typing in a.py, line 3')
    expect(describeEvent(at({ kind: 'type' }, 'x'), () => 1)).toBe('Typed “x” in a.py, line 1')
  })
})

describe('round 3 review: the record page and the roster say the same', () => {
  it('bounds a sealed attempt’s test claims by the tests shown at seal, after the tests are edited', () => {
    // Sealed with 2 visible tests, the run reported 2 of 2; the instructor later hides one.
    const events = [
      { seq: 1, ts: 1, type: 'run', runId: 'r1', language: 'python', entry: 'main.py', tests: true },
      { seq: 2, ts: 2, type: 'run.end', runId: 'r1', status: 'ok', ms: 5, passed: 2, failed: 0, total: 2 },
    ] as never[]
    const sealed = { ...boundTestClaims(summarize({ 'main.py': '' }, events), 2), basis: { asOf: 'seal' as const, at: '', lockAt: null, deadlineAt: null, visibleTests: 2 } }
    const roster = summaryTestClaim(sealed)
    const record = { basis: sealed.basis, config: { tests: [{ name: 'a', stdin: '', expected: '' }, { name: 'b', stdin: '', expected: '', hidden: true }] } }
    const bound = recordTestBound(record)
    expect(bound).toEqual({ visibleTests: 2, asOf: 'seal' })
    const index = buildIndex({ 'main.py': '' }, events, { visibleTests: bound.visibleTests, visibleTestsAsOf: bound.asOf })
    const end = index.runs[0].end!
    const page = testClaim(end.passed, end.failed, index.visibleTests, { total: end.total, status: end.status })
    expect(page).toEqual(roster)
    expect(claimWords(page!)).toBe('2 of 2 passed')
    expect(runTone(index.runs[0], index.visibleTests).shape).toBe('tests-pass')
    // A live record is bounded by the tests as they are now, and says so.
    expect(recordTestBound({ basis: { ...sealed.basis, asOf: 'now' }, config: record.config })).toEqual({ visibleTests: 1, asOf: 'now' })
    const beyond = testClaim(3, 0, 2) as Extract<NonNullable<ReturnType<typeof testClaim>>, { kind: 'beyond' }>
    expect(beyondWords(beyond, 'seal')).toMatch(/showed students when the attempt was submitted/)
    expect(beyondWords(beyond)).toMatch(/shows students now/)
    expect(describeEvent(events[1] as never, () => null, 1, 'seal')).toMatch(/students were shown when the attempt was submitted/)
  })

  it('names the limit of an automatic submit the server took a few seconds before it', () => {
    const deadline = '2026-11-18T10:00:00.000Z'
    expect(sealLimit(deadline, null, '2026-11-18T09:59:57.000Z')).toEqual({ kind: 'time-limit', at: deadline })
    expect(sealChip(sealLimit(deadline, null, '2026-11-18T09:59:57.000Z'))).toBe('Sealed at time limit')
    // Earlier than the server would take an automatic submit: not that limit's.
    expect(sealLimit(deadline, null, '2026-11-18T09:59:54.000Z')).toBeNull()
    expect(sealLimit(deadline, '2026-11-18T09:59:58.000Z', '2026-11-18T09:59:57.000Z')).toEqual({ kind: 'close', at: '2026-11-18T09:59:58.000Z' })
  })
})

describe('round 3 challenger: what the record page shows', () => {
  const ws = (seq: number, ref: number) => ({ seq, ts: seq, type: 'note', by: 'workspace', fact: 'in-files', ref, kind: 'other', text: 'Noted by the workspace: the same text was already in the workspace files when it was pasted.' })
  it('marks a workspace note past the server’s limit on notes as not checked, not as an older server’s silence', () => {
    const events = [
      { seq: 1, ts: 1, type: 'edit', file: 'main.py', changes: [{ o: 0, r: '', t: 'abcdef' }], cause: { kind: 'paste.external' } },
      ws(2, 1), ws(3, 1),
    ] as never[]
    const index = buildIndex({ 'main.py': '' }, events, {
      noteChecks: [{ seq: 2, held: false }],
      noteChecksLimited: { notes: 2, checked: 1, firstUncheckedSeq: 3 },
    })
    expect(index.noteChecks.get(2)).toBe(false)
    expect(index.noteChecks.get(3)).toBe('unchecked')
    // Without a limit, a note the server gave no answer for stays unanswered (an older server).
    expect(buildIndex({ 'main.py': '' }, events, { noteChecks: [{ seq: 2, held: false }] }).noteChecks.get(3)).toBeUndefined()
  })

  it('shows a paste’s notes on every row of that paste', () => {
    const events = [
      { seq: 1, ts: 1, type: 'paste', file: 'main.py', pasteId: 'p1', origin: 'external', chars: 5 },
      { seq: 2, ts: 2, type: 'edit', file: 'main.py', pasteId: 'p1', changes: [{ o: 0, r: '', t: 'hello' }], cause: { kind: 'paste.external', detail: 'find and replace' } },
      { seq: 3, ts: 3, type: 'edit', file: 'main.py', changes: [{ o: 5, r: '', t: '\n' }], cause: { kind: 'type' } },
      { seq: 4, ts: 4, type: 'edit', file: 'main.py', pasteId: 'p1', changes: [{ o: 6, r: '', t: 'hello' }], cause: { kind: 'paste.external', detail: 'find and replace' } },
      { seq: 5, ts: 5, type: 'note', by: 'student', ref: 2, kind: 'documentation' },
    ] as never[]
    const index = buildIndex({ 'main.py': '' }, events)
    expect(index.summary.externalPastes).toBe(1)
    expect(index.summary.notedPastes).toBe(1)
    const rows = index.insertions.filter((i) => i.pasteId === 'p1')
    expect(rows).toHaveLength(2)
    expect(rows.every((r) => r.notes.length === 1)).toBe(true)
  })

  it('says a seal a few seconds before the limit came as the limit ended, not after it', () => {
    const l = sealLimit('2026-11-18T10:00:00.000Z', null, '2026-11-18T09:59:57.000Z')
    expect(sealWords(l, '2026-11-18T09:59:57.000Z')).toMatch(/^sealed .*, as the time limit ended \(/)
    expect(sealWords(sealLimit('2026-11-18T10:00:00.000Z', null, '2026-11-18T10:03:00.000Z'), '2026-11-18T10:03:00.000Z')).toMatch(/^time limit ended .*, sealed /)
  })
})

describe('tooltips on the record page speak to whoever reads it', () => {
  const events = [
    { seq: 1, ts: 1000, type: 'run', runId: 'r1' },
    { seq: 2, ts: 2000, type: 'edit', file: 'out.txt', changes: [{ o: 0, r: '', t: 'hello world' }], cause: { kind: 'system', detail: 'run' } },
  ] as never[]
  const index = buildIndex({ 'out.txt': '' }, events)
  const titles = (el: ReturnType<typeof createElement>) => renderToStaticMarkup(el).match(/title="[^"]*"/g) ?? []

  it('the timeline marker of a program write says "your program" to the student', () => {
    const tl = (viewer: 'student' | 'instructor') => titles(createElement(Timeline, { index, position: 0, onPosition() {}, onPickInsertion() {}, onPickRun() {}, picked: null, viewer }))
    expect(tl('student').join('\n')).toMatch(/Written by your program during a run/)
    expect(tl('student').join('\n')).not.toMatch(/student’s/)
    expect(tl('instructor').join('\n')).toMatch(/Written by the student’s program during a run/)
  })

  it('what each label means is said to the student as "you", in the legend and the insertion panel', () => {
    for (const k of COUNTED_ORIGINS) {
      expect(originMeans(k, 'student'), k).not.toMatch(/the student/)
      expect(originMeans(k, 'instructor'), k).toBe(ORIGIN_META[k].means)
    }
    expect(originMeans('completion', 'student')).toMatch(/^An editor suggestion or snippet you accepted/)
    expect(originMeans('paste.external', 'student')).toMatch(/or your own earlier code\.$/)
    const totals = { ...index.totals, completion: 3, 'paste.external': 4 }
    const legend = renderToStaticMarkup(createElement(Legend, { totals, viewer: 'student' }))
    expect(legend).not.toMatch(/the student/)
    expect(legend).toMatch(/snippet you accepted/)
  })

  it('the origin bar says whose browser reported the labels', () => {
    expect(titles(createElement(OriginBar, { totals: index.totals, viewer: 'student' })).join('')).toMatch(/labels as your browser reported them/)
    expect(titles(createElement(OriginBar, { totals: index.totals })).join('')).toMatch(/labels as the student’s browser reported them/)
  })
})

describe('a run in a browser that could not pass typed input to Python', () => {
  it('is stated on the record, with where, so its EOFError does not read as a mistake in the code', () => {
    const events = [
      { seq: 1, ts: 1000, type: 'run', runId: 'r1', language: 'python', entry: 'main.py' },
      { seq: 2, ts: 1100, type: 'meta', info: { kind: 'no-typed-input', runId: 'r1' } },
      { seq: 3, ts: 1200, type: 'run.end', runId: 'r1', status: 'error', ms: 50, errorType: 'EOFError', errorLine: 1, errorFile: 'main.py' },
    ] as never[]
    const index = buildIndex({ 'main.py': 'input()\n' }, events)
    const rec = typedAttempt()
    const text = (viewer: 'student' | 'instructor') => {
      const l = attemptLimits(index, { ...rec, viewer }).find((x) => x.key === 'no-typed-input')
      return l ? renderToStaticMarkup(createElement(Fragment, null, l.text as never)).replace(/<[^>]+>/g, '') : null
    }
    expect(text('instructor')).toBe('One run of the student’s program started in a browser that could not pass typed input to Python programs (first: event 2). In that run input() received nothing, so an EOFError at input() came from the browser, not from a mistake in the code.')
    expect(text('student')).toMatch(/^One run of your program started/)
    expect(describeEvent(events[1] as never, () => null, 0)).toBe('This browser could not pass typed input to the program in this run')
    expect(attemptLimits(buildIndex(rec.starter, rec.events), rec).map((l) => l.key)).not.toContain('no-typed-input')
  })
})
