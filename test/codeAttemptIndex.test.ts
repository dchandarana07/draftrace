import { describe, expect, it } from 'vitest'
import type { CodeEvent } from '../src/lib/code/protocol'
import { BREAK_WIDTH_MS, awayWords, buildIndex, positionAtX, Seeker, xOfPosition } from '../src/code/attemptIndex'
import { multiAttempt, pastesAttempt, typedAttempt, unknownAttempt, emptyAttempt } from '../src/code/fixtures/attempts'
import { readRunOutput } from '../src/code/runOutput'
import { Sim } from '../src/code/fixtures/simulate'
import { programWritesAttempt } from '../src/code/fixtures/attempts'
import { insertionLabel } from '../src/code/originMeta'
import { describeEvent } from '../src/code/ui/describe'
import { nonSpace } from '../src/code/attemptIndex'

const DEDUPE_UNIQUE = 'def unique(xs):\n    seen = set()\n    return [x for x in xs if not (x in seen or seen.add(x))]\n'
import type { AttemptRecord } from '../src/code/types'

const indexOf = (r: AttemptRecord) =>
  buildIndex(r.starter, r.events, { receivedAt: r.receivedAt, runOutputs: r.runs, serverFiles: r.files, submissionFiles: r.submission?.files })

describe('attempt index', () => {
  it('lists every outside paste with its notes, survival and where it is now', () => {
    const rec = pastesAttempt()
    const index = indexOf(rec)
    const pastes = index.insertions.filter((i) => i.kind === 'paste.external')
    expect(pastes).toHaveLength(index.summary.externalPastes)
    expect(pastes.map((p) => p.chars).reduce((a, b) => a + b, 0)).toBe(index.summary.externalPasteChars)
    expect(pastes.map((p) => p.surviving).reduce((a, b) => a + b, 0)).toBe(index.summary.externalPasteSurviving)
    // Every paste here has a note, including the one whose note points at the 'paste' event.
    expect(pastes.every((p) => p.notes.length === 1)).toBe(true)
    expect(pastes.map((p) => p.notes[0].kind)).toEqual(['documentation', 'ai-tool', 'own-earlier', 'skipped'])
    // The AI block was partly rewritten by hand.
    const ai = pastes[1]
    expect(ai.surviving).toBeLessThan(ai.chars)
    expect(ai.surviving).toBeGreaterThan(0)
    // whereNow points at lines that hold text from the paste.
    const final = rec.files['main.js'].split('\n')
    for (const p of pastes) {
      expect(p.whereNow.length).toBeGreaterThan(0)
      for (const w of p.whereNow) {
        const lines = final.slice(w.from - 1, w.to).join('\n')
        expect(p.text.split('\n').some((l) => l.trim() && lines.includes(l.trim()))).toBe(true)
      }
    }
  })

  it('totals over the final files equal the server summary', () => {
    for (const rec of [typedAttempt(), pastesAttempt(), multiAttempt(), unknownAttempt(), emptyAttempt()]) {
      const index = indexOf(rec)
      expect(index.totals).toEqual(index.summary.origin)
      expect(index.limits.replayMatchesServer).toBe(true)
    }
  })

  it('groups consecutive edits with no captured cause into one row and keeps the detail', () => {
    const index = indexOf(unknownAttempt())
    const typingNoKey = index.insertions.find((i) => i.detail === 'typing label, no key press')!
    expect(typingNoKey.kind).toBe('unknown')
    expect(typingNoKey.seqs.length).toBe('    print("count", len(numbers))\n'.length)
    expect(typingNoKey.text).toBe('    print("count", len(numbers))\n')
    expect(index.insertions.find((i) => i.detail === 'scripted paste')?.kind).toBe('unknown')
    expect(index.insertions.find((i) => i.detail === 'document replaced')?.kind).toBe('unknown')
    expect(index.limits.unknownByDetail.map((u) => u.detail)).toEqual(['scripted paste', 'typing label, no key press', 'document replaced'])
  })

  it('reports what the record itself says about its limits', () => {
    const index = indexOf(unknownAttempt())
    expect(index.limits.clockBackwards).toBe(1)
    expect(index.limits.longestDelivery).toBeGreaterThan(60 * 60_000)
    expect(index.limits.scriptedInputNotices).toHaveLength(1)
    expect(index.limits.scriptedInputAtLeast).toBe(1)
    expect(index.limits.degraded).toHaveLength(1)
    expect(index.limits.sessions).toHaveLength(1)
  })

  it('says when replay does not reproduce the stored files', () => {
    const rec = typedAttempt()
    const index = buildIndex(rec.starter, rec.events, { serverFiles: { ...rec.files, 'main.py': rec.files['main.py'] + '#' } })
    expect(index.limits.replayMatchesServer).toBe(false)
    const broken = rec.events.map((e, i) => (i === 50 && e.type === 'edit' ? { ...e, changes: [{ ...e.changes[0], r: 'nope' }] } : e)) as CodeEvent[]
    const bad = buildIndex(rec.starter, broken)
    expect(bad.limits.replayProblem?.seq).toBe(51)
    expect(bad.applied).toBe(50)
  })

  it('counts text copied inside the workspace under its first origin, so survival can exceed the paste', () => {
    let seq = 0
    const ev: CodeEvent[] = [
      { seq: ++seq, ts: 1, type: 'edit', file: 'a.py', changes: [{ o: 0, r: '', t: 'answer = 42\n' }], cause: { kind: 'paste.external' }, pasteId: 'p0' },
      { seq: ++seq, ts: 2, type: 'copy', file: 'a.py', copyId: 'c1', chars: 12, o: 0 },
      { seq: ++seq, ts: 3, type: 'paste', file: 'a.py', pasteId: 'p1', origin: 'internal', copyId: 'c1', chars: 12 },
      { seq: ++seq, ts: 4, type: 'edit', file: 'a.py', changes: [{ o: 12, r: '', t: 'answer = 42\n' }], cause: { kind: 'paste.internal' }, pasteId: 'p1' },
    ]
    const index = buildIndex({ 'a.py': '' }, ev)
    expect(index.insertions).toHaveLength(1)
    expect(index.insertions[0].chars).toBe(12)
    expect(index.insertions[0].surviving).toBe(24)
    expect(index.insertions[0].whereNow).toEqual([{ file: 'a.py', from: 1, to: 2 }])
  })

  it('finds sittings, pauses, time away and runs', () => {
    const index = indexOf(multiAttempt())
    expect(index.sittings).toHaveLength(index.summary.sittings)
    expect(index.sittings).toHaveLength(2)
    expect(index.sittings.reduce((a, s) => a + s.activeMs, 0)).toBe(index.summary.activeMs)
    expect(index.away).toHaveLength(1)
    expect(index.away[0].ms).toBeGreaterThan(10 * 60_000)
    expect(index.runs).toHaveLength(index.summary.runs)
    expect(index.runs.every((r) => r.end !== null)).toBe(true)
    expect(index.runs.filter((r) => r.end?.status === 'error')).toHaveLength(index.summary.runErrors)
    expect(index.runs[0].output?.error?.type).toBe('TypeError')
    expect(index.looseNotes.map((n) => n.kind)).toEqual(['reflection'])
  })

  it('does not count time with the workspace closed as time away from the window', () => {
    const s = new Sim({ 'main.py': '' }, { start: Date.UTC(2026, 10, 10, 18, 0, 0) })
    s.type('main.py', 'x = 1\n')
    // Closed for the night: the closing tab reports blur and hidden; the next load reports nothing.
    s.reopen(20 * 3_600_000)
    s.type('main.py', 'y = 2\n')
    s.wait(10 * 60_000)
    s.type('main.py', 'z = 3\n')
    const index = buildIndex({ 'main.py': '' }, s.events)
    expect(index.sittings).toHaveLength(2)
    expect(index.away.reduce((t, a) => t + a.ms, 0)).toBeLessThan(60_000)
    expect(index.away).toHaveLength(0)
  })

  it('counts time away while the page was still open, up to its last event', () => {
    const s = new Sim({ 'main.py': '' }, { start: Date.UTC(2026, 10, 10, 18, 0, 0) })
    s.type('main.py', 'x = 1\n')
    // Left the window for 25 minutes, then closed the tab; back the next day.
    s.reopen(20 * 3_600_000, { awayFirst: 25 * 60_000 })
    s.type('main.py', 'y = 2\n')
    const index = buildIndex({ 'main.py': '' }, s.events)
    expect(index.away).toHaveLength(1)
    expect(index.away[0].ms).toBeGreaterThanOrEqual(25 * 60_000)
    expect(index.away[0].ms).toBeLessThan(26 * 60_000)
    // The stretch ends where that page load ended, not across the night.
    expect(index.events[index.away[0].endIdx!].ts).toBeLessThan(index.sittings[1].startTs)
  })

  it('a page that opens in a background tab starts away', () => {
    const s = new Sim({ 'main.py': '' }, { start: Date.UTC(2026, 10, 10, 18, 0, 0) })
    s.type('main.py', 'x = 1\n')
    s.reopen(3_600_000, { opensHidden: true })
    s.wait(5 * 60_000)
    s.away(0)
    s.type('main.py', 'y = 2\n')
    const index = buildIndex({ 'main.py': '' }, s.events)
    expect(index.away).toHaveLength(1)
    expect(index.away[0].ms).toBeGreaterThanOrEqual(5 * 60_000)
  })

  it('says when the student’s program wrote text, and when it wrote text pasted into its input', () => {
    const rec = programWritesAttempt()
    const index = buildIndex(rec.starter, rec.events, { runOutputs: rec.runs })
    const byFile = (f: string) => index.insertions.find((i) => i.file === f)!
    // Pasted into the program's input, then written out: pasted text, counted as the paste into
    // the program's input (below), not again as a paste into the files.
    expect(byFile('helper.py')).toMatchObject({ kind: 'paste.external', detail: 'program input' })
    expect(index.summary.externalPastes).toBe(0)
    expect(index.summary.externalPasteChars).toBe(DEDUPE_UNIQUE.replace('unique', 'dedupe').length)
    expect(index.pastedNonSpace).toBe(nonSpace(DEDUPE_UNIQUE.replace('unique', 'dedupe')))
    // The pastes into the program's input are counted too, so the roster cannot say none came in.
    expect(index.summary.programInputPastes).toBe(2)
    // The program's own writing, listed, and said to be the program's, not the workspace's.
    expect(byFile('counts.txt')).toMatchObject({ kind: 'system', detail: 'run' })
    expect(insertionLabel(byFile('counts.txt'), 'instructor')).toBe('Written by the student’s program during a run')
    expect(insertionLabel(byFile('counts.txt'), 'student')).toBe('Written by your program during a run')
    expect(index.limits.programWrittenNonSpace).toBe(nonSpace('apples 3\npears 5\nplums 12\n') + nonSpace(DEDUPE_UNIQUE))
    // The paste into the program's input is in the record of the run it went to.
    expect(index.runs.map((r) => r.inputs.length)).toEqual([1, 1, 0])
    expect(index.runs[0].inputs[0]).toMatchObject({ origin: 'external', via: 'paste' })
    const meta = index.events[index.runs[0].inputs[0].idx]
    expect(describeEvent(meta, () => null)).toMatch(/^Pasted \d+ characters from outside the workspace into the program’s input$/)
    const write = index.events.find((e) => e.type === 'edit' && e.file === 'counts.txt')!
    expect(describeEvent(write, () => 1)).toMatch(/^The program wrote \d+ characters during a run in counts\.txt, line 1$/)
    const pasted = index.events.find((e) => e.type === 'edit' && e.file === 'helper.py')!
    expect(describeEvent(pasted, () => 1)).toMatch(/^Pasted \d+ characters from outside the workspace into the program’s input, which wrote them into helper\.py, line 1$/)
  })

  it('maps the compressed time axis both ways', () => {
    const index = indexOf(multiAttempt())
    const n = index.events.length
    let prev = -1
    for (let p = 0; p <= n; p += 7) {
      const x = xOfPosition(index, p)
      expect(x).toBeGreaterThanOrEqual(prev)
      prev = x
      const back = positionAtX(index, x)
      expect(xOfPosition(index, back)).toBeCloseTo(x, 9)
    }
    expect(positionAtX(index, 1)).toBe(n)
    expect(positionAtX(index, 0)).toBe(0)
    // The day between the two sittings takes only a break's width.
    const s2 = index.sittings[1].startIdx
    const jump = index.x[s2] - index.x[s2 - 1]
    const total = index.sittings.reduce((a, s) => a + s.activeMs, 0) + index.pauses.length * 45_000 + BREAK_WIDTH_MS
    expect(jump).toBeCloseTo(BREAK_WIDTH_MS / total, 6)
  })

  it('leaves small completions out of the list but counts them', () => {
    const index = indexOf(typedAttempt())
    expect(index.insertions).toHaveLength(0)
    expect(index.unlisted.count).toBe(1)
    expect(index.totals.completion).toBe(3)
  })
})

