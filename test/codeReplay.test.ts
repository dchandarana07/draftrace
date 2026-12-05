import { describe, expect, it } from 'vitest'
import { eventProblem, filesProblem, storedPath, utf8Length, validPath, type CodeEvent } from '../src/lib/code/protocol'
import { applyChanges, applyEvent, diffAsChange, replay, sameFiles } from '../src/lib/code/replay'

const type = { kind: 'type' } as const

describe('code replay', () => {
  it('applies multi-range edits against the pre-event text', () => {
    // Three cursors typing "x" at offsets 0, 4 and 8 of "aaa\nbbb\nccc".
    const out = applyChanges('aaa\nbbb\nccc', [
      { o: 0, r: '', t: 'x' },
      { o: 8, r: '', t: 'x' },
      { o: 4, r: '', t: 'x' },
    ])
    expect(out).toBe('xaaa\nxbbb\nxccc')
  })

  it('keeps the given order for two insertions at one offset', () => {
    expect(applyChanges('ab', [{ o: 1, r: '', t: 'X' }, { o: 1, r: '', t: 'Y' }])).toBe('aXYb')
  })

  it('refuses removed text that is not in the file', () => {
    expect(applyChanges('hello', [{ o: 0, r: 'jello', t: '' }])).toEqual({ reason: 'removed text does not match file' })
  })

  it('refuses overlapping ranges and ranges past the end', () => {
    expect(applyChanges('abcdef', [{ o: 0, r: 'abc', t: '' }, { o: 2, r: 'cd', t: '' }])).toEqual({ reason: 'overlapping ranges' })
    expect(applyChanges('abc', [{ o: 2, r: 'cd', t: '' }])).toEqual({ reason: 'range past end of file' })
  })

  it('handles astral characters and CRLF as plain UTF-16 code units', () => {
    const start = 'a = "🙂"\r\nb = 2\r\n'
    const out = applyChanges(start, [{ o: 5, r: '🙂', t: '🚀🚀' }, { o: 8, r: '\r\n', t: '\n' }])
    expect(out).toBe('a = "🚀🚀"\nb = 2\r\n')
  })

  it('replays a session across files and stops at the first event that does not fit', () => {
    const events: CodeEvent[] = [
      { seq: 1, ts: 1, type: 'edit', file: 'main.py', changes: [{ o: 0, r: '', t: 'p' }], cause: type },
      { seq: 2, ts: 2, type: 'file.create', file: 'util/helper.py', content: '', cause: { kind: 'tool' } },
      { seq: 3, ts: 3, type: 'attention', state: 'blur' },
      { seq: 4, ts: 4, type: 'edit', file: 'util/helper.py', changes: [{ o: 0, r: '', t: 'x = 1\n' }], cause: { kind: 'paste.external' } },
      { seq: 5, ts: 5, type: 'file.rename', file: 'util/helper.py', to: 'helper.py' },
      { seq: 6, ts: 6, type: 'file.delete', file: 'main.py', content: 'p' },
    ]
    const done = replay({ 'main.py': '' }, events)
    expect(done.problem).toBeNull()
    expect(done.files).toEqual({ 'helper.py': 'x = 1\n' })

    const at4 = replay({ 'main.py': '' }, events, 4)
    expect(at4.files).toEqual({ 'main.py': 'p', 'util/helper.py': 'x = 1\n' })

    const bad = replay({ 'main.py': '' }, [...events, { seq: 7, ts: 7, type: 'edit', file: 'main.py', changes: [{ o: 0, r: '', t: 'q' }], cause: type }])
    expect(bad.problem).toEqual({ seq: 7, reason: 'edit to a file that does not exist' })
  })

  it('leaves files untouched when an event is refused', () => {
    const files = { 'a.py': 'one' }
    expect(applyEvent(files, { seq: 1, ts: 0, type: 'file.delete', file: 'a.py', content: 'two' })).toBe('deleted content does not match file')
    expect(applyEvent(files, { seq: 1, ts: 0, type: 'file.create', file: 'a.py', content: '', cause: type })).toBe('file already exists')
    expect(applyEvent(files, { seq: 1, ts: 0, type: 'file.rename', file: 'a.py', to: 'a.py' })).toBe('rename target unavailable')
    expect(files).toEqual({ 'a.py': 'one' })
  })

  it('diffAsChange round-trips, including surrogate pairs at the boundary', () => {
    const cases: [string, string][] = [
      ['', 'abc'], ['abc', ''], ['abc', 'abXc'], ['aaaa', 'aa'], ['x🙂y', 'x🙃y'], ['🙂🙂', '🙂'], ['a\r\nb', 'a\nb'],
    ]
    for (const [before, after] of cases) {
      const changes = diffAsChange(before, after)
      expect(applyChanges(before, changes)).toBe(after)
      for (const c of changes) {
        // Neither side of a change may start or end inside a surrogate pair.
        for (const s of [c.r, c.t]) {
          if (!s) continue
          expect(s.charCodeAt(0) >= 0xdc00 && s.charCodeAt(0) <= 0xdfff).toBe(false)
          const last = s.charCodeAt(s.length - 1)
          expect(last >= 0xd800 && last <= 0xdbff).toBe(false)
        }
      }
    }
    expect(diffAsChange('same', 'same')).toEqual([])
  })

  it('sameFiles compares paths and content exactly', () => {
    expect(sameFiles({ a: '1', b: '2' }, { b: '2', a: '1' })).toBe(true)
    expect(sameFiles({ a: '1' }, { a: '1', b: '' })).toBe(false)
    expect(sameFiles({ a: '1\n' }, { a: '1\r\n' })).toBe(false)
  })
})

