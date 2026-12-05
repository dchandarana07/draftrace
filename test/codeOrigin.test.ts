import { describe, expect, it } from 'vitest'
import { OriginTracker, survivingChars, totalsFor, type Run } from '../src/lib/code/origin'
import type { CauseKind, CodeEvent } from '../src/lib/code/protocol'

let seq = 0
const edit = (file: string, o: number, r: string, t: string, kind: CauseKind, pasteId?: string): CodeEvent =>
  ({ seq: ++seq, ts: seq, type: 'edit', file, changes: [{ o, r, t }], cause: { kind }, pasteId })

function run(starter: Record<string, string>, events: CodeEvent[]): OriginTracker {
  const t = new OriginTracker(starter)
  for (const e of events) expect(t.apply(e)).toBeNull()
  return t
}

/** "kind×n" per run, for compact assertions. */
const shape = (runs: readonly Run[]) => runs.map((r) => `${r.kind}×${r.n}`).join(' ')
/** Like shape, with neighbouring runs of one kind merged (each key press is its own run). */
const kinds = (runs: readonly Run[]) => shape(runs.reduce<Run[]>((out, r) => {
  const last = out[out.length - 1]
  if (last && last.kind === r.kind) out[out.length - 1] = { ...last, n: last.n + r.n }
  else out.push(r)
  return out
}, []))