describe('attempt index: units, notes and pieces', () => {
  it('counts noted pastes exactly as summarize() does; a note on the paste event is kept as a loose note', () => {
    for (const rec of [pastesAttempt(), typedAttempt(), multiAttempt()]) {
      const index = indexOf(rec)
      expect(index.notedPastes).toBe(index.summary.notedPastes)
    }
    let seq = 0
    const ev: CodeEvent[] = [
      { seq: ++seq, ts: 1, type: 'paste', file: 'a.py', pasteId: 'p1', origin: 'external', chars: 3 },
      { seq: ++seq, ts: 2, type: 'edit', file: 'a.py', changes: [{ o: 0, r: '', t: 'abc' }], cause: { kind: 'paste.external' }, pasteId: 'p1' },
      { seq: ++seq, ts: 3, type: 'note', ref: 1, kind: 'documentation', text: 'on the paste event' },
    ]
    const index = buildIndex({ 'a.py': '' }, ev)
    expect(index.insertions[0].notes).toEqual([])
    expect(index.looseNotes).toHaveLength(1)
    expect(index.notedPastes).toBe(0)
  })

  it('counts a paste once when it reached the files in several edits, and noted when any of them is', () => {
    let seq = 0
    const ev: CodeEvent[] = [
      { seq: ++seq, ts: 1, type: 'edit', file: 'a.py', changes: [{ o: 0, r: '', t: 'x = 1\ny = 1\n' }], cause: { kind: 'type' } },
      // One paste into the Replace box, used by two replaces.
      { seq: ++seq, ts: 2, type: 'paste', file: 'a.py', pasteId: 'p1', origin: 'external', chars: 7 },
      { seq: ++seq, ts: 3, type: 'edit', file: 'a.py', changes: [{ o: 4, r: '1', t: 'value_1' }], cause: { kind: 'paste.external', detail: 'find and replace' }, pasteId: 'p1' },
      { seq: ++seq, ts: 4, type: 'edit', file: 'a.py', changes: [{ o: 16, r: '1', t: 'value_1' }], cause: { kind: 'paste.external', detail: 'find and replace' }, pasteId: 'p1' },
      // A second paste, with no paste id.
      { seq: ++seq, ts: 5, type: 'edit', file: 'a.py', changes: [{ o: 0, r: '', t: '# hi\n' }], cause: { kind: 'paste.external' } },
      { seq: ++seq, ts: 6, type: 'note', by: 'student', ref: 4, kind: 'documentation', text: 'From the docs.' },
    ]
    const index = buildIndex({ 'a.py': '' }, ev)
    expect(index.summary).toMatchObject({ externalPastes: 2, notedPastes: 1, workspaceNotedPastes: 0, externalPasteChars: 19, largestExternalPaste: 14, unlinkedExternalPastes: 0 })
    expect(index.notedPastes).toBe(1)
  })

  it('counts paste survival without spaces, matching the bar', () => {
    const index = indexOf(pastesAttempt())
    const rows = index.insertions.filter((i) => i.kind === 'paste.external')
    expect(rows.reduce((t, r) => t + r.survivingNonSpace, 0)).toBe(index.totals['paste.external'])
    expect(index.pastedSurvivingNonSpace).toBe(index.totals['paste.external'])
    expect(index.pastedNonSpace).toBe(rows.reduce((t, r) => t + r.nonSpace, 0))
  })

  it('keeps each place an edit changed as its own piece, with its line', () => {
    const ev: CodeEvent[] = [
      { seq: 1, ts: 1, type: 'edit', file: 'a.py', cause: { kind: 'paste.external' }, changes: [{ o: 0, r: '', t: 'top()' }, { o: 4, r: '', t: 'end()' }] },
    ]
    const index = buildIndex({ 'a.py': 'x\ny\n' }, ev)
    expect(index.insertions[0].pieces).toEqual([{ line: 1, text: 'top()' }, { line: 3, text: 'end()' }])
  })

  it('says when an unknown label comes from an undo it could not trace', () => {
    const ev: CodeEvent[] = [{ seq: 1, ts: 1, type: 'edit', file: 'a.py', cause: { kind: 'undo' }, changes: [{ o: 0, r: '', t: 'restored()' }] }]
    const index = buildIndex({ 'a.py': '' }, ev)
    expect(index.insertions[0]).toMatchObject({ kind: 'unknown', cause: 'undo', detail: 'untraced undo' })
  })

  it('gives each snapshot its own arrays', () => {
    const rec = typedAttempt()
    const seeker = new Seeker(buildIndex(rec.starter, rec.events))
    const a = seeker.at(100)
    const before = JSON.stringify([...a.runs])
    seeker.at(150)
    expect(JSON.stringify([...a.runs])).toBe(before)
  })
})

