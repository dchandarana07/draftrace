/**
 * The server's check of what the workspace noted about a paste
 * (src/lib/code/recordChecks.ts checkNotes): the same answers as before on
 * ordinary records, and bounded work on records a browser could craft. It
 * runs on GET /record and at seal, so its cost must not grow with the square
 * of the record (round 3 review: 15 s at 120k events, quadratic).
 */
import { describe, expect, it } from 'vitest'
import { NOTE_CHECK_LIMITS, NOTE_CHECK_SLICE, NoteCheckMeter, checkNotes, checkWorkspaceNotes, noteCheckCounts, noteCheckSteps } from '../src/lib/code/recordChecks'
import { WORKSPACE_FACTS, eventProblem, noteBy, type CodeEvent, type EditEvent, type FileMap, type WorkspaceFact } from '../src/lib/code/protocol'
import { applyEvent, indexOfText, replay } from '../src/lib/code/replay'

/** The 'in-files' answers by plain replay, the way the server worked them out before (quadratic). */
function checkNotesNaive(starter: Record<string, string>, events: CodeEvent[]): Array<boolean | null> {
  return events.filter((e) => e.type === 'note').map((n) => {
    const ref = (n as { ref: number }).ref
    const target = events.find((e) => e.seq === ref)
    if (!target || target.type !== 'edit' || ref >= n.seq) return false
    const t = (target as EditEvent).changes.map((c) => c.t).join('').trim()
    const before = replay(starter, events, ref - 1)
    if (before.problem) return null
    return t !== '' && Object.values(before.files).some((f) => f.includes(t))
  })
}

const note = (seq: number, fact: WorkspaceFact, ref: number): CodeEvent => {
  const f = WORKSPACE_FACTS[fact]
  return { seq, ts: seq, type: 'note', by: 'workspace', fact, ref, kind: f.kind, text: f.text } as CodeEvent
}
const edit = (seq: number, o: number, r: string, t: string, kind = 'paste.external', file = 'main.py'): CodeEvent =>
  ({ seq, ts: seq, type: 'edit', file, changes: [{ o, r, t }], cause: { kind } }) as CodeEvent

function time<T>(f: () => T): { ms: number; value: T } {
  const t0 = performance.now()
  const value = f()
  return { ms: performance.now() - t0, value }
}

/** The reviewer's shape: many pastes, then a workspace note per paste, all pointing at the last. */
function manyNotes(total: number, fact: WorkspaceFact, outputChars = 60_000) {
  const events: CodeEvent[] = []
  const outputs = new Map<string, { text: string; complete: boolean }>()
  let seq = 0
  for (let r = 0; r < 100; r++) {
    events.push({ seq: ++seq, ts: seq, type: 'run', runId: 'r' + r, language: 'python', entry: 'main.py' } as CodeEvent)
    outputs.set('r' + r, { text: 'x'.repeat(outputChars), complete: true })
  }
  events.push(edit(++seq, 0, '', 'a', 'type'))
  const half = Math.floor((total - seq) / 2)
  for (let i = 0; i < half; i++) {
    const cur = i % 2 === 0 ? 'a' : 'b'
    events.push(edit(++seq, 0, cur, cur === 'a' ? 'b' : 'a'))
  }
  const ref = seq
  while (seq < total) events.push(note(++seq, fact, ref - (seq % 7)))
  return { events, outputs }
}

/** Distinct long pastes, each with its own note: every text is new, so nothing is remembered between notes. */
function distinctPastes(total: number, fact: WorkspaceFact) {
  const events: CodeEvent[] = []
  const outputs = new Map<string, { text: string; complete: boolean }>()
  let seq = 0
  for (let r = 0; r < 100; r++) {
    events.push({ seq: ++seq, ts: seq, type: 'run', runId: 'r' + r, language: 'python', entry: 'main.py' } as CodeEvent)
    outputs.set('r' + r, { text: 'q'.repeat(60_000), complete: true })
  }
  // A big workspace: 25 files of 190,000 characters.
  const starter: Record<string, string> = {}
  for (let f = 0; f < 25; f++) starter[`f${f}.py`] = 'z'.repeat(190_000)
  let main = ''
  while (seq < total - 1) {
    const text = `paste number ${seq} `.repeat(20)
    events.push(edit(++seq, main.length, '', text))
    main += text
    events.push(note(++seq, fact, seq - 1))
    if (main.length > 150_000 && seq < total - 1) {
      events.push(edit(++seq, 0, main, '', 'delete'))
      main = ''
    }
  }
  starter['main.py'] = ''
  return { starter, events, outputs }
}

