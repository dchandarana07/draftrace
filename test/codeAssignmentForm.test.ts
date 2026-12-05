import { describe, expect, it } from 'vitest'
import {
  BODY_BYTES,
  DEFAULT_RUN_SECONDS,
  bodyBytes,
  nextTest,
  sameForm,
  FORM_LIMITS,
  LOCKED_KEYS,
  blankTest,
  changeLanguage,
  emptyForm,
  fromServer,
  indentEdit,
  isoToLocalInput,
  localInputToIso,
  nextFileName,
  pathProblem,
  restoreLocked,
  toBody,
  toUpdateBody,
  validate,
  warnings,
  type FormState,
} from '../src/code/assignmentForm'
import { validPath } from '../src/lib/code/protocol'
import type { CodeAssignmentRow, CodeConfigRow } from '../src/code/types'

const valid = (patch: Partial<FormState> = {}): FormState => ({ ...emptyForm('python'), title: 'Word counts', ...patch })

const row = (patch: Partial<CodeAssignmentRow> = {}): CodeAssignmentRow => ({
  id: '00000000-0000-4000-8000-000000000001',
  title: 'Word counts',
  instructions: 'Count the words.',
  published: 'true',
  unlockAt: '2026-11-20T16:00:00.000Z',
  lockAt: null,
  timeLimitMin: 45,
  entryToken: 'tok',
  mode: 'code',
  ...patch,
})

const config = (patch: Partial<CodeConfigRow> = {}): CodeConfigRow => ({
  assignmentId: '00000000-0000-4000-8000-000000000001',
  language: 'python',
  entry: 'main.py',
  // jsonb key order: not the order the instructor typed.
  starter: { 'util/text.py': 'def words(s):\n    return s.split()\n', 'main.py': 'print(1)\n', 'README.md': 'read me' },
  tests: [
    { name: 'Two words', stdin: 'a b\n', expected: '2\n' },
    { name: 'Empty', stdin: '', expected: '0\n', hidden: true },
  ],
  settings: { runSeconds: 5, reflection: true },
  ...patch,
})

describe('defaults', () => {
  it('starts with one runnable file per language and a valid form once titled', () => {
    for (const lang of ['python', 'javascript', 'typescript'] as const) {
      const f = emptyForm(lang)
      expect(f.files).toHaveLength(1)
      expect(f.entryId).toBe(f.files[0].id)
      expect(f.runSeconds).toBe(String(DEFAULT_RUN_SECONDS))
      expect(validate({ ...f, title: 'x' })).toEqual({})
      expect(warnings({ ...f, title: 'x' })).toEqual({})
    }
    expect(emptyForm('python').files[0].path).toBe('main.py')
    expect(emptyForm('javascript').files[0].path).toBe('main.js')
    expect(emptyForm('typescript').files[0].path).toBe('main.ts')
  })

  it('swaps the starter on a language change only while it is untouched', () => {
    const js = changeLanguage(emptyForm('python'), 'javascript')
    expect(js.files.map((f) => f.path)).toEqual(['main.js'])
    expect(js.entryId).toBe(js.files[0].id)

    const edited = emptyForm('python')
    edited.files[0] = { ...edited.files[0], content: 'print("mine")\n' }
    const kept = changeLanguage(edited, 'javascript')
    expect(kept.language).toBe('javascript')
    expect(kept.files[0].content).toBe('print("mine")\n')
    expect(warnings(kept).entry).toMatch(/main\.py as JavaScript/)
  })

  it('names a new test with an unused number', () => {
    const a = blankTest(1)
    const c = { ...blankTest(3), name: 'Test 3' }
    expect(nextTest([a, c]).name).toBe('Test 4')
    expect(nextTest([]).name).toBe('Test 1')
  })

  it('treats a change that was undone as no change', () => {
    const f = emptyForm('python')
    expect(sameForm({ ...f, reflection: !f.reflection }, f)).toBe(false)
    expect(sameForm({ ...f, reflection: f.reflection }, f)).toBe(true)
    expect(sameForm(changeLanguage(changeLanguage(f, 'javascript'), 'python'), f)).toBe(true)
  })

  it('picks a free name for a new file', () => {
    const f = emptyForm('typescript')
    expect(nextFileName(f.files, 'typescript')).toBe('helper.ts')
    const two = [...f.files, { id: 'x', path: 'helper.ts', content: '' }]
    expect(nextFileName(two, 'typescript')).toBe('helper2.ts')
  })
})