describe('run output reader', () => {
  it('reads the runner done message shape', () => {
    const v = readRunOutput({
      stdout: { bytes: 12, truncated: true, sha256: '', head: 'first', tail: 'last' },
      stderr: { head: '', tail: '' },
      error: { type: 'ValueError', message: 'bad', line: 3, file: 'main.py', traceback: 'tb' },
      tests: [{ name: 't1', passed: true }, { name: 't2', ok: false, hidden: true, stdout: 'x' }, 7],
      stdin: ['1', '2'],
    })!
    expect(v.stdout).toEqual({ text: 'first\n…\nlast', truncated: true, bytes: 12 })
    expect(v.stderr).toBeNull()
    expect(v.error).toMatchObject({ type: 'ValueError', line: 3 })
    expect(v.tests.map((t) => [t.name, t.passed, t.hidden, t.actual])).toEqual([['t1', true, false, null], ['t2', false, true, 'x']])
    expect(v.stdin).toBe('1\n2')
  })

  it('returns null for nothing it recognises', () => {
    expect(readRunOutput(null)).toBeNull()
    expect(readRunOutput('text')).toBeNull()
    expect(readRunOutput({ foo: 1 })).toBeNull()
    expect(readRunOutput({ stdout: 'hi' })?.stdout?.text).toBe('hi')
  })
})