describe('workspace note checks', () => {
  it('gives the same answers as before on an ordinary record', () => {
    const events: CodeEvent[] = [
      { seq: 1, ts: 1, type: 'run', runId: 'r1', language: 'python', entry: 'main.py' } as CodeEvent,
      edit(2, 0, '', 'print("total")\n', 'type'),
      edit(3, 15, '', 'Read two ints'),
      note(4, 'instructions', 3),
      edit(5, 28, '', 'print("total")'),
      note(6, 'in-files', 5),
      edit(7, 42, '', 'the program said hello'),
      note(8, 'in-output', 7),
      note(9, 'in-files', 7),
      note(10, 'in-output', 99),
      note(11, 'instructions', 12),
      edit(12, 0, '', 'zzzzzz'),
      edit(13, 0, 'zzzzzz', '', 'delete'),
      note(14, 'instructions', 13),
    ]
    const outputs = new Map([['r1', { text: 'the program said hello\n', complete: true }]])
    const ctx = { reference: 'Sum\nRead  two\n ints, print the sum.', outputs }
    const res = checkNotes({ 'main.py': '' }, events, ctx)
    expect(res.limited).toBeNull()
    expect(res.checks.map((c) => [c.seq, c.held])).toEqual([[4, true], [6, true], [8, true], [9, false], [10, false], [11, false], [14, false]])
    // Not in the instructions it was shown is not "did not hold": the dialog shows more than the server keeps.
    expect(checkWorkspaceNotes({ 'main.py': '' }, [edit(1, 0, '', 'elsewhere'), note(2, 'instructions', 1)], { reference: 'x' })[0].held).toBeNull()
    // Output of a run after the paste does not count.
    const later = [edit(1, 0, '', 'hello there'), { seq: 2, ts: 2, type: 'run', runId: 'r', language: 'python', entry: 'main.py' } as CodeEvent, note(3, 'in-output', 1)]
    expect(checkWorkspaceNotes({ 'main.py': '' }, later, { reference: '', outputs: new Map([['r', { text: 'hello there', complete: true }]]) })[0].held).toBeNull()
  })

  it('replays in pieces exactly as the strict replay does', () => {
    // Random edits that cross piece boundaries, several changes in one edit, files made and
    // removed; every 'in-files' answer is compared with a plain replay up to the paste.
    // mulberry32: integer arithmetic only, so every branch below is taken about as often as intended.
    let rnd = 7
    const rand = (n: number) => {
      rnd = (rnd + 0x6d2b79f5) | 0
      let t = Math.imul(rnd ^ (rnd >>> 15), 1 | rnd)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return (((t ^ (t >>> 14)) >>> 0) % n)
    }
    for (let round = 0; round < 30; round++) {
      const starter = { 'main.py': 'abcdefghij'.repeat(300 + rand(300)), 'b.py': 'x'.repeat(rand(3000)) }
      const files: Record<string, string> = { ...starter }
      const events: CodeEvent[] = []
      let seq = 0
      for (let i = 0; i < 400; i++) {
        const file = rand(4) === 0 ? 'b.py' : 'main.py'
        const text = files[file]
        if (rand(10) === 0 && text.length > 50) {
          // Several changes, highest offset first in the list half the time.
          const a = rand(Math.floor(text.length / 2))
          const b = Math.floor(text.length / 2) + rand(Math.floor(text.length / 2) - 5)
          const changes = [{ o: a, r: text.slice(a, a + 3), t: 'MULTI' }, { o: b, r: text.slice(b, b + 2), t: '' }]
          if (rand(2)) changes.reverse()
          events.push({ seq: ++seq, ts: seq, type: 'edit', file, changes, cause: { kind: 'tool' } } as CodeEvent)
          files[file] = text.slice(0, a) + 'MULTI' + text.slice(a + 3, b) + text.slice(b + 2)
        } else {
          const o = rand(text.length + 1)
          const r = text.slice(o, o + rand(Math.min(2_500, text.length - o + 1)))
          const t = rand(3) === 0 ? text.slice(rand(text.length), rand(text.length) + 40) || 'w' : `n${i}`.repeat(rand(200))
          if (!r && !t) continue
          events.push(edit(++seq, o, r, t, rand(2) ? 'paste.external' : 'type', file))
          files[file] = text.slice(0, o) + t + text.slice(o + r.length)
          if (rand(3) === 0) events.push(note(++seq, 'in-files', seq - 1))
        }
      }
      // A note about an edit that is not the one before it, and one about an event that is not an edit.
      events.push(note(++seq, 'in-files', 3), note(++seq, 'in-files', seq - 1))
      const res = checkNotes(starter, events, { reference: '' })
      const naive = checkNotesNaive(starter, events)
      expect(res.checks.map((c) => c.held)).toEqual(naive)
    }
  })

  it('states what it did not check, and never calls that "did not hold"', () => {
    const { events, outputs } = manyNotes(20_000, 'in-output')
    const res = checkNotes({ 'main.py': '' }, events, { reference: '', outputs }, { ...NOTE_CHECK_LIMITS, notes: 100, search: 1_000_000 })
    expect(res.checks.length).toBe(100)
    expect(res.limited).toMatchObject({ checked: expect.any(Number) })
    expect(res.limited!.notes).toBeGreaterThan(res.limited!.checked)
    expect(res.checks.some((c) => c.unchecked)).toBe(true)
    expect(res.checks.filter((c) => c.unchecked).every((c) => c.held === null)).toBe(true)
    const counts = noteCheckCounts(res.checks, res.limited)
    expect(counts.unchecked).toBe(res.limited!.notes - res.limited!.checked)
  })

  // Times are generous for a shared CI machine; on a laptop each is well under 300 ms.
  // Wide enough for a slow shared CI runner; the unbounded check took 15 s at 120,000 events and minutes at 400,000.
  const BOUND_MS = 8_000
  for (const total of [120_000, 400_000]) {
    for (const fact of ['in-output', 'in-files', 'instructions'] as const) {
      it(`stays within a fixed bound: ${total.toLocaleString('en-US')} events, every other one a '${fact}' note`, () => {
        const { events, outputs } = manyNotes(total, fact)
        expect(events.length).toBe(total)
        const reference = 'r'.repeat(2_000_000)
        const { ms, value } = time(() => checkNotes({ 'main.py': '' }, events, { reference, outputs }))
        console.log(`note checks, ${total} events, ${fact}: ${ms.toFixed(0)} ms, ${value.checks.length} checked, limited ${JSON.stringify(value.limited)}`)
        expect(ms).toBeLessThan(BOUND_MS)
        expect(value.checks.length).toBeLessThanOrEqual(NOTE_CHECK_LIMITS.notes)
      })
      it(`stays within a fixed bound: ${total.toLocaleString('en-US')} events of distinct long pastes in a 5 MB workspace, '${fact}' notes`, () => {
        const { starter, events, outputs } = distinctPastes(total, fact)
        expect(events.every((e) => !eventProblem(e))).toBe(true)
        const reference = 'r'.repeat(2_000_000)
        const { ms, value } = time(() => checkNotes(starter, events, { reference, outputs }))
        console.log(`note checks, ${total} events, distinct pastes, ${fact}: ${ms.toFixed(0)} ms, limited ${JSON.stringify(value.limited)}`)
        expect(ms).toBeLessThan(BOUND_MS)
      })
    }
  }

  it('checks an ordinary long record in full: 300,000 edits to a 190,000-character file', () => {
    const fileChars = 190_000
    const events: CodeEvent[] = []
    let seq = 0
    for (let i = 0; i < 300_000; i++) events.push(edit(++seq, (i * 7919) % (fileChars - 1), 'y', 'y', 'type'))
    events.push(edit(++seq, 0, '', 'yyyyyyyy'))
    events.push(note(++seq, 'in-files', seq - 1))
    const { ms, value } = time(() => checkNotes({ 'main.py': 'y'.repeat(fileChars) }, events, { reference: '' }))
    console.log(`note checks, 300,000 edits to a 190,000-character file: ${ms.toFixed(0)} ms`)
    expect(value.limited).toBeNull()
    expect(value.checks[0].held).toBe(true)
    expect(ms).toBeLessThan(BOUND_MS)
  })

  // Round 3 challenger: the engine's own substring search takes text × pattern steps on repetitive
  // text, so a budget in characters did not bound it (10 s for 3 notes through the real routes).
  for (const fact of ['in-output', 'in-files', 'instructions'] as const) {
    it(`stays within a fixed bound on repetitive text with near-repetitive pastes ('${fact}')`, () => {
      const run = 'a'.repeat(262_144)
      const events: CodeEvent[] = [{ seq: 1, ts: 1, type: 'run', runId: 'r', language: 'python', entry: 'main.py' } as CodeEvent]
      let seq = 1
      let current = 'a'.repeat(199_000)
      for (let i = 0; i < 400; i++) {
        const k = 40_000 + i
        const paste = 'a'.repeat(k) + 'b' + 'a'.repeat(k)
        events.push(edit(++seq, 0, current, paste))
        current = paste
        events.push(note(++seq, fact, seq - 1))
      }
      expect(events.every((e) => !eventProblem(e))).toBe(true)
      const outputs = new Map([['r', { text: run, complete: true }]])
      const { ms, value } = time(() => checkNotes({ 'main.py': 'a'.repeat(199_000) }, events, { reference: 'a'.repeat(2_000_000), outputs }))
      console.log(`note checks, repetitive text, ${fact}: ${ms.toFixed(0)} ms, limited ${JSON.stringify(value.limited)}`)
      expect(ms).toBeLessThan(BOUND_MS)
    })
  }

  it('keeps pieces whole while a student types into the middle of a file', () => {
    // Bursts of typing at spots across a growing file, some keys backspaces: honest work.
    let rnd = 11
    const rand = (n: number) => {
      rnd = (rnd + 0x6d2b79f5) | 0
      let t = Math.imul(rnd ^ (rnd >>> 15), 1 | rnd)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return (((t ^ (t >>> 14)) >>> 0) % n)
    }
    let text = 'x'.repeat(30_000)
    const starter = text
    const events: CodeEvent[] = []
    let seq = 0
    let at = 0
    for (let i = 0; i < 150_000; i++) {
      if (i % 200 === 0) at = rand(text.length + 1)
      if (rand(8) === 0 && at > 0) {
        events.push(edit(++seq, at - 1, text[at - 1], '', 'delete'))
        text = text.slice(0, at - 1) + text.slice(at)
        at--
      } else {
        const ch = String.fromCharCode(97 + rand(26))
        events.push(edit(++seq, at, '', ch, 'type'))
        text = text.slice(0, at) + ch + text.slice(at)
        at++
      }
    }
    events.push(edit(++seq, 0, '', 'pasted words here'))
    events.push(note(++seq, 'in-files', seq - 1))
    const { ms, value } = time(() => checkNotes({ 'main.py': starter }, events, { reference: '' }))
    console.log(`note checks, 150,000 keys typed into a 30,000-character file: ${ms.toFixed(0)} ms`)
    expect(value.limited).toBeNull()
    expect(value.checks[0].held).toBe(false)
    expect(ms).toBeLessThan(BOUND_MS)
  })
})