describe('validate', () => {
  it('requires a title of at most 300 characters', () => {
    expect(validate(valid({ title: '   ' })).title).toBeTruthy()
    expect(validate(valid({ title: 'x'.repeat(300) })).title).toBeUndefined()
    expect(validate(valid({ title: 'x'.repeat(301) })).title).toMatch(/300/)
  })

  it('flags instructions the server would cut short', () => {
    expect(validate(valid({ instructions: 'x'.repeat(FORM_LIMITS.instructionsChars) })).instructions).toBeUndefined()
    expect(validate(valid({ instructions: 'x'.repeat(FORM_LIMITS.instructionsChars + 1) })).instructions).toBeTruthy()
  })

  it('gives a specific reason for each bad path, and agrees with validPath', () => {
    const cases = ['', ' ', '/main.py', 'src/', 'a//b.py', './main.py', 'a/../b.py', 'a\\b.py', 'tab\there.py', 'x'.repeat(201)]
    for (const p of cases) {
      expect(pathProblem(p), p).toBeTruthy()
      expect(validPath(p.trim()), p).toBe(false)
    }
    for (const p of ['main.py', 'src/util/helpers.py', 'data/input 1.txt', '_private.py', `${'x'.repeat(99)}/${'y'.repeat(100)}`]) {
      expect(pathProblem(p), p).toBeNull()
      expect(validPath(p), p).toBe(true)
    }
  })

  it('also refuses paths the code runner would refuse', () => {
    // runner/src/protocol.ts isWorkspacePath refuses all of these, and so does validPath now.
    for (const p of ['.gitignore', 'données é.py', 'a/b/c/d/e/f/g/h/i.py', 'x'.repeat(101), 'a+b.py', '-x.py']) {
      expect(validPath(p), p).toBe(false)
      expect(pathProblem(p), p).toBeTruthy()
    }
    expect(pathProblem('a/b/c/d/e/f/g/h.py')).toBeNull()
  })

  it('catches duplicate names and a file used as a folder', () => {
    const f = valid()
    const dup = { ...f, files: [...f.files, { id: 'dup', path: ' main.py ', content: '' }] }
    const e = validate(dup)
    expect(e[`file:dup:path`]).toMatch(/already/)
    expect(e[`file:${f.files[0].id}:path`]).toMatch(/already/)

    const clash = { ...f, files: [...f.files, { id: 'a', path: 'lib', content: '' }, { id: 'b', path: 'lib/x.py', content: '' }] }
    expect(validate(clash)['file:b:path']).toMatch(/lib is a file/)
  })

  it('enforces file count, per-file size and total size', () => {
    const f = valid()
    const many = Array.from({ length: 61 }, (_, i) => ({ id: `m${i}`, path: `f${i}.py`, content: '' }))
    expect(validate({ ...f, files: many, entryId: 'm0' }).files).toMatch(/60/)
    expect(validate({ ...f, files: [], entryId: '' }).files).toMatch(/at least one/)

    const big = { id: 'big', path: 'big.py', content: 'x'.repeat(FORM_LIMITS.fileChars + 1) }
    expect(validate({ ...f, files: [big], entryId: 'big' })['file:big:content']).toBeTruthy()
    const atLimit = { ...big, content: 'x'.repeat(FORM_LIMITS.fileChars) }
    expect(validate({ ...f, files: [atLimit], entryId: 'big' })).toEqual({})

    const six = Array.from({ length: 6 }, (_, i) => ({ id: `s${i}`, path: `s${i}.py`, content: 'x'.repeat(FORM_LIMITS.fileChars) }))
    expect(validate({ ...f, files: six, entryId: 's0' }).files).toMatch(/400,000/)
  })

  it('keeps the whole request under the server body limit', () => {
    // Each part is within its own limit, but 50 tests of 20,000 characters each way do not fit one request.
    const f = valid()
    const big = { ...f, tests: Array.from({ length: 50 }, (_, i) => ({ ...blankTest(i + 1), name: `t${i}`, stdin: 'x'.repeat(20_000), expected: 'y'.repeat(20_000) })) }
    expect(validate(big).files).toBeUndefined()
    expect(validate(big).size).toMatch(/too large/)
    expect(bodyBytes(toBody(big))).toBeGreaterThan(BODY_BYTES)
    expect(validate(valid()).size).toBeUndefined()
  })

  it('needs the Run file to be one of the starter files', () => {
    expect(validate(valid({ entryId: 'gone' })).entry).toBeTruthy()
  })

  it('checks tests like the server, but marks each bad one', () => {
    const ok = blankTest(1)
    const unnamed = { ...blankTest(2), name: '  ' }
    const longIn = { ...blankTest(3), stdin: 'x'.repeat(20_001) }
    const longOut = { ...blankTest(4), expected: 'x'.repeat(20_001) }
    const e = validate(valid({ tests: [ok, unnamed, longIn, longOut] }))
    expect(e[`test:${ok.id}:name`]).toBeUndefined()
    expect(e[`test:${unnamed.id}:name`]).toBeTruthy()
    expect(e[`test:${longIn.id}:stdin`]).toBeTruthy()
    expect(e[`test:${longOut.id}:expected`]).toBeTruthy()
    expect(validate(valid({ tests: Array.from({ length: 51 }, (_, i) => blankTest(i)) })).tests).toMatch(/50/)
    expect(validate(valid({ tests: Array.from({ length: 50 }, (_, i) => blankTest(i)) })).tests).toBeUndefined()
  })

  it('accepts only whole numbers in range for the limits', () => {
    for (const s of ['', '0', '121', '1.5', '-3', 'ten']) expect(validate(valid({ runSeconds: s })).runSeconds, s).toBeTruthy()
    for (const s of ['1', '120', ' 30 ']) expect(validate(valid({ runSeconds: s })).runSeconds, s).toBeUndefined()
    for (const s of ['0', '601', '2.5', 'x']) expect(validate(valid({ timeLimit: s })).timeLimit, s).toBeTruthy()
    for (const s of ['', '1', '600']) expect(validate(valid({ timeLimit: s })).timeLimit, s).toBeUndefined()
  })

  it('wants the closing time after the opening time', () => {
    expect(validate(valid({ opensAt: '2026-12-01T10:00', closesAt: '2026-12-01T09:00' })).closesAt).toBeTruthy()
    expect(validate(valid({ opensAt: '2026-12-01T10:00', closesAt: '2026-12-01T10:00' })).closesAt).toBeTruthy()
    expect(validate(valid({ opensAt: '2026-12-01T10:00', closesAt: '2026-12-01T11:00' })).closesAt).toBeUndefined()
    expect(validate(valid({ closesAt: '2026-12-01T11:00' }))).toEqual({})
  })

  it('warns about a closing time already past', () => {
    const now = new Date('2026-12-02T00:00').getTime()
    expect(warnings(valid({ closesAt: '2026-12-01T11:00' }), now).closesAt).toBeTruthy()
    expect(warnings(valid({ closesAt: '2026-12-03T11:00' }), now).closesAt).toBeUndefined()
  })

  it('does not hold a locked form to the fields it will not send', () => {
    const f = valid({ files: [], entryId: '', timeLimit: '9999' })
    expect(validate(f).files).toBeTruthy()
    expect(validate(f, { locked: true })).toEqual({})
  })
})