describe('round 3 review: time away across a page reload', () => {
  const min = 60_000
  const t0 = 1_700_000_000_000
  const ev = (seq: number, ts: number, rest: Record<string, unknown>) => ({ seq, ts, ...rest }) as never
  const typed = (seq: number, ts: number, o: number, t: string) => ev(seq, ts, { type: 'edit', file: 'main.py', changes: [{ o, r: '', t }], cause: { kind: 'type' } })
  const session = (seq: number, ts: number) => ev(seq, ts, { type: 'meta', info: { kind: 'session', userAgent: 'x' } })
  /** Away at t0+2 s; the next page load `gap` later. */
  const reloadAfter = (gap: number) => buildIndex({ 'main.py': '' }, [
    session(1, t0), typed(2, t0 + 1000, 0, 'a'),
    ev(3, t0 + 2000, { type: 'attention', state: 'hidden' }), ev(4, t0 + 2000, { type: 'attention', state: 'blur' }),
    session(5, t0 + 2000 + gap), typed(6, t0 + 3000 + gap, 1, 'b'),
  ])

  it('keeps a stretch away that a reload interrupted, and says its end is not known exactly', () => {
    const index = reloadAfter(25 * min)
    expect(index.away).toHaveLength(1)
    expect(index.away[0]).toMatchObject({ startIdx: 2, endIdx: 4, ms: 0, reloaded: { atMostMs: 25 * min } })
    // Not counted as 25 minutes away: only what the earlier page saw is known.
    expect(awayWords(index.away, 0, (ms) => `${ms / min} min`)).toBe('it ended with the page reloaded, so how long it lasted is not known exactly (up to 25 min)')
  })

  it('an ordinary quick reload is not time away', () => {
    expect(reloadAfter(5_000).away).toHaveLength(0)
    expect(reloadAfter(90_000).away).toHaveLength(0)
  })

  it('a load after a break between sittings stays a break, not time away', () => {
    const index = reloadAfter(40 * min)
    expect(index.away).toHaveLength(0)
    expect(index.sittings).toHaveLength(2)
  })

  it('a stretch the earlier page saw for a while keeps that much as known', () => {
    const index = buildIndex({ 'main.py': '' }, [
      session(1, t0), typed(2, t0 + 1000, 0, 'a'),
      ev(3, t0 + 2000, { type: 'attention', state: 'blur' }),
      ev(4, t0 + 6 * min, { type: 'run', runId: 'r', language: 'python', entry: 'main.py' }),
      session(5, t0 + 20 * min), typed(6, t0 + 21 * min, 1, 'b'),
    ])
    expect(index.away[0]).toMatchObject({ endIdx: 4, ms: 6 * min - 2000, reloaded: { atMostMs: 20 * min - 2000 } })
  })
})