describe('code origin tracking', () => {
  it('labels text by the captured cause and keeps the starter separate', () => {
    seq = 0
    const t = run({ 'a.py': 'def f():\n' }, [
      edit('a.py', 9, '', '    ', 'auto'),
      edit('a.py', 13, '', 'r', 'type'),
      edit('a.py', 14, '', 'eturn', 'completion'),
      edit('a.py', 19, '', ' sorted(xs)', 'paste.external'),
    ])
    expect(t.files['a.py']).toBe('def f():\n    return sorted(xs)')
    expect(shape(t.runsOf('a.py'))).toBe('starter×9 auto×4 typed×1 completion×5 paste.external×11')
    const totals = totalsFor(t.files['a.py'], t.runsOf('a.py'))
    expect(totals.starter).toBe(7) // "def f():" without the space and newline
    expect(totals.auto).toBe(0) // indentation is whitespace
    expect(totals['paste.external']).toBe(10)
  })

  it('undo and redo restore the original origin of the text they bring back', () => {
    seq = 0
    const t = run({ 'a.py': '' }, [
      edit('a.py', 0, '', 'x = compute()', 'paste.external'),
      edit('a.py', 0, 'x = compute()', '', 'delete'),
      edit('a.py', 0, '', 'x = compute()', 'undo'),
    ])
    expect(shape(t.runsOf('a.py'))).toBe('paste.external×13')
    expect(t.runsOf('a.py')[0].seq).toBe(1)
  })

  it('moving a line inside one event keeps each character origin', () => {
    seq = 0
    const t = new OriginTracker({ 'a.py': 'one\n' })
    expect(t.apply(edit('a.py', 4, '', 'two\n', 'type'))).toBeNull()
    // Move line 2 above line 1: remove "two\n" at 4, insert it at 0.
    const move: CodeEvent = {
      seq: ++seq, ts: seq, type: 'edit', file: 'a.py', cause: { kind: 'tool', detail: 'editor.action.moveLinesUpAction' },
      changes: [{ o: 4, r: 'two\n', t: '' }, { o: 0, r: '', t: 'two\n' }],
    }
    expect(t.apply(move)).toBeNull()
    expect(t.files['a.py']).toBe('two\none\n')
    expect(shape(t.runsOf('a.py'))).toBe('typed×4 starter×4')
  })

  it('an internal paste inherits from the copied range; an untraceable one is labelled as such', () => {
    seq = 0
    const t = new OriginTracker({ 'a.py': 'base()\n' })
    const events: CodeEvent[] = [
      edit('a.py', 7, '', 'mine()', 'type'),
      { seq: ++seq, ts: seq, type: 'copy', file: 'a.py', copyId: 'c1', chars: 13, o: 0 },
      { seq: ++seq, ts: seq, type: 'paste', file: 'a.py', pasteId: 'p1', origin: 'internal', copyId: 'c1', chars: 13 },
      edit('a.py', 13, '', 'base()\nmine()', 'paste.internal', 'p1'),
      edit('a.py', 26, '', 'zzzz', 'paste.internal'),
    ]
    for (const e of events) expect(t.apply(e)).toBeNull()
    expect(shape(t.runsOf('a.py'))).toBe('starter×7 typed×6 starter×7 typed×6 paste.internal×4')
  })

  it('an external paste never inherits, even when the same text was typed and deleted before', () => {
    seq = 0
    const t = run({ 'a.py': '' }, [
      edit('a.py', 0, '', 'answer = 42', 'type'),
      edit('a.py', 0, 'answer = 42', '', 'delete'),
      edit('a.py', 0, '', 'answer = 42', 'paste.external'),
    ])
    expect(shape(t.runsOf('a.py'))).toBe('paste.external×11')
  })

  it('short tool insertions do not borrow the origin of unrelated removed text', () => {
    seq = 0
    const t = run({ 'a.py': 'x\n' }, [
      edit('a.py', 2, '', '# ', 'paste.external'),
      edit('a.py', 2, '# ', '', 'delete'),
      edit('a.py', 0, '', '# ', 'tool'),
    ])
    expect(shape(t.runsOf('a.py'))).toBe('tool×2 starter×2')
  })

  it('follows files through create, rename and delete, and counts what survives of a paste', () => {
    seq = 0
    const t = new OriginTracker({})
    const events: CodeEvent[] = [
      { seq: ++seq, ts: seq, type: 'file.create', file: 'b.py', content: '', cause: { kind: 'tool' } },
      edit('b.py', 0, '', 'import os\nprint(os.getcwd())\n', 'paste.external'),
      { seq: ++seq, ts: seq, type: 'file.rename', file: 'b.py', to: 'lib/b.py' },
      edit('lib/b.py', 10, 'print(os.getcwd())', 'print("hi")', 'type'),
    ]
    for (const e of events) expect(t.apply(e)).toBeNull()
    expect(shape(t.runsOf('lib/b.py'))).toBe('paste.external×10 typed×11 paste.external×1')
    expect(survivingChars(t, 2)).toBe(11)
    expect(t.apply({ seq: ++seq, ts: seq, type: 'file.delete', file: 'lib/b.py', content: 'nope' })).not.toBeNull()
    expect(t.files['lib/b.py']).toBe('import os\nprint("hi")\n')
  })

  it('an undo brings back the text of the edit it reverses, not the latest removal of equal text', () => {
    // Typed "data" and pasted "data"; the typed one is deleted first, then the pasted one.
    // Undo restores the pasted one first (it was removed last), then the typed one.
    seq = 0
    const a = run({ 'a.py': '' }, [
      edit('a.py', 0, '', 'data\n', 'type'),
      edit('a.py', 5, '', 'data\n', 'paste.external'),
      edit('a.py', 0, 'data', '', 'delete'),
      edit('a.py', 1, 'data', '', 'delete'),
      edit('a.py', 1, '', 'data', 'undo'),
      edit('a.py', 0, '', 'data', 'undo'),
    ])
    expect(a.files['a.py']).toBe('data\ndata\n')
    expect(kinds(a.runsOf('a.py'))).toBe('typed×5 paste.external×5')
    // The other order: the pasted one is deleted first, the typed one last.
    seq = 0
    const b = run({ 'b.py': '' }, [
      edit('b.py', 0, '', 'data\n', 'type'),
      edit('b.py', 5, '', 'data\n', 'paste.external'),
      edit('b.py', 5, 'data', '', 'delete'),
      edit('b.py', 0, 'data', '', 'delete'),
      edit('b.py', 0, '', 'data', 'undo'),
      edit('b.py', 5, '', 'data', 'undo'),
    ])
    expect(kinds(b.runsOf('b.py'))).toBe('typed×5 paste.external×5')
  })

  it('one undo restores a word deleted key by key; redo takes it out again and puts it back', () => {
    seq = 0
    const events = [edit('a.py', 0, '', 'x = ', 'type')]
    for (const ch of 'world') events.push(edit('a.py', events.length + 3, '', ch, 'type'))
    // Backspace five times: one record event per key.
    for (let i = 4; i >= 0; i--) events.push(edit('a.py', 4 + i, 'world'[i], '', 'delete'))
    const t = run({ 'a.py': '' }, [...events, edit('a.py', 4, '', 'world', 'undo')])
    expect(kinds(t.runsOf('a.py'))).toBe('typed×9')
    expect(t.lastOwn).toBeNull()
    // Undo of the typing (removes "world"), then redo puts back what the typing inserted.
    expect(t.apply(edit('a.py', 4, 'world', '', 'undo'))).toBeNull()
    expect(t.apply(edit('a.py', 4, '', 'world', 'redo'))).toBeNull()
    expect(kinds(t.runsOf('a.py'))).toBe('typed×9')
  })

  it('an undo that reverses no recorded edit is untraced, however recently the same text was removed', () => {
    seq = 0
    const t = run({ 'a.py': '' }, [
      edit('a.py', 0, '', 'secret()', 'paste.external'),
      edit('a.py', 0, 'secret()', '', 'delete'),
      edit('a.py', 0, '', 'x', 'type'),
      // Not the inverse of the newest edit (that would remove "x"): no trace.
      edit('a.py', 1, '', 'secret()', 'undo'),
    ])
    expect(shape(t.runsOf('a.py'))).toBe('typed×1 unknown×8')
    expect(t.lastOwn).toMatchObject({ kind: 'unknown' })
  })

  it('an undo after hundreds of other removals is still traced', () => {
    seq = 0
    const events = [edit('a.py', 0, '', 'def important():\n', 'paste.external'), edit('a.py', 0, 'def important():\n', '', 'delete')]
    for (let i = 0; i < 450; i++) {
      const w = `v${i}=1\n`
      events.push(edit('a.py', 0, '', w, 'type'), edit('a.py', 0, w, '', 'undo'))
    }
    const t = run({ 'a.py': '' }, [...events, edit('a.py', 0, '', 'def important():\n', 'undo')])
    expect(shape(t.runsOf('a.py'))).toBe('paste.external×17')
  })

  it('an undo past the history kept for its file is unknown, and the tracker says the history ran out', () => {
    seq = 0
    // 501 one-character deletions of pasted text, then one undo bringing all of it back: the edits
    // it reverses go back further than HISTORY_WALK (500), so it is not matched.
    const pasted = 'x'.repeat(501)
    const events = [edit('a.py', 0, '', pasted, 'paste.external')]
    for (let i = 0; i < 501; i++) events.push(edit('a.py', 500 - i, 'x', '', 'delete'))
    const undo = edit('a.py', 0, '', pasted, 'undo')
    const t = run({ 'a.py': '' }, [...events, undo])
    expect(shape(t.runsOf('a.py'))).toBe('unknown×501')
    expect(t.beyondHistory).toEqual({ first: undo.seq, count: 1 })
    expect(t.limitedAt).toBeNull()
    expect(t.clone().beyondHistory).toEqual({ first: undo.seq, count: 1 })
  })

  it('an undo of edits dropped from a long file history says so too; one that matches nothing in a short history does not', () => {
    seq = 0
    // 1,001 key presses: the oldest 501 are dropped (HISTORY_MAX 1000, HISTORY_KEEP 500).
    const typing: CodeEvent[] = []
    for (let i = 0; i < 1001; i++) typing.push(edit('a.py', i, '', 'k', 'type'))
    // Undo the 500 kept ones one by one (matched), then one more: its edit was dropped.
    const undos: CodeEvent[] = []
    for (let i = 1000; i >= 501; i--) undos.push(edit('a.py', i, 'k', '', 'undo'))
    const deeper = edit('a.py', 500, 'k', '', 'undo')
    const t = run({ 'a.py': '' }, [...typing, ...undos])
    expect(t.beyondHistory).toBeNull()
    expect(t.apply(deeper)).toBeNull()
    // It only removes text: no label depends on it, so the record has nothing to say about it.
    expect(t.beyondHistory).toBeNull()
    // The same history after a rename is the same history; an unmatched undo there that brings
    // text back (labelled unknown) is said.
    expect(t.apply({ seq: ++seq, ts: seq, type: 'file.rename', file: 'a.py', to: 'b.py' })).toBeNull()
    const back = edit('b.py', 0, '', 'secret()', 'undo')
    expect(t.apply(back)).toBeNull()
    expect(t.beyondHistory).toEqual({ first: back.seq, count: 1 })

    // A short history that has nothing to match: untraced, but no limit was the reason.
    seq = 0
    const short = run({ 'a.py': '' }, [
      edit('a.py', 0, '', 'secret()', 'paste.external'),
      edit('a.py', 0, 'secret()', '', 'delete'),
      edit('a.py', 0, '', 'x', 'type'),
      edit('a.py', 1, '', 'secret()', 'undo'),
    ])
    expect(shape(short.runsOf('a.py'))).toBe('typed×1 unknown×8')
    expect(short.beyondHistory).toBeNull()
  })

  it('a created file takes the labels of removed text only where an edit would: a move or restore of 4+ characters', () => {
    const create = (file: string, content: string, cause: CodeEvent extends infer E ? E extends { type: 'file.create'; cause: infer C } ? C : never : never): CodeEvent =>
      ({ seq: ++seq, ts: seq, type: 'file.create', file, content, cause })
    seq = 0
    // A typed "7" deleted, then a file created with "7" and no captured cause: unknown, not typed.
    const one = run({ 'a.py': '' }, [edit('a.py', 0, '', '7', 'type'), edit('a.py', 0, '7', '', 'delete'), create('n.txt', '7', { kind: 'unknown', detail: 'file created with content' })])
    expect(shape(one.runsOf('n.txt'))).toBe('unknown×1')
    // The same with longer text: still its own cause, whatever was removed.
    seq = 0
    const long = run({ 'a.py': '' }, [edit('a.py', 0, '', 'print(1)', 'type'), edit('a.py', 0, 'print(1)', '', 'delete'), create('n.py', 'print(1)', { kind: 'unknown' })])
    expect(shape(long.runsOf('n.py'))).toBe('unknown×8')
    // A program's write is the program's, even of text the student typed and deleted.
    seq = 0
    const prog = run({ 'a.py': '' }, [edit('a.py', 0, '', 'print(1)', 'type'), edit('a.py', 0, 'print(1)', '', 'delete'), create('out.txt', 'print(1)', { kind: 'system', detail: 'run' })])
    expect(shape(prog.runsOf('out.txt'))).toBe('system×8')
    // A deleted file restored (the adapter saw that name hold exactly this text) keeps its labels.
    seq = 0
    const restored = run({ 'a.py': '' }, [
      edit('a.py', 0, '', 'print(1)', 'type'),
      { seq: ++seq, ts: seq, type: 'file.delete', file: 'a.py', content: 'print(1)' },
      create('a.py', 'print(1)', { kind: 'system', detail: 'restore' }),
    ])
    expect(shape(restored.runsOf('a.py'))).toBe('typed×8')
    // ... but not for fewer than 4 characters, as for an edit: that text is unknown (it is not the
    // workspace's own writing, and its removal cannot be told apart from a chance match).
    seq = 0
    const short = run({ 'a.py': '' }, [
      edit('a.py', 0, '', 'x=1', 'type'),
      { seq: ++seq, ts: seq, type: 'file.delete', file: 'a.py', content: 'x=1' },
      create('a.py', 'x=1', { kind: 'system', detail: 'restore' }),
    ])
    expect(shape(short.runsOf('a.py'))).toBe('unknown×3')
    // An editor command that moves text into a new file inherits, as its edit would.
    seq = 0
    const moved = run({ 'a.py': 'def f():\n    return 1\n' }, [
      edit('a.py', 0, 'def f():\n    return 1\n', '', 'cut'),
      create('b.py', 'def f():\n    return 1\n', { kind: 'tool' }),
    ])
    expect(shape(moved.runsOf('b.py'))).toBe('starter×22')
  })

  it('files named after Object.prototype members are ordinary files', () => {
    for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      seq = 0
      const t = new OriginTracker(JSON.parse(`{"${name}": "a"}`))
      expect(t.files[name]).toBe('a')
      expect(t.apply(edit(name, 1, '', 'b', 'type'))).toBeNull()
      expect(t.clone().files[name]).toBe('ab')
      const other = name === 'toString' ? 'valueOf' : 'toString'
      expect(t.apply({ seq: ++seq, ts: seq, type: 'file.create', file: other, content: '', cause: { kind: 'tool' } })).toBeNull()
      expect(t.apply({ seq: ++seq, ts: seq, type: 'file.rename', file: name, to: 'x.py' })).toBeNull()
      expect(t.apply({ seq: ++seq, ts: seq, type: 'file.rename', file: 'x.py', to: name })).toBeNull()
      expect(Object.keys(t.files).sort()).toEqual([name, other].sort())
      expect(shape(t.runsOf(name))).toBe('starter×1 typed×1')
    }
  })

  it('refuses an edit that does not fit and stays unchanged', () => {
    seq = 0
    const t = new OriginTracker({ 'a.py': 'abc' })
    expect(t.apply(edit('a.py', 0, 'xyz', '', 'delete'))).toBe('removed text does not match file')
    expect(t.files['a.py']).toBe('abc')
    expect(shape(t.runsOf('a.py'))).toBe('starter×3')
  })
})