/* ───── Round 4 review: an empty paste, the reviewer's fuzz, and how long the checks hold the thread ───── */

describe('workspace note checks, round 4', () => {
  it("an 'in-files' note on an empty paste is false, also after a replay that broke (review fuzz case)", () => {
    // Seq 2 creates a file that exists, so the replay stops being trusted; seq 3 puts in nothing.
    const events: CodeEvent[] = [
      edit(1, 0, '', 'abc'),
      { seq: 2, ts: 2, type: 'file.create', file: 'main.py', content: 'x', cause: { kind: 'system' } } as CodeEvent,
      edit(3, 0, 'a', ''),
      note(4, 'in-files', 3),
      edit(5, 0, '', 'zz'),
      note(6, 'in-files', 5),
      note(7, 'instructions', 3),
      note(8, 'in-output', 3),
    ]
    const res = checkNotes({ 'main.py': '' }, events, { reference: 'anything', outputs: new Map() })
    expect(res.checks.map((c) => [c.seq, c.held])).toEqual([[4, false], [6, null], [7, false], [8, false]])
    // With the search budget spent, nothing pasted is still known to be nothing.
    const spent = checkNotes({ 'main.py': '' }, events, { reference: 'anything' }, { ...NOTE_CHECK_LIMITS, search: 0 })
    expect(spent.checks.find((c) => c.seq === 4)).toMatchObject({ held: false })
    expect(spent.checks.find((c) => c.seq === 7)).toMatchObject({ held: false })
    expect(spent.checks.find((c) => c.seq === 6)).toMatchObject({ held: null, unchecked: true })
  })

  /* The reviewer's fuzz (round 4), kept: the engine's search against String.indexOf, and checkNotes
     against the plain semantics it replaced, unbounded and bounded. */
  let seed = 12345
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff }
  const ri = (n: number) => Math.floor(rnd() * n)
  const pick = <T,>(a: readonly T[]) => a[ri(a.length)]
  const ALPH = ['a', 'b', 'a', 'a', '\n', ' ', 'x', '😀']
  const str = (n: number) => { let s = ''; for (let i = 0; i < n; i++) s += pick(ALPH); return s }

  it('searches exactly as String.indexOf does', () => {
    seed = 12345
    for (let k = 0; k < 200_000; k++) {
      const text = str(ri(30))
      const pat = rnd() < 0.5 && text.length ? text.slice(ri(text.length), ri(text.length + 1)) : str(ri(6))
      const from = ri(text.length + 1)
      expect(indexOfText(text, pat, from)).toBe(text.indexOf(pat, from))
    }
  }, 60_000)

  /** The plain semantics: each note checked on its own, a full replay per 'in-files' paste. */
  const squash = (s: string) => s.replace(/\s+/g, ' ').trim()
  const pastedText = (e: EditEvent) => e.changes.map((c) => c.t).join('').trim()
  function refCheck(starter: FileMap, events: readonly CodeEvent[], ctx: { reference: string; outputs?: Map<string, { text: string; complete: boolean }> }) {
    const notes = events.filter((e): e is Extract<CodeEvent, { type: 'note' }> => e.type === 'note' && noteBy(e) === 'workspace' && !!e.fact && e.ref !== undefined)
    const bySeq = new Map<number, CodeEvent>()
    for (const e of events) bySeq.set(e.seq, e)
    const reference = squash(ctx.reference)
    const inFiles = new Map<number, boolean | null>()
    const fileRefs = new Set(notes.filter((n) => n.fact === 'in-files').map((n) => n.ref as number))
    if (fileRefs.size) {
      const files: FileMap = Object.assign(Object.create(null) as FileMap, starter)
      const last = Math.max(...fileRefs)
      let broken = false
      for (const e of events) {
        if (e.seq > last) break
        if (fileRefs.has(e.seq)) {
          const t = e.type === 'edit' ? pastedText(e) : ''
          inFiles.set(e.seq, broken ? null : t !== '' && Object.keys(files).some((k) => files[k].includes(t)))
        }
        if (!broken && applyEvent(files, e)) broken = true
      }
    }
    return notes.map((n) => {
      const ref = n.ref as number
      const target = bySeq.get(ref)
      const fact = n.fact as WorkspaceFact
      if (!target || target.type !== 'edit' || ref >= n.seq) return { seq: n.seq, ref, fact, held: false as boolean | null }
      const text = pastedText(target)
      let held: boolean | null
      if (!text) held = false
      else if (fact === 'instructions') held = reference.includes(squash(text)) ? true : null
      else if (fact === 'in-files') held = inFiles.get(ref) ?? null
      else {
        held = null
        for (const e of events) {
          if (e.seq >= ref) break
          if (e.type === 'run' && ctx.outputs?.get(e.runId)?.text.includes(text)) { held = true; break }
        }
      }
      return { seq: n.seq, ref, fact, held }
    })
  }

  /** A random record: mostly edits that fit the replayed files, some that do not. */
  function randomRecord(nEvents: number, bigFiles: boolean) {
    const starter: FileMap = {}
    const nf = 1 + ri(3)
    for (let i = 0; i < nf; i++) starter['f' + i + '.py'] = str(bigFiles ? ri(5000) : ri(40))
    const live: FileMap = { ...starter }
    const events: CodeEvent[] = []
    const outputs = new Map<string, { text: string; complete: boolean }>()
    let seq = 0
    const edits: number[] = []
    for (let k = 0; k < nEvents; k++) {
      seq++
      const r = rnd()
      const names = Object.keys(live)
      if (r < 0.6 && names.length) {
        const f = pick(names)
        const text = live[f]
        const nch = rnd() < 0.8 ? 1 : 1 + ri(4)
        const cuts = Array.from({ length: nch * 2 }, () => ri(text.length + 1)).sort((a, b) => a - b)
        const changes = [] as Array<{ o: number; r: string; t: string }>
        for (let i = 0; i < nch; i++) {
          const o = cuts[2 * i], end = cuts[2 * i + 1]
          changes.push({ o, r: text.slice(o, end), t: rnd() < 0.3 ? str(bigFiles ? ri(3000) : ri(10)) : str(ri(5)) })
        }
        if (rnd() < 0.5) changes.reverse()
        if (rnd() < 0.03 && changes.length) changes[0] = { ...changes[0], r: changes[0].r + 'Z' }
        if (rnd() < 0.02) changes.push({ o: text.length + 1, r: '', t: 'q' })
        const e = { seq, ts: seq, type: 'edit', file: f, changes, cause: { kind: 'paste.external' } } as EditEvent
        if (rnd() < 0.02) e.file = 'nope.py'
        applyEvent(live, e)
        events.push(e)
        edits.push(seq)
      } else if (r < 0.65) {
        const e = { seq, ts: seq, type: 'file.create', file: 'n' + ri(4) + '.py', content: str(ri(30)), cause: { kind: 'system' } } as CodeEvent
        applyEvent(live, e); events.push(e)
      } else if (r < 0.68 && names.length) {
        const f = pick(names)
        const e = { seq, ts: seq, type: 'file.delete', file: f, content: rnd() < 0.9 ? live[f] : live[f] + 'x' } as CodeEvent
        applyEvent(live, e); events.push(e)
      } else if (r < 0.71 && names.length) {
        const f = pick(names)
        const e = { seq, ts: seq, type: 'file.rename', file: f, to: rnd() < 0.8 ? 'r' + ri(5) + '.py' : pick(names) } as CodeEvent
        applyEvent(live, e); events.push(e)
      } else if (r < 0.8) {
        const runId = 'run' + seq
        events.push({ seq, ts: seq, type: 'run', runId, language: 'python', entry: 'f0.py' } as CodeEvent)
        if (rnd() < 0.8) {
          const all = Object.values(live).join('')
          const s = ri(all.length + 1)
          outputs.set(runId, { text: str(ri(5)) + all.slice(s, s + ri(20)) + str(ri(5)), complete: true })
        }
      } else if (edits.length) {
        const ref = rnd() < 0.9 ? pick(edits) : seq + ri(3) - 1
        const fact = pick(['instructions', 'in-files', 'in-output'] as const)
        events.push({ seq, ts: seq, type: 'note', by: rnd() < 0.95 ? 'workspace' : undefined, fact, ref, kind: 'other', text: 'x' } as CodeEvent)
      } else {
        events.push({ seq, ts: seq, type: 'attention', state: 'blur' } as CodeEvent)
      }
    }
    return { starter, events, outputs, reference: str(200) + Object.values(starter).join(' ') }
  }

  it('agrees exactly with the plain semantics when nothing limits it', () => {
    seed = 12345
    for (let k = 0; k < 4000; k++) {
      const big = k % 10 === 0
      const { starter, events, outputs, reference } = randomRecord(big ? 120 : 40, big)
      const want = refCheck(starter, events, { reference, outputs })
      const got = checkNotes(starter, events, { reference, outputs }, { notes: 1e9, replay: 1e15, search: 1e15 })
      expect(got.limited).toBeNull()
      expect(got.checks.map(({ unchecked: _u, ...c }) => c), `record ${k}`).toEqual(want)
    }
  }, 60_000)

  it('never contradicts the plain semantics within limits, and says how many it checked', () => {
    seed = 54321
    for (let k = 0; k < 3000; k++) {
      const { starter, events, outputs, reference } = randomRecord(60, k % 5 === 0)
      const want = refCheck(starter, events, { reference, outputs })
      const limits = { notes: ri(10), replay: ri(20000), search: ri(5000) }
      const got = checkNotes(starter, events, { reference, outputs }, limits)
      const bySeq = new Map(want.map((w) => [w.seq, w]))
      for (const c of got.checks) {
        if (c.unchecked) { expect(c.held).toBeNull(); continue }
        expect(c.held, JSON.stringify({ k, c, limits })).toBe(bySeq.get(c.seq)!.held)
      }
      const checked = got.checks.filter((c) => !c.unchecked).length
      if (checked < want.length) expect(got.limited).toMatchObject({ notes: want.length, checked })
      else expect(got.limited).toBeNull()
    }
  }, 60_000)

  /* Item 3: the checks run in steps. Each case below is one a browser can craft; the work between two
     pauses is counted, so the bound does not depend on the machine. Measured on an Apple M2 (warm):
     the longest step 1-8 ms, against 0.2-1.2 s for the whole check in one go before (3.3 s cold). */
  const big = (n: number, i: number) => {
    let s = ''
    let k = (i * 2654435761) >>> 0
    while (s.length < n) { k = (k * 1103515245 + 12345) >>> 0; s += String.fromCharCode(97 + ((k >>> 16) % 26)) }
    return JSON.parse(JSON.stringify(s)) as string
  }
  const crafted: Record<string, () => { starter: FileMap; events: CodeEvent[]; reference: string; outputs: Map<string, { text: string; complete: boolean }> }> = {
    'distinct pastes into a 59-file workspace, in-files': () => {
      const starter: FileMap = {}
      for (let f = 0; f < 59; f++) starter[`f${f}.py`] = big(190_000, f)
      starter['main.py'] = ''
      const events: CodeEvent[] = []
      let seq = 0
      let prev = ''
      for (let i = 0; i < 2500; i++) {
        const t = big(1000, 1000 + i)
        events.push(edit(++seq, 0, prev, t))
        events.push(note(++seq, 'in-files', seq - 1))
        prev = t
      }
      return { starter, events, reference: '', outputs: new Map() }
    },
    'a replay that spends the whole budget': () => {
      const events: CodeEvent[] = []
      let seq = 0
      for (let i = 0; i < 470_000; i++) events.push(edit(++seq, (i * 7919) % 198_999, 'y', 'y', 'type'))
      events.push(edit(++seq, 0, '', 'yyyyyyyy'))
      events.push(note(++seq, 'in-files', seq - 1))
      return { starter: { 'main.py': 'y'.repeat(199_000) }, events, reference: '', outputs: new Map() }
    },
    'edits of 5,000 changes each': () => {
      const events: CodeEvent[] = []
      let seq = 0
      const changes = Array.from({ length: 5000 }, (_, k) => ({ o: k * 39, r: 'y', t: 'y' }))
      for (let i = 0; i < 120; i++) events.push({ seq: ++seq, ts: seq, type: 'edit', file: 'main.py', changes, cause: { kind: 'tool' } } as CodeEvent)
      events.push(edit(++seq, 0, '', 'yyyyyyyy'))
      events.push(note(++seq, 'in-files', seq - 1))
      return { starter: { 'main.py': 'y'.repeat(199_000) }, events, reference: '', outputs: new Map() }
    },
    'distinct pastes against 100 long outputs, in-output': () => {
      const events: CodeEvent[] = []
      const outputs = new Map<string, { text: string; complete: boolean }>()
      let seq = 0
      for (let r = 0; r < 100; r++) {
        events.push({ seq: ++seq, ts: seq, type: 'run', runId: 'r' + r, language: 'python', entry: 'main.py' } as CodeEvent)
        outputs.set('r' + r, { text: big(262_144, r), complete: true })
      }
      let prev = ''
      for (let i = 0; i < 2000; i++) {
        const t = big(3000, 5000 + i)
        events.push(edit(++seq, 0, prev, t))
        events.push(note(++seq, 'in-output', seq - 1))
        prev = t
      }
      return { starter: { 'main.py': '' }, events, reference: '', outputs }
    },
    'distinct pastes against the largest instructions, instructions': () => {
      const events: CodeEvent[] = []
      let seq = 0
      let prev = ''
      for (let i = 0; i < 4000; i++) {
        const t = big(3000, 9000 + i)
        events.push(edit(++seq, 0, prev, t))
        events.push(note(++seq, 'instructions', seq - 1))
        prev = t
      }
      return { starter: { 'main.py': '' }, events, reference: big(2_030_000, 3), outputs: new Map() }
    },
  }
  // Instructions (20,000 characters) and 50 visible tests of 40,000 make at most about 2 million
  // characters to squash and search in one step: the largest single step there is.
  const STEP_UNITS = NOTE_CHECK_SLICE + 3 * 2_030_000 + 200_000
  for (const [name, make] of Object.entries(crafted)) {
    it(`pauses at least every ${(STEP_UNITS / 1e6).toFixed(1)} million units of work, and the answer is the same: ${name}`, () => {
      const c = make()
      const ctx = { reference: c.reference, outputs: c.outputs }
      const meter = new NoteCheckMeter()
      const steps = noteCheckSteps(c.starter, c.events, ctx, NOTE_CHECK_LIMITS, meter)
      let longest = 0
      let value
      for (;;) {
        const t0 = performance.now()
        const r = steps.next()
        longest = Math.max(longest, performance.now() - t0)
        if (r.done) { value = r.value; break }
      }
      console.log(`stepped note checks, ${name}: ${(meter.total / 1e6).toFixed(0)}M units, ${meter.pauses} pauses, longest ${(meter.maxStretch / 1e6).toFixed(2)}M units / ${longest.toFixed(1)} ms`)
      expect(meter.maxStretch).toBeLessThanOrEqual(STEP_UNITS)
      expect(meter.pauses).toBeGreaterThan(meter.total / STEP_UNITS - 1)
      // Under 100 ms here; ten times that for a slow shared runner.
      expect(longest).toBeLessThan(1_000)
      expect(value).toEqual(checkNotes(c.starter, c.events, ctx))
    }, 120_000)
  }

  it('checks an honest long record in full, in steps: 300,000 edits to a 190,000-character file', () => {
    const events: CodeEvent[] = []
    let seq = 0
    for (let i = 0; i < 300_000; i++) events.push(edit(++seq, (i * 7919) % 189_999, 'y', 'y', 'type'))
    events.push(edit(++seq, 0, '', 'yyyyyyyy'))
    events.push(note(++seq, 'in-files', seq - 1))
    const meter = new NoteCheckMeter()
    const value = checkNotes({ 'main.py': 'y'.repeat(190_000) }, events, { reference: '' }, NOTE_CHECK_LIMITS, meter)
    expect(value.limited).toBeNull()
    expect(value.checks[0].held).toBe(true)
    // Well inside the replay limit (500 million), so the limit is not what keeps the thread free.
    expect(meter.total).toBeLessThan(NOTE_CHECK_LIMITS.replay * 0.7)
    // A stretch plus one read of the file (its characters and the search over them).
    expect(meter.maxStretch).toBeLessThanOrEqual(NOTE_CHECK_SLICE + 3 * 200_000)
  }, 60_000)
})
