import { describe, expect, it } from 'vitest'
import type { CaptureEvent, EditReason, InputEvidence, PasteLink, TextChange, TypedMatch } from '../ide/src/capture/types'
import { CaptureAdapter } from '../src/lib/code/fromCapture'
import { OriginTracker, type Run } from '../src/lib/code/origin'
import { eventProblem, type CodeEvent, type FileMap } from '../src/lib/code/protocol'
import { replay } from '../src/lib/code/replay'
import { summarize } from '../src/lib/code/summary'
import { eventShapeProblem } from '../src/lib/code/recordChecks'

type Edit = Extract<CaptureEvent, { type: 'edit' }>
type Loose = { type: CaptureEvent['type'] } & Record<string, unknown>

const KEY: EditReason = { source: 'cursor', kind: 'type', detailedSource: 'keyboard' }
const PASTE: EditReason = { source: 'cursor', kind: 'paste', detailedSource: 'keyboard' }
const command = (id: string): EditReason => ({ source: 'cursor', kind: 'executeCommands', detailedSource: id })
const input = (data?: string, detail?: string): InputEvidence => ({ type: data !== undefined ? 'textupdate' : 'beforeinput', data, detail, ageMs: 0, sameTask: true })

/** Drives an adapter the way the workbench would and keeps the editor's own view to compare against. */
class Session {
  adapter: CaptureAdapter
  events: CodeEvent[] = []
  docs: Record<string, string> = Object.create(null)
  private seq = 0
  private out = 0
  constructor(readonly start: FileMap) {
    this.adapter = new CaptureAdapter(start, 's1')
  }
  push(e: Loose): CodeEvent[] {
    const got = this.adapter.push({ ...e, seq: ++this.seq, t: 1000 + this.seq * 10 } as CaptureEvent)
      .map((ev) => ({ ...ev, seq: ++this.out }) as CodeEvent)
    for (const ev of got) expect(eventProblem(ev), JSON.stringify(ev)).toBeNull()
    this.events.push(...got)
    return got
  }
  open(path: string, text = this.start[path] ?? '') {
    this.docs[path] = text
    return this.push({ type: 'doc.open', path, text, eol: '\n', versionId: 1 })
  }
  /** `changes` as [offset, removedLength, inserted], in the editor's order (end of file first). */
  edit(path: string, changes: Array<[number, number, string]>, reason: EditReason, more: Partial<Edit> & { typed?: TypedMatch; paste?: PasteLink } = {}) {
    let text = this.docs[path]
    const full: TextChange[] = changes.map(([offset, length, inserted]) => {
      const c = { offset, length, range: [1, 1, 1, 1] as [number, number, number, number], text: inserted, removed: text.slice(offset, offset + length) }
      text = text.slice(0, offset) + inserted + text.slice(offset + length)
      return c
    })
    this.docs[path] = text
    return this.push({ type: 'edit', path, versionId: 2, reason, isFlush: false, isEolChange: false, eol: '\n', changes: full, input: null, ...more })
  }
  type(path: string, offset: number, ch: string) {
    return this.edit(path, [[offset, 0, ch]], KEY, { typed: 'exact', input: input(ch) })
  }
  /** The server's view: replay everything from the starter. */
  replayed(): FileMap {
    const r = replay(this.start, this.events)
    expect(r.problem).toBeNull()
    expect(r.files).toEqual(this.adapter.files)
    return r.files
  }
  origins(path: string): string {
    const t = new OriginTracker(this.start)
    for (const e of this.events) expect(t.apply(e)).toBeNull()
    // Adjacent runs of one kind are merged: each key press is its own run.
    const merged: Array<{ kind: string; n: number }> = []
    for (const r of t.runsOf(path) as readonly Run[]) {
      const last = merged[merged.length - 1]
      if (last && last.kind === r.kind) last.n += r.n
      else merged.push({ kind: r.kind, n: r.n })
    }
    return merged.map((r) => `${r.kind}×${r.n}`).join(' ')
  }
}