describe('request bodies', () => {
  it('builds the full POST body', () => {
    const f = valid({
      instructions: '  Read two numbers.  ',
      tests: [{ ...blankTest(1), name: ' Adds ', stdin: '1 2\n', expected: '3\n' }, { ...blankTest(2), hidden: true }],
      runSeconds: '15',
      reflection: false,
      timeLimit: '45',
      opensAt: '2026-12-01T09:30',
      published: true,
    })
    f.files[0] = { ...f.files[0], path: ' main.py ' }
    const body = toBody(f)
    expect(body.title).toBe('Word counts')
    expect(body.instructions).toBe('Read two numbers.')
    expect(body.language).toBe('python')
    expect(body.entry).toBe('main.py')
    expect(Object.keys(body.starter)).toEqual(['main.py'])
    expect(body.tests).toEqual([
      { name: 'Adds', stdin: '1 2\n', expected: '3\n' },
      { name: 'Test 2', stdin: '', expected: '', hidden: true },
    ])
    expect(body.settings).toEqual({ runSeconds: 15, reflection: false })
    expect(body.timeLimitMin).toBe(45)
    expect(body.unlockAt).toBe(new Date('2026-12-01T09:30').toISOString())
    expect(body.lockAt).toBeNull()
    expect(body.published).toBe(true)
    expect(toBody(valid()).instructions).toBeNull()
    expect(toBody(valid()).timeLimitMin).toBeNull()
  })

  it('round-trips datetime-local values in local time', () => {
    expect(isoToLocalInput(localInputToIso('2026-07-04T18:05'))).toBe('2026-07-04T18:05')
    expect(isoToLocalInput(localInputToIso('2026-01-15T00:00'))).toBe('2026-01-15T00:00')
    expect(isoToLocalInput(localInputToIso('2026-12-31T23:59'))).toBe('2026-12-31T23:59')
    const iso = '2026-11-20T16:00:00.000Z'
    expect(new Date(localInputToIso(isoToLocalInput(iso))!).getTime()).toBe(new Date(iso).getTime())
    expect(isoToLocalInput(null)).toBe('')
    expect(isoToLocalInput('nonsense')).toBe('')
    expect(localInputToIso('')).toBeNull()
  })

  it('loads a saved assignment with the Run file first and the rest by path', () => {
    const f = fromServer(row(), config())
    expect(f.files.map((x) => x.path)).toEqual(['main.py', 'README.md', 'util/text.py'])
    expect(f.files.find((x) => x.id === f.entryId)?.path).toBe('main.py')
    expect(f.tests.map((t) => t.hidden)).toEqual([false, true])
    expect(f.runSeconds).toBe('5')
    expect(f.reflection).toBe(true)
    expect(f.timeLimit).toBe('45')
    expect(f.published).toBe(true)
    expect(validate(f)).toEqual({})
  })

  it('reads missing settings and a null published flag the way the server does', () => {
    const f = fromServer(row({ published: null, instructions: null, timeLimitMin: null }), config({ settings: {} }))
    expect(f.runSeconds).toBe(String(DEFAULT_RUN_SECONDS))
    expect(f.reflection).toBe(false)
    expect(f.published).toBe(true)
    expect(f.instructions).toBe('')
    expect(f.timeLimit).toBe('')
    expect(fromServer(row({ published: 'false' }), config()).published).toBe(false)
  })

  it('sends nothing for an unchanged form, even with seconds in the saved dates', () => {
    const loaded = fromServer(row({ unlockAt: '2026-11-20T16:00:42.123Z' }), config({ settings: {} }))
    expect(toUpdateBody({ ...loaded }, loaded)).toEqual({})
  })

  it('sends only what changed, with settings whole', () => {
    const loaded = fromServer(row(), config())
    const current = { ...loaded, title: 'Word counts, v2', reflection: false }
    expect(toUpdateBody(current, loaded)).toEqual({
      title: 'Word counts, v2',
      settings: { runSeconds: 5, reflection: false },
    })
    const cleared = { ...loaded, opensAt: '', timeLimit: '' }
    expect(toUpdateBody(cleared, loaded)).toEqual({ unlockAt: null, timeLimitMin: null })
  })

  it('treats a reordered starter as unchanged', () => {
    const loaded = fromServer(row(), config())
    const current = { ...loaded, files: [...loaded.files].reverse() }
    expect(toUpdateBody(current, loaded)).toEqual({})
  })

  it('never sends the locked fields once students have started', () => {
    const loaded = fromServer(row(), config())
    const current: FormState = {
      ...loaded,
      language: 'javascript',
      files: [{ id: 'n', path: 'main.js', content: 'x' }],
      entryId: 'n',
      timeLimit: '',
      title: 'New title',
      tests: [...loaded.tests, blankTest(3)],
    }
    const body = toUpdateBody(current, loaded, { locked: true })
    for (const k of LOCKED_KEYS) expect(body).not.toHaveProperty(k)
    expect(body.title).toBe('New title')
    expect(body.tests).toHaveLength(3)
    // Unlocked, the same edit sends them.
    const open = toUpdateBody(current, loaded)
    expect(open).toHaveProperty('language', 'javascript')
    expect(open).toHaveProperty('starter', { 'main.js': 'x' })
    expect(open).toHaveProperty('entry', 'main.js')
    expect(open).toHaveProperty('timeLimitMin', null)
  })

  it('puts locked fields back after a 409 and keeps the other edits', () => {
    const fresh = fromServer(row(), config())
    const current: FormState = { ...fresh, language: 'typescript', timeLimit: '5', title: 'Mine' }
    const restored = restoreLocked(current, fresh)
    expect(restored.language).toBe('python')
    expect(restored.timeLimit).toBe('45')
    expect(restored.title).toBe('Mine')
  })
})