describe('the work origin tracking may take', () => {
  it('matches undos of nearby edits in a large file without rebuilding it, and stops a crafted list early, saying where', () => {
    // Crafted: 500 one-character edits, then 1000 "undos" whose lengths match every step but whose text never does.
    const big = 'a'.repeat(190_000)
    const crafted: CodeEvent[] = []
    let n = 0
    let text = big
    for (let i = 0; i < 500; i++) {
      crafted.push({ seq: ++n, ts: n, type: 'edit', file: 'a.py', changes: [{ o: i, r: text[i], t: 'b' }], cause: { kind: 'type' } })
      text = text.slice(0, i) + 'b' + text.slice(i + 1)
    }
    for (let i = 0; i < 1000; i++) {
      const o = 100_000 + i
      crafted.push({ seq: ++n, ts: n, type: 'edit', file: 'a.py', changes: [{ o, r: text[o], t: 'c' }], cause: { kind: 'undo' } })
      text = text.slice(0, o) + 'c' + text.slice(o + 1)
    }
    const t0 = performance.now()
    const t = run({ 'a.py': big }, crafted)
    // Took about 15 s before the work was bounded.
    expect(performance.now() - t0).toBeLessThan(2_000)
    expect(t.limitedAt).toBe(501)
    expect(t.files['a.py']).toBe(text)

    // Honest: bursts typed into a large file and undone are matched as before, with no limit reached.
    let doc = Array.from({ length: 6000 }, (_, i) => `line_${i} = compute(${i})`).join('\n')
    const start = doc
    const honest: CodeEvent[] = []
    n = 0
    for (let b = 0; b < 100; b++) {
      const at = (b * 7919) % doc.length
      const word = `value_${b}`
      const before = doc
      for (let k = 0; k < word.length; k++) {
        honest.push({ seq: ++n, ts: n, type: 'edit', file: 'a.py', changes: [{ o: at + k, r: '', t: word[k] }], cause: { kind: 'type' } })
        doc = doc.slice(0, at + k) + word[k] + doc.slice(at + k)
      }
      if (b % 2 === 0) {
        honest.push({ seq: ++n, ts: n, type: 'edit', file: 'a.py', changes: [{ o: at, r: word, t: '' }], cause: { kind: 'undo' } })
        doc = before
      }
    }
    const h = run({ 'a.py': start }, honest)
    expect(h.limitedAt).toBeNull()
    // The words typed in odd bursts stay typed; the even ones were undone.
    const kept = Array.from({ length: 50 }, (_, i) => `value_${2 * i + 1}`).join('').length
    expect(totalsFor(h.files['a.py'], h.runsOf('a.py')).typed).toBe(kept)
    expect(totalsFor(h.files['a.py'], h.runsOf('a.py')).unknown).toBe(0)
  })

  it('looks up repeated text once per event, and only while the budget lasts', () => {
    const files: Record<string, string> = {}
    for (let i = 0; i < 20; i++) files[`f${i}.py`] = 'x'.repeat(190_000)
    const changes = Array.from({ length: 200 }, (_, i) => ({ o: (199 - i) * 2, r: '', t: `${String(i).padStart(3, '0')}y${'x'.repeat(15)}` }))
    const t0 = performance.now()
    const t = run(files, [{ seq: 1, ts: 1, type: 'edit', file: 'f0.py', changes, cause: { kind: 'tool' } }])
    expect(performance.now() - t0).toBeLessThan(500)
    expect(t.limitedAt).toBe(1)
    // A duplicated line in an ordinary workspace is still found.
    const d = run({ 'a.py': 'total = price * qty\n', 'b.py': '' }, [{ seq: 1, ts: 1, type: 'edit', file: 'b.py', changes: [{ o: 0, r: '', t: 'total = price * qty\n' }], cause: { kind: 'tool' } }])
    expect(shape(d.runsOf('b.py'))).toBe('starter×20')
    expect(d.limitedAt).toBeNull()
  })
  it('labels an in-workspace paste whose source the budget could not look for as unknown, not as copied inside', () => {
    // 20 big files: looking for each pasted text in all of them costs more than one event may spend.
    const files: Record<string, string> = {}
    for (let i = 0; i < 20; i++) files[`f${i}.py`] = 'x'.repeat(190_000)
    const changes = Array.from({ length: 200 }, (_, i) => ({ o: (199 - i) * 2, r: '', t: `${String(i).padStart(3, '0')}pasted text` }))
    const t = run(files, [{ seq: 1, ts: 1, type: 'edit', file: 'f0.py', changes, cause: { kind: 'paste.internal' } }])
    expect(t.limitedAt).toBe(1)
    const totals = totalsFor(t.files['f0.py'], t.runsOf('f0.py'))
    expect(totals['paste.internal']).toBe(0)
    expect(totals.unknown).toBe(changes.reduce((n, c) => n + c.t.replace(/\s/g, '').length, 0))
    // Within the budget, an in-workspace paste of text that is nowhere else stays one.
    const ok = run({ 'a.py': 'abc', 'b.py': '' }, [{ seq: 1, ts: 1, type: 'edit', file: 'b.py', changes: [{ o: 0, r: '', t: 'fresh words' }], cause: { kind: 'paste.internal' } }])
    expect(totalsFor(ok.files['b.py'], ok.runsOf('b.py'))['paste.internal']).toBe(10)
  })

  it('looks up repeated text in time linear in the files, whatever the text (repetitive text and pattern)', () => {
    const k = 45_000
    const t0 = performance.now()
    const t = run({ 'a.py': 'a'.repeat(199_000), 'b.py': '' }, [
      { seq: 1, ts: 1, type: 'edit', file: 'b.py', changes: [{ o: 0, r: '', t: 'a'.repeat(k) + 'b' + 'a'.repeat(k) }], cause: { kind: 'paste.internal' } },
      { seq: 2, ts: 2, type: 'edit', file: 'b.py', changes: [{ o: 0, r: '', t: 'a'.repeat(k + 1) + 'b' + 'a'.repeat(k - 1) }], cause: { kind: 'paste.internal' } },
    ])
    // Took 2.4 s with the engine's own search.
    expect(performance.now() - t0).toBeLessThan(500)
    expect(t.files['b.py'].length).toBe(4 * k + 2)
  })
})