describe('capture stream to coding events', () => {
  it('Sort Lines only reorders: every line keeps the origin it had (typed stays typed)', () => {
    const lines = Array.from({ length: 30 }, (_, i) => `value_${String(29 - i).padStart(2, '0')} = compute(${i}, "x")`)
    const text = lines.join('\n') + '\n'
    const s = new Session({ 'a.py': '' })
    s.open('a.py')
    for (let i = 0; i < text.length; i++) s.type('a.py', i, text[i])
    const sorted = [...lines].sort().join('\n') + '\n'
    s.edit('a.py', [[0, text.length, sorted]], command('editor.action.sortLinesAscending'))
    expect(s.replayed()['a.py']).toBe(sorted)
    expect(s.origins('a.py')).toBe(`typed×${text.length}`)
    // A short block, and one whose lines repeat.
    const t = new Session({ 'b.py': 'zeta = 1\nalpha = 2\nzeta = 1\nmid = 3\n' })
    t.open('b.py')
    t.edit('b.py', [[0, 36, 'alpha = 2\nmid = 3\nzeta = 1\nzeta = 1\n']], command('editor.action.sortLinesAscending'))
    expect(t.replayed()['b.py']).toBe('alpha = 2\nmid = 3\nzeta = 1\nzeta = 1\n')
    expect(t.origins('b.py')).toBe('starter×36')
    // A command that changes the text is still the command's where it is new.
    const u = new Session({ 'c.py': 'b = 1\na = 2\n' })
    u.open('c.py')
    u.edit('c.py', [[0, 12, 'a = 2\nb = 10\n']], command('editor.action.sortLinesAscending'))
    expect(u.origins('c.py')).toMatch(/tool/)
  })

  it('passes typing through and separates the bracket the editor closed', () => {
    const s = new Session({ 'a.py': 'x\n' })
    s.open('a.py')
    s.type('a.py', 2, 'f')
    const got = s.edit('a.py', [[3, 0, '()']], KEY, { typed: 'auto-close', input: input('(') })
    expect(got.map((e) => e.type === 'edit' && [e.cause.kind, e.changes])).toEqual([
      ['type', [{ o: 3, r: '', t: '(' }]],
      ['auto', [{ o: 4, r: '', t: ')' }]],
    ])
    s.edit('a.py', [[4, 0, '\n    ']], KEY, { typed: 'indent', input: input(undefined, 'insertParagraph') })
    expect(s.replayed()['a.py']).toBe('x\nf(\n    )')
    expect(s.origins('a.py')).toBe('starter×2 typed×7 auto×1')
    expect(s.adapter.problems).toEqual([])
  })

  it('splits auto-close across several cursors and around a selection', () => {
    const s = new Session({ 'a.js': 'a b c' })
    s.open('a.js')
    // Three cursors typing "(": each gets "()", reported end of file first.
    s.edit('a.js', [[5, 0, '()'], [3, 0, '()'], [1, 0, '()']], KEY, { typed: 'auto-close', input: input('(') })
    expect(s.replayed()['a.js']).toBe('a() b() c()')
    expect(s.origins('a.js')).toBe('starter×1 typed×1 auto×1 starter×2 typed×1 auto×1 starter×2 typed×1 auto×1')
    // Selecting "b" and typing a quote surrounds it.
    s.edit('a.js', [[5, 0, '"'], [4, 0, '"']], KEY, { typed: 'auto-close', input: input('"') })
    expect(s.replayed()['a.js']).toBe('a() "b"() c()')
  })

  it('labels a typing edit with no matching key press as unknown, not typed', () => {
    const s = new Session({ 'a.py': '' })
    s.open('a.py')
    s.edit('a.py', [[0, 0, 'PAYLOAD']], KEY, { typed: 'mismatch', input: { type: 'keydown', detail: 'k', ageMs: 0, sameTask: true } })
    s.edit('a.py', [[7, 0, 'S']], KEY, { typed: 'no-input' })
    s.edit('a.py', [[8, 0, 'T']], { source: 'cursor', kind: 'type', detailedSource: 'page-script' }, { typed: 'no-input' })
    s.edit('a.py', [[9, 0, 'U']], { source: 'unknown', name: 'keyboard' })
    expect(s.origins('a.py')).toBe('unknown×10')
  })

  it('labels several characters from one input event unknown in every browser, typed only when keys were pressed', () => {
    const s = new Session({ 'a.py': '' })
    s.open('a.py')
    const COMPOSE: EditReason = { source: 'cursor', kind: 'compositionType', detailedSource: 'keyboard' }
    // Firefox and Safari: dictation or a text replacement is a composition no key was pressed in.
    s.edit('a.py', [[0, 0, 'h']], KEY, { typed: 'text-input', burst: true, input: { type: 'compositionupdate', data: 'hi', ageMs: 0, sameTask: true } })
    s.edit('a.py', [[1, 0, 'i']], KEY, { typed: 'text-input', burst: true, input: { type: 'compositionupdate', data: 'hi', ageMs: 0, sameTask: true } })
    s.edit('a.py', [[0, 2, 'hi']], COMPOSE, { burst: true, input: { type: 'compositionend', data: 'hi', ageMs: 0, sameTask: true } })
    // An editor that applies the whole text as one edit: still not typing.
    s.edit('a.py', [[2, 0, ' there']], KEY, { typed: 'exact', burst: true, input: { type: 'beforeinput', detail: 'insertText', data: ' there', ageMs: 0, sameTask: true } })
    expect(s.origins('a.py')).toBe('unknown×8')
    // An input method the student typed into (keys pressed during the composition): typed.
    s.edit('a.py', [[8, 0, '日本']], COMPOSE, { input: { type: 'compositionend', data: '日本', ageMs: 0, sameTask: true } })
    s.edit('a.py', [[10, 0, 'é']], KEY, { typed: 'text-input', input: { type: 'compositionupdate', data: 'éa', ageMs: 0, sameTask: true } })
    expect(s.origins('a.py')).toBe('unknown×8 typed×3') // type.ime counts as typed
  })

  it('links a paste to its record, and writes the record when the browser fired no paste event', () => {
    const s = new Session({ 'a.py': 'def area(r):\n' })
    s.open('a.py')
    s.push({ type: 'clipboard.paste', path: 'a.py', text: 'return 3.14 * r * r', origin: 'external', mimeTypes: ['text/plain'], trusted: true })
    const pasteSeq = 2
    const linked = s.edit('a.py', [[13, 0, 'return 3.14 * r * r']], PASTE, { paste: { origin: 'external', pasteSeq, trusted: true } })
    expect(linked).toHaveLength(1)
    expect(linked[0]).toMatchObject({ type: 'edit', cause: { kind: 'paste.external' }, pasteId: 's1-p1' })

    s.push({ type: 'clipboard.copy', op: 'copy', path: 'a.py', text: 'def area(r):', copyId: 'local-1', trusted: true })
    const palette = s.edit('a.py', [[32, 0, 'def area(r):']], PASTE, { paste: { origin: 'internal-by-text', copyId: 'local-1' } })
    expect(palette.map((e) => e.type)).toEqual(['paste', 'edit'])
    expect(palette[0]).toMatchObject({ origin: 'internal', copyId: 's1-local-1', pasteId: 's1-p2', chars: 12 })
    // The in-workspace copy keeps its first origin; the outside paste does not become anything else.
    expect(s.origins('a.py')).toBe('starter×13 paste.external×19 starter×12')

    const scripted = s.edit('a.py', [[44, 0, 'zz']], PASTE, { paste: { origin: 'external', trusted: false } })
    expect(scripted[0]).toMatchObject({ cause: { kind: 'unknown', detail: 'scripted paste' } })
    s.replayed()
  })

  it('maps editor commands, suggestions, undo and formatting', () => {
    const s = new Session({ 'a.py': 'one\ntwo\n' })
    s.open('a.py')
    const kinds = (evs: CodeEvent[]) => evs.map((e) => (e.type === 'edit' ? e.cause.kind : e.type))
    expect(kinds(s.edit('a.py', [[3, 1, '']], command('deleteLeft')))).toEqual(['delete'])
    expect(kinds(s.edit('a.py', [[3, 0, '\n']], { source: 'applyEdits' }, { undoRedo: 'undo' }))).toEqual(['undo'])
    expect(kinds(s.edit('a.py', [[0, 0, '    ']], command('tab')))).toEqual(['auto'])
    expect(kinds(s.edit('a.py', [[4, 0, '# ']], command('editor.action.commentLine')))).toEqual(['tool'])
    // Move line 2 above line 1: one event, two changes, end of file first.
    expect(kinds(s.edit('a.py', [[10, 4, ''], [0, 0, 'two\n']], command('editor.action.moveLinesUpAction')))).toEqual(['tool'])
    expect(kinds(s.edit('a.py', [[0, 2, 'two_words']], { source: 'suggest' }))).toEqual(['completion'])
    expect(kinds(s.edit('a.py', [[0, 0, ' ']], { source: 'unknown', name: 'formatEditsCommand' }))).toEqual(['tool'])
    expect(kinds(s.edit('a.py', [[0, 1, '']], { source: 'applyEdits' }))).toEqual(['unknown'])
    expect(s.replayed()['a.py']).toBe(s.docs['a.py'])
    // The moved line is still starter text.
    expect(s.origins('a.py')).toContain('starter')
    expect(s.adapter.problems).toEqual([])
  })

  it('keeps origins through a line-ending switch', () => {
    const s = new Session({ 'a.py': 'a\nb\n' })
    s.open('a.py')
    s.type('a.py', 1, 'X')
    const before = s.docs['a.py']
    const after = before.replace(/\n/g, '\r\n')
    s.docs['a.py'] = after
    s.push({
      type: 'edit', path: 'a.py', versionId: 3, reason: { source: 'eolChange' }, isFlush: false, isEolChange: true, eol: '\r\n', input: null,
      changes: [{ offset: 0, length: before.length, range: [1, 1, 3, 1], text: after, removed: before }],
    })
    expect(s.replayed()['a.py']).toBe('aX\r\nb\r\n')
    expect(s.origins('a.py')).toBe('starter×1 typed×1 system×1 starter×2 system×1 starter×1')
  })

  it('follows files made, renamed and deleted in the explorer', () => {
    const s = new Session({ 'main.py': 'print(1)\n', 'helper.py': 'h = 1\n' })
    s.open('main.py')
    // New file: written empty, opened, typed into.
    expect(s.push({ type: 'fs.write', path: 'notes.py', created: true, size: 0, text: '' })).toMatchObject([{ type: 'file.create', content: '', cause: { kind: 'tool' } }])
    s.open('notes.py', '')
    s.type('notes.py', 0, 'n')
    s.push({ type: 'fs.write', path: 'notes.py', created: false, size: 1, text: 'n' })

    // Rename a file with unsaved changes: the record renames what the student sees.
    s.open('helper.py')
    s.type('helper.py', 6, '#')
    expect(s.push({ type: 'fs.rename', from: 'helper.py', to: 'util.py', isDirectory: false, movedFiles: [['helper.py', 'util.py']] }).map((e) => e.type)).toEqual(['file.rename'])
    s.docs['util.py'] = s.docs['helper.py']
    expect(s.push({ type: 'doc.open', path: 'util.py', text: 'h = 1\n#', eol: '\n', versionId: 1 })).toEqual([])
    expect(s.push({ type: 'doc.close', path: 'helper.py' })).toEqual([])
    s.type('util.py', 7, '!')

    // Delete a file whose editor stays open, re-create it, and the open editor reloads.
    expect(s.push({ type: 'fs.delete', path: 'notes.py', isDirectory: false, removedFiles: ['notes.py'] })).toMatchObject([{ type: 'file.delete', content: 'n' }])
    s.push({ type: 'fs.write', path: 'notes.py', created: true, size: 0, text: '' })
    expect(s.edit('notes.py', [[0, 1, '']], { source: 'reloadFromDisk' })).toEqual([])
    s.type('notes.py', 0, 'z')

    expect(s.replayed()).toEqual({ 'main.py': 'print(1)\n', 'util.py': 'h = 1\n#!', 'notes.py': 'z' })
    expect(s.origins('util.py')).toBe('starter×6 typed×2')
    expect(s.adapter.problems).toEqual([])
  })

  it('records discarded changes and content that appears without an editor as what they are', () => {
    const s = new Session({ 'a.py': 'keep\n' })
    s.open('a.py')
    s.type('a.py', 5, 'q')
    // Closed without saving: the file goes back to what was saved.
    expect(s.push({ type: 'doc.close', path: 'a.py' })).toMatchObject([{ type: 'edit', cause: { kind: 'system', detail: 'discard' }, changes: [{ o: 5, r: 'q', t: '' }] }])
    expect(s.push({ type: 'fs.write', path: 'a.py', created: false, size: 9, text: 'keep\nmore' })).toMatchObject([{ type: 'edit', cause: { kind: 'unknown' } }])
    expect(s.push({ type: 'fs.write', path: 'b.py', created: true, size: 5, text: 'x = 1' })).toMatchObject([{ type: 'file.create', cause: { kind: 'unknown' } }])
    // Names and sizes the record cannot hold never reach it; the record says so once.
    expect(s.push({ type: 'fs.write', path: 'bad\\name.py', created: true, size: 0, text: '' })).toMatchObject([{ type: 'meta', info: { kind: 'capture-degraded' } }])
    expect(s.push({ type: 'fs.write', path: 'bad\\name.py', created: false, size: 1, text: 'x' })).toEqual([])
    expect(s.origins('a.py')).toBe('starter×5 unknown×4')
    s.replayed()
  })

  it('labels a nested closing bracket the editor re-indented as typed, the indentation as the editor\'s', () => {
    const before = 'function f(x) {\n  if (x) {\n    y()\n    '
    const s = new Session({ 'a.js': before, 'b.js': 'a\n    \n' })
    s.open('a.js')
    // What the workbench reports (ide/test/ide.browser.mjs): the line's indentation up to the
    // cursor replaced by the new indentation and the key.
    const got = s.edit('a.js', [[before.length - 4, 4, '  }']], KEY, { typed: 'reindent', input: input('}') })
    expect(got.map((e) => e.type === 'edit' && [e.cause.kind, e.changes])).toEqual([
      ['type', [{ o: before.length, r: '', t: '}' }]],
      ['auto', [{ o: before.length - 4, r: '    ', t: '  ' }]],
    ])
    expect(s.replayed()['a.js']).toBe('function f(x) {\n  if (x) {\n    y()\n  }')
    expect(s.origins('a.js')).toBe(`starter×${before.length - 4} auto×2 typed×1`)
    // Two cursors, one on an emptied line: each gets its key, the indentation is the editor's.
    s.open('b.js')
    s.edit('b.js', [[7, 0, '  ]'], [2, 4, '  ]']], KEY, { typed: 'reindent', input: input(']') })
    expect(s.replayed()['b.js']).toBe('a\n  ]\n  ]')
    expect(s.origins('b.js')).toBe('starter×2 auto×2 typed×1 starter×1 auto×2 typed×1')
    expect(s.adapter.problems).toEqual([])
  })

  it('a replace that puts text back unchanged leaves its origin alone; only the new characters are the command\'s', () => {
    const lines = ['def solve(xs):', '    seen = set()', '    return [x for x in xs if not (x in seen or seen.add(x))]']
    const s = new Session({ 'a.py': '' })
    s.open('a.py')
    s.push({ type: 'clipboard.paste', path: 'a.py', text: lines.join('\n') + '\n', origin: 'external', mimeTypes: ['text/plain'], trusted: true })
    s.edit('a.py', [[0, 0, lines.join('\n') + '\n']], PASTE, { paste: { origin: 'external', trusted: true, pasteSeq: 2 } })
    // Replace All  ^(.*\S)$ -> "$1 ": one change per line, end of file first.
    const starts = lines.map((_, i) => lines.slice(0, i).reduce((n, l) => n + l.length + 1, 0))
    s.edit('a.py', lines.map((l, i) => [starts[i], l.length, l + ' '] as [number, number, string]).reverse(), command('replaceAll'), { replace: { target: 'find-widget', text: '$1 ' } })
    // A formatter's spaces around "=": the "=" and both sides stay.
    s.edit('a.py', [[starts[1] + 1, lines[1].length + 1, '    seen  =  set() ']], { source: 'unknown', name: 'formatEditsCommand' })
    s.replayed()
    // Only spaces are the command's: every pasted character is still the paste's.
    const t = new OriginTracker(s.start)
    for (const e of s.events) t.apply(e)
    let pos = 0
    for (const r of t.runsOf('a.py')) {
      if (r.kind !== 'paste.external') expect(t.files['a.py'].slice(pos, pos + r.n).trim(), r.kind).toBe('')
      pos += r.n
    }
    const pasted = t.runsOf('a.py').filter((r) => r.kind === 'paste.external').reduce((n, r) => n + r.n, 0)
    expect(pasted).toBe(lines.join('\n').length + 1)
  })

  it('an input method that put in more characters than the keys it took is not typing', () => {
    const s = new Session({ 'a.py': '' })
    s.open('a.py')
    const COMPOSE: EditReason = { source: 'cursor', kind: 'compositionType', detailedSource: 'keyboard' }
    // Keyed: "nihon" + Space -> 日本 (3 keys reported here, 2 characters).
    s.edit('a.py', [[0, 0, '日本']], COMPOSE, { composition: { keys: 3, chars: 2 }, input: { type: 'textupdate', data: '日本', ageMs: 0, sameTask: true } })
    // One key, then a whole line picked from the input method: an accepted suggestion.
    const got = s.edit('a.py', [[2, 0, 'def solve(xs): return 1']], COMPOSE, { composition: { keys: 1, chars: 23 }, input: { type: 'textupdate', data: 'def solve(xs): return 1', ageMs: 0, sameTask: true } })
    expect(got).toMatchObject([{ type: 'edit', cause: { kind: 'completion', detail: 'input method' }, raw: { composition: { keys: 1, chars: 23 } } }])
    // The same, applied one character at a time.
    expect(s.edit('a.py', [[25, 0, 'x']], KEY, { typed: 'text-input', composition: { keys: 1, chars: 5 }, input: { type: 'textupdate', data: 'xyzzy', ageMs: 0, sameTask: true } }))
      .toMatchObject([{ cause: { kind: 'completion', detail: 'input method' } }])
    expect(s.origins('a.py')).toBe('typed×2 completion×24')
  })

  it('keeps the record\'s copy of a file while it is too long, and what comes back from a paste into it is still that paste', () => {
    const sol = 'def solve(xs):\n    return sorted(set(xs))\n'
    const s = new Session({ 'a.py': '' })
    s.open('a.py')
    for (const [i, ch] of [...'x = 1\n'].entries()) s.type('a.py', i, ch)
    s.push({ type: 'clipboard.paste', path: 'a.py', text: sol + '#'.repeat(200_001), origin: 'external', mimeTypes: ['text/plain'], trusted: true })
    const big = s.edit('a.py', [[6, 0, sol + '#'.repeat(200_001)]], PASTE, { paste: { origin: 'external', trusted: true, pasteSeq: 7 } })
    // Not deleted from the record: its copy stays, with a note that the file is not being recorded.
    expect(big.map((e) => e.type)).toEqual(['paste', 'meta'])
    expect(s.adapter.files['a.py']).toBe('x = 1\n')
    const back = s.edit('a.py', [[6 + sol.length, 200_001, '']], command('deleteLeft'))
    // The padding is gone; what is left of the paste rejoins the record as that paste, under its paste record.
    expect(back).toMatchObject([{ type: 'edit', cause: { kind: 'paste.external', detail: 'unrecorded file' }, pasteId: big[0].type === 'paste' ? big[0].pasteId : '?', changes: [{ o: 6, r: '', t: sol }] }])
    expect(s.origins('a.py')).toBe('typed×6 paste.external×' + sol.length)
    expect(summarize({ 'a.py': '' }, s.events).externalPastes).toBe(1)
    s.replayed()
  })

  it('a palette paste that overflows a file, edited while outside the record, rejoins as a paste and the rest as unrecorded', () => {
    const sol = 'def solve(xs):\n    return sorted(set(xs))\n'
    const s = new Session({ 'a.py': '' })
    s.open('a.py')
    for (const [i, ch] of [...'x = 1\n'].entries()) s.type('a.py', i, ch)
    // No browser paste event (command palette): the adapter makes the paste record itself.
    const big = s.edit('a.py', [[6, 0, sol + '#'.repeat(200_001)]], PASTE, { paste: { origin: 'external', trusted: true } })
    expect(big.map((e) => e.type)).toEqual(['paste', 'meta'])
    // Typed while the file is outside the record, before and inside the pasted text.
    s.edit('a.py', [[0, 0, 'y']], KEY, { typed: 'exact', input: { type: 'textupdate', data: 'y', ageMs: 0, sameTask: true } })
    s.edit('a.py', [[7 + 4, 0, 'Z']], KEY, { typed: 'exact', input: { type: 'textupdate', data: 'Z', ageMs: 0, sameTask: true } })
    const back = s.edit('a.py', [[7 + sol.length + 1, 200_001, '']], command('deleteLeft'))
    expect(back.map((e) => e.type === 'edit' ? e.cause.kind : e.type)).toEqual(['unknown', 'paste.external'])
    expect(s.adapter.files['a.py']).toBe('yx = 1\n' + sol.slice(0, 4) + 'Z' + sol.slice(4))
    expect(s.origins('a.py')).toBe(`unknown×1 typed×6 paste.external×4 unknown×1 paste.external×${sol.length - 4}`)
    const sum = summarize({ 'a.py': '' }, s.events)
    expect(sum.externalPastes).toBe(1)
    expect(sum.origin['paste.external']).toBe(sol.replace(/\s/g, '').length)
    s.replayed()
  })

  it('a file the record could not hold arrives as unrecorded, not as written by the workspace', () => {
    const dir = 'd'.repeat(190)
    const long = `${dir}/solution.py`
    const sol = 'def solve(xs):\n    return sorted(set(xs))\n'
    const s = new Session({ 'a.py': '' })
    s.push({ type: 'fs.mkdir', path: dir })
    s.push({ type: 'fs.write', path: long, created: true, size: 0, text: '' })
    s.open(long, '')
    s.push({ type: 'clipboard.paste', path: long, text: sol, origin: 'external', mimeTypes: ['text/plain'], trusted: true })
    s.edit(long, [[0, 0, sol]], PASTE, { paste: { origin: 'external', trusted: true } })
    s.push({ type: 'fs.write', path: long, created: false, size: sol.length, text: sol })
    const got = s.push({ type: 'fs.rename', from: dir, to: 'src', isDirectory: true, movedFiles: [[long, 'src/solution.py']] })
    expect(got).toMatchObject([{ type: 'file.create', file: 'src/solution.py', cause: { kind: 'unknown', detail: 'unrecorded file' } }])
    expect(s.origins('src/solution.py')).toBe('unknown×' + sol.length)
    // The 61st file: kept out, then labelled the same way when it can be held.
    const many = new Session(Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`f${i}.py`, ''])))
    expect(many.push({ type: 'fs.write', path: 'extra.py', created: true, size: 0, text: '' })).toMatchObject([{ type: 'meta' }])
    many.push({ type: 'fs.write', path: 'extra.py', created: false, size: 3, text: 'abc' })
    many.push({ type: 'fs.delete', path: 'f0.py', isDirectory: false, removedFiles: ['f0.py'] })
    expect(many.push({ type: 'fs.write', path: 'extra.py', created: false, size: 4, text: 'abcd' }))
      .toMatchObject([{ type: 'file.create', file: 'extra.py', cause: { kind: 'unknown', detail: 'unrecorded file' } }])
  })

  it('a typed file renamed to a name the record cannot store and back keeps its labels; changed meanwhile, it does not', () => {
    const code = 'print(1 + 2)\n'
    const typed = (s: Session) => {
      s.open('main.py', '')
      for (let i = 0; i < code.length; i++) s.type('main.py', i, code[i])
      s.push({ type: 'fs.write', path: 'main.py', created: false, size: code.length, text: code })
    }
    for (const away of ['main(1).py', 'Übung.py', '.hidden.py']) {
      const s = new Session({ 'main.py': '' })
      typed(s)
      expect(s.push({ type: 'fs.rename', from: 'main.py', to: away, isDirectory: false, movedFiles: [['main.py', away]] }).map((e) => e.type)).toEqual(['file.delete', 'meta'])
      const back = s.push({ type: 'fs.rename', from: away, to: 'main.py', isDirectory: false, movedFiles: [[away, 'main.py']] })
      expect(back).toMatchObject([{ type: 'file.create', file: 'main.py', content: code, cause: { kind: 'system', detail: 'restore' } }])
      expect(s.origins('main.py')).toBe(`typed×${code.length}`)
      s.replayed()
    }
    // Edited while it had the other name: what comes back was not recorded getting there.
    const s = new Session({ 'main.py': '' })
    typed(s)
    s.push({ type: 'fs.rename', from: 'main.py', to: 'main(1).py', isDirectory: false, movedFiles: [['main.py', 'main(1).py']] })
    s.docs['main(1).py'] = code
    s.type('main(1).py', code.length, '#')
    s.push({ type: 'fs.write', path: 'main(1).py', created: false, size: code.length + 1, text: code + '#' })
    const back = s.push({ type: 'fs.rename', from: 'main(1).py', to: 'main.py', isDirectory: false, movedFiles: [['main(1).py', 'main.py']] })
    expect(back).toMatchObject([{ type: 'file.create', file: 'main.py', cause: { kind: 'unknown', detail: 'unrecorded file' } }])
    expect(s.origins('main.py')).toBe(`unknown×${code.length + 1}`)
    // A different path that never held the text: unrecorded, as before.
    const t = new Session({ 'main.py': '' })
    typed(t)
    t.push({ type: 'fs.rename', from: 'main.py', to: 'main(1).py', isDirectory: false, movedFiles: [['main.py', 'main(1).py']] })
    expect(t.push({ type: 'fs.rename', from: 'main(1).py', to: 'other.py', isDirectory: false, movedFiles: [['main(1).py', 'other.py']] }))
      .toMatchObject([{ type: 'file.create', file: 'other.py', cause: { kind: 'unknown', detail: 'unrecorded file' } }])
    expect(t.origins('other.py')).toBe(`unknown×${code.length}`)
    // A restore whose text cannot be traced to its removal (shorter than 4 characters, or no longer
    // remembered) is unknown, never "written by the workspace".
    const short = new Session({ 'main.py': '' })
    short.open('main.py', '')
    for (const [i, ch] of [...'ab\n'].entries()) short.type('main.py', i, ch)
    short.push({ type: 'fs.rename', from: 'main.py', to: 'main(1).py', isDirectory: false, movedFiles: [['main.py', 'main(1).py']] })
    expect(short.push({ type: 'fs.rename', from: 'main(1).py', to: 'main.py', isDirectory: false, movedFiles: [['main(1).py', 'main.py']] }))
      .toMatchObject([{ type: 'file.create', cause: { kind: 'system', detail: 'restore' } }])
    expect(short.origins('main.py')).toBe('unknown×3')
    for (const detail of ['restore', 'save']) {
      const o = new OriginTracker({})
      expect(o.apply({ type: 'file.create', seq: 1, ts: 1, file: 'a.py', content: 'never removed\n', cause: { kind: 'system', detail } })).toBeNull()
      expect(o.runsOf('a.py').map((r) => r.kind)).toEqual(['unknown'])
    }
  })

  it('never splits a surrogate pair between the changes of a command or a replace', () => {
    const halves = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/
    const whole = (got: CodeEvent[]) => got.every((e) => e.type !== 'edit' || e.changes.every((c) => !halves.test(c.r) && !halves.test(c.t)))
    // Replace All across an emoji, and Sort Lines over lines holding different emoji.
    const s = new Session({ 'a.py': '' })
    s.open('a.py')
    for (const [i, ch] of [..."x = '😀'\n".split('')].entries()) s.type('a.py', i, ch)
    const doc = s.adapter.files['a.py']
    expect(whole(s.edit('a.py', [[0, doc.length - 1, "y = '😃'"]], command('editor.action.replaceAll')))).toBe(true)
    const t = new Session({ 'b.py': "status_ok = '😃'\nstatus_bad = '😀'\n" })
    t.open('b.py')
    expect(whole(t.edit('b.py', [[0, t.adapter.files['b.py'].length, "status_bad = '😀'\nstatus_ok = '😃'\n"]], command('editor.action.sortLinesAscending')))).toBe(true)
    s.replayed()
    t.replayed()
  })

  it('judges an input method commit by its keys before calling it typing', () => {
    const s = new Session({ 'a.py': '' })
    s.open('a.py')
    const line = 'def solve(xs): return 1'
    // One key into an input method, then one "type" edit that is exactly the committed text.
    const got = s.edit('a.py', [[0, 0, line]], KEY, { typed: 'exact', composition: { keys: 1, chars: line.length }, input: { type: 'textupdate', data: line, ageMs: 0, sameTask: true } })
    expect(got).toMatchObject([{ cause: { kind: 'completion', detail: 'input method' } }])
    // Keys for every character: typed through the input method.
    expect(s.edit('a.py', [[line.length, 0, '日本']], KEY, { typed: 'exact', composition: { keys: 5, chars: 2 }, input: { type: 'textupdate', data: '日本', ageMs: 0, sameTask: true } }))
      .toMatchObject([{ cause: { kind: 'type.ime' } }])
  })

  it('a starter with mixed line breaks keeps its origin when the editor evens them out', () => {
    const start = { 'a.py': 'x = 1\r\ny = 2\nz = 3\nw = 4\r\n' }
    const s = new Session(start)
    const got = s.open('a.py', 'x = 1\ny = 2\nz = 3\nw = 4\n')
    expect(got).toMatchObject([{ type: 'edit', cause: { kind: 'system', detail: 'load' }, changes: [{ o: 24, r: '\r', t: '' }, { o: 5, r: '\r', t: '' }] }])
    expect(s.origins('a.py')).toBe('starter×24')
    s.replayed()
  })

  it('records settings the student changed, not defaults the workbench registers itself', () => {
    const s = new Session({ 'a.py': '' })
    expect(s.push({ type: 'config.change', keys: ['window.newWindowProfile'], values: { 'window.newWindowProfile': null }, source: 7 })).toEqual([])
    expect(s.push({ type: 'config.change', keys: ['editor.fontSize'], values: { 'editor.fontSize': 18 }, source: 2 })).toMatchObject([{ type: 'meta', info: { kind: 'settings', keys: 'editor.fontSize' } }])
  })

  it('files named after Object.prototype members are ordinary files', () => {
    for (const name of ['constructor', 'toString', '__proto__']) {
      // Older records may hold such a file; no new file may get such a name (validPath).
      const s = new Session(JSON.parse(`{"${name}": "", "a.py": ""}`))
      expect(s.adapter.files[name]).toBe('')
      expect(s.push({ type: 'fs.write', path: 'b.py', created: true, size: 0, text: '' })).toMatchObject([{ type: 'file.create', file: 'b.py' }])
      s.open(name, '')
      expect(s.type(name, 0, 'x')).toMatchObject([{ type: 'edit', file: name, cause: { kind: 'type' } }])
      expect(s.replayed()[name]).toBe('x')
    }
  })

  it('ignores untitled documents and rate-limits scripted-input notes', () => {
    const s = new Session({ 'a.py': '' })
    expect(s.push({ type: 'doc.open', path: 'untitled:Untitled-1', text: '', eol: '\n', versionId: 1 })).toEqual([])
    s.docs['untitled:Untitled-1'] = ''
    expect(s.edit('untitled:Untitled-1', [[0, 0, 'x']], KEY, { typed: 'exact', input: input('x') })).toEqual([])
    let notes = 0
    for (let i = 0; i < 50; i++) notes += s.push({ type: 'dom.untrusted', eventType: 'keydown' }).length
    expect(notes).toBe(1)
    expect(s.push({ type: 'focus', focused: false, visible: true })).toMatchObject([{ type: 'attention', state: 'blur' }])
    expect(s.push({ type: 'focus', focused: false, visible: false })).toMatchObject([{ type: 'attention', state: 'hidden' }])
    expect(s.push({ type: 'focus', focused: false, visible: false })).toEqual([])
    s.replayed()
  })
})