describe('code protocol validation', () => {
  it('accepts workspace-relative paths only', () => {
    for (const ok of ['main.py', 'src/app/index.ts', 'data file.txt', '_private.py']) expect(validPath(ok)).toBe(true)
    for (const bad of ['', '/abs.py', '../up.py', 'a/../b', 'a//b', 'a/', 'a\\b', 'a\u0000b', './a', 'x'.repeat(201)]) {
      expect(validPath(bad)).toBe(false)
      expect(storedPath(bad)).toBe(false)
    }
  })

  it('gives new files only names the code runner accepts, and keeps older names readable', () => {
    // runner/src/protocol.ts isWorkspacePath refuses these, so a workspace holding one cannot Run.
    const runnerRefuses = ['héllo.py', 'main (copy).py', 'notes (1).txt', '.gitignore', 'a+b.py', '-x.py', 'a/b/c/d/e/f/g/h/i.py', 'x'.repeat(101)]
    // Names every plain object already has: indexing files by them in a {} misbehaves.
    const objectNames = ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf']
    for (const p of [...runnerRefuses, ...objectNames]) {
      expect(validPath(p), p).toBe(false)
      expect(eventProblem({ seq: 1, ts: 0, type: 'file.create', file: p, content: '', cause: { kind: 'type' } }), p).toBe('bad file')
      expect(eventProblem({ seq: 1, ts: 0, type: 'file.rename', file: 'main.py', to: p }), p).toBe('bad rename')
      expect(filesProblem({ [p]: '' }), p).toBe('bad path')
    }
    // A file an attempt already holds under an older name can still be edited, renamed away, deleted and replayed.
    for (const p of runnerRefuses) {
      expect(storedPath(p), p).toBe(true)
      expect(eventProblem({ seq: 1, ts: 0, type: 'edit', file: p, changes: [{ o: 0, r: '', t: 'x' }], cause: { kind: 'type' } }), p).toBeNull()
      expect(eventProblem({ seq: 1, ts: 0, type: 'file.rename', file: p, to: 'fixed.py' }), p).toBeNull()
      expect(eventProblem({ seq: 1, ts: 0, type: 'file.delete', file: p, content: '' }), p).toBeNull()
    }
    // A rename stored before the rule still replays.
    const old: CodeEvent[] = [{ seq: 1, ts: 0, type: 'file.rename', file: 'a.py', to: 'a (copy).py' }]
    expect(replay({ 'a.py': 'x' }, old)).toMatchObject({ files: { 'a (copy).py': 'x' }, problem: null })
  })

  it('refuses starter files bigger in total than the runner takes', () => {
    const big = 'é'.repeat(190_000) // 380,000 UTF-8 bytes in 190,000 UTF-16 units
    const files = Object.fromEntries(Array.from({ length: 14 }, (_, i) => [`f${i}.txt`, big]))
    expect(utf8Length(big)).toBe(380_000)
    expect(filesProblem(files)).toBe('files too large in total') // 5,320,000 bytes
    delete files['f13.txt']
    expect(filesProblem(files)).toBeNull() // 4,940,000 bytes
  })

  it('accepts each event type and rejects malformed ones', () => {
    const good: CodeEvent[] = [
      { seq: 1, ts: 0, type: 'edit', file: 'a.py', changes: [{ o: 0, r: '', t: 'x' }], cause: { kind: 'tool', detail: 'editor.action.formatDocument' }, raw: { any: 'thing' } },
      { seq: 2, ts: 0, type: 'paste', file: 'a.py', pasteId: 'p1', origin: 'internal', copyId: 'c1', chars: 3 },
      { seq: 3, ts: 0, type: 'copy', file: 'a.py', copyId: 'c1', chars: 3, cut: true },
      { seq: 4, ts: 0, type: 'attention', state: 'hidden' },
      { seq: 5, ts: 0, type: 'active', file: null },
      { seq: 6, ts: 0, type: 'run', runId: 'r1', language: 'python', entry: 'a.py' },
      { seq: 7, ts: 0, type: 'run.end', runId: 'r1', status: 'error', ms: 12, errorType: 'NameError', errorLine: 3, errorFile: 'a.py' },
      { seq: 8, ts: 0, type: 'note', ref: 2, kind: 'documentation', text: 'docs.python.org' },
      { seq: 9, ts: 0, type: 'meta', info: { editor: '1.0', jspi: true } },
    ]
    for (const e of good) expect(eventProblem(e)).toBeNull()

    const bad: unknown[] = [
      null, [], { seq: 0, ts: 0, type: 'attention', state: 'focus' },
      { seq: 1, ts: -1, type: 'attention', state: 'focus' },
      { seq: 1, ts: 0, type: 'edit', file: 'a.py', changes: [], cause: type },
      { seq: 1, ts: 0, type: 'edit', file: 'a.py', changes: [{ o: 0, r: '', t: '' }], cause: type },
      { seq: 1, ts: 0, type: 'edit', file: 'a.py', changes: [{ o: 0, r: ['x'], t: 'y' }], cause: type },
      { seq: 1, ts: 0, type: 'edit', file: '../a.py', changes: [{ o: 0, r: '', t: 'x' }], cause: type },
      { seq: 1, ts: 0, type: 'edit', file: 'a.py', changes: [{ o: 0, r: '', t: 'x' }], cause: { kind: 'human' } },
      { seq: 1, ts: 0, type: 'paste', file: 'a.py', pasteId: 'p 1', origin: 'external', chars: 1 },
      { seq: 1, ts: 0, type: 'note', kind: 'confession' },
      { seq: 1, ts: 0, type: 'meta', info: { nested: { a: 1 } } },
      { seq: 1, ts: 0, type: 'mystery' },
    ]
    for (const e of bad) expect(eventProblem(e)).not.toBeNull()
  })

  it('checks a workspace file map', () => {
    expect(filesProblem({ 'a.py': '', 'b/c.py': 'x' })).toBeNull()
    expect(filesProblem({ '/a.py': '' })).not.toBeNull()
    expect(filesProblem({ 'a.py': 5 })).not.toBeNull()
    expect(filesProblem([])).not.toBeNull()
  })
})