describe('pastes whose text the record does not carry', () => {
  it('are counted, so a summary never says there were no pastes from outside when one went in unrecorded', async () => {
    const { summarize } = await import('../src/lib/code/summary')
    const s = summarize({ 'a.py': '' }, [
      { seq: 1, ts: 1, type: 'paste', file: 'a.py', pasteId: 'p1', origin: 'external', chars: 200_100 },
      { seq: 2, ts: 2, type: 'meta', info: { kind: 'capture-degraded', detail: 'not recorded while longer than the record can hold: a.py' } },
      { seq: 3, ts: 3, type: 'edit', file: 'a.py', changes: [{ o: 0, r: '', t: 'def f(): pass\n' }], cause: { kind: 'unknown', detail: 'unrecorded file' } },
      { seq: 4, ts: 4, type: 'paste', file: 'a.py', pasteId: 'p2', origin: 'external', chars: 3 },
      { seq: 5, ts: 5, type: 'edit', file: 'a.py', pasteId: 'p2', changes: [{ o: 0, r: '', t: 'abc' }], cause: { kind: 'paste.external' } },
      { seq: 6, ts: 6, type: 'paste', file: 'a.py', pasteId: 'p3', origin: 'internal', chars: 3 },
    ])
    expect(s.externalPastes).toBe(1)
    expect(s.unlinkedExternalPastes).toBe(1)
  })
})