describe('Tab in the starter editor', () => {
  const unit = '    '

  it('inserts an indent at the caret', () => {
    expect(indentEdit('ab', 1, 1, unit, false)).toEqual({ from: 1, to: 1, insert: unit, selStart: 5, selEnd: 5 })
  })

  it('replaces a selection inside one line', () => {
    expect(indentEdit('abcd', 1, 3, unit, false)).toEqual({ from: 1, to: 3, insert: unit, selStart: 5, selEnd: 5 })
  })

  it('indents every selected line', () => {
    const v = 'one\ntwo\nthree'
    const e = indentEdit(v, 1, 6, unit, false)!
    const out = v.slice(0, e.from) + e.insert + v.slice(e.to)
    expect(out).toBe('    one\n    two\nthree')
    expect(out.slice(e.selStart, e.selEnd)).toBe('ne\n    tw')
  })

  it('does not indent the line after a selection that ends at its start', () => {
    const v = 'one\ntwo\nthree'
    const e = indentEdit(v, 0, 8, unit, false)!
    expect(v.slice(0, e.from) + e.insert + v.slice(e.to)).toBe('    one\n    two\nthree')
  })

  it('outdents by up to one indent, and does nothing when there is none', () => {
    const v = '      six\n  two\nzero'
    const e = indentEdit(v, 0, v.length, unit, true)!
    expect(v.slice(0, e.from) + e.insert + v.slice(e.to)).toBe('  six\ntwo\nzero')
    expect(indentEdit('zero', 2, 2, unit, true)).toBeNull()
    const caret = indentEdit('    x', 5, 5, unit, true)!
    expect(caret).toMatchObject({ from: 0, to: 5, insert: 'x', selStart: 1, selEnd: 1 })
  })
})