describe('recorded workbench sessions', () => {
  // Real capture streams from ide/test/ide.browser.mjs: a plain student session and one that tries every trick.
  for (const name of ['plain', 'adversarial'] as const) {
    it(`${name}: every event fits the server and the files match the workbench`, async () => {
      const { readFileSync } = await import('node:fs')
      const { checkBatch } = await import('../server/lib/codeBatch')
      const { summarize } = await import('../src/lib/code/summary')
      const s = JSON.parse(readFileSync(new URL(`./fixtures/ide-session-${name}.json`, import.meta.url), 'utf8')) as { seed: FileMap; events: CaptureEvent[]; files: FileMap }
      const adapter = new CaptureAdapter(s.seed, 's1')
      const out: CodeEvent[] = []
      for (const e of s.events) for (const o of adapter.push(e)) out.push({ ...o, seq: out.length + 1 } as CodeEvent)
      expect(adapter.problems).toEqual([])
      expect(adapter.files).toEqual(s.files)
      let state = { files: s.seed, lastSeq: 0, chain: '' }
      for (let i = 0; i < out.length; i += 500) {
        const r = checkBatch(state, out.slice(i, i + 500))
        expect(r.ok).toBe(true)
        if (r.ok) state = { files: r.files, lastSeq: r.lastSeq, chain: r.chain }
      }
      expect(state.files).toEqual(s.files)
      const summary = summarize(s.seed, out)
      expect(summary.replayOk).toBe(true)
      const causes = new Map<string, number>()
      for (const e of out) if (e.type === 'edit') causes.set(e.cause.kind, (causes.get(e.cause.kind) ?? 0) + 1)
      // Real capture never produces an edit shape the server would call one the workspace does not produce.
      expect(out.filter((e) => eventShapeProblem(e)).map((e) => [e.seq, eventShapeProblem(e), e.type === 'edit' ? e.changes : null])).toEqual([])
      if (name === 'plain') {
        // An honest session has no text of unknown cause.
        expect(causes.get('unknown') ?? 0).toBe(0)
        expect(summary.origin.unknown).toBe(0)
        expect(summary.externalPastes).toBe(1)
      } else {
        // Text pasted into the Replace box and applied with Replace All is a paste, not an editor command.
        const viaReplace = out.filter((e) => e.type === 'edit' && e.cause.detail === 'find and replace')
        expect(viaReplace.length).toBeGreaterThanOrEqual(2)
        expect(viaReplace.every((e) => e.type === 'edit' && e.cause.kind === 'paste.external' && !!e.pasteId)).toBe(true)
        // Scripted edits and bulk text input never come out as typing.
        expect(out.some((e) => e.type === 'edit' && e.cause.kind === 'unknown' && e.cause.detail === 'several characters entered at once')).toBe(true)
        expect(out.some((e) => e.type === 'edit' && e.cause.kind === 'unknown' && e.cause.detail === 'scripted paste')).toBe(true)
      }
    })
  }
})
