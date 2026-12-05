/**
 * Fixture attempts for the preview page and the tests, each built through
 * the real capture adapter (see simulate.ts):
 *   typed     a mostly typed Python solution with runs and a few completions
 *   pastes    a JavaScript attempt with several outside pastes and notes
 *   multi     several Python files over two days, runs with tests, time away
 *   unknown   edits with no captured cause, scripted input, a clock that jumps
 *   empty     just started
 *   long      several thousand events, for performance
 *   notes     notes the workspace wrote next to the student's own, including
 *             a student note in the workspace's words and one from before
 *             notes said who wrote them
 *   late      a timed attempt whose last events reached the server after
 *             the time limit and the close (written before, sent late)
 *   claims    a test run reporting more tests than students are shown, a
 *             test row named after no test, and runs whose output the
 *             server did not keep
 * plus a roster of every row kind, with names typed on the link (three
 * attempts share a name) and summaries live, behind or pending.
 */
import { WORKSPACE_FACTS, type CodeEvent } from '../../lib/code/protocol'
import { ShapeCounter, noteCheckCounts } from '../../lib/code/recordChecks'
import { boundTestClaims, summarize } from '../../lib/code/summary'
import { cleanRunUpload, runOutputOutline } from '../../lib/code/runUpload'
import type { AttemptRecord, CodeTest, RosterResponse, RosterRow } from '../types'
import { Sim } from './simulate'

const H = 3_600_000
const M = 60_000

/* ───────────────────────────── typed ───────────────────────────── */

const STATS_STARTER = {
  'main.py': `import sys


def read_numbers(lines):
    """Return the numbers in \`lines\`, skipping blank lines."""
    # TODO


def main():
    numbers = read_numbers(sys.stdin.read().splitlines())
    # TODO: print count, mean, min and max


if __name__ == "__main__":
    main()
`,
}

const STATS_TESTS: CodeTest[] = [
  { name: 'three numbers', stdin: '4\n8\n6\n', expected: 'count 3\nmean 6.00\nmin 4\nmax 8\n' },
  { name: 'blank lines', stdin: '1\n\n3\n', expected: 'count 2\nmean 2.00\nmin 1\nmax 3\n' },
  { name: 'negatives', stdin: '-2\n-7\n', expected: 'count 2\nmean -4.50\nmin -7\nmax -2\n', hidden: true },
  { name: 'empty input', stdin: '', expected: 'no numbers\n', hidden: true },
]

export function typedAttempt(viewer: 'instructor' | 'student' = 'instructor'): AttemptRecord {
  const s = new Sim(STATS_STARTER, { seed: 11, start: Date.UTC(2026, 10, 9, 15, 4, 0) })
  const f = 'main.py'
  s.wait(40_000)
  s.deleteText(f, '    # TODO\n')
  s.moveAfter(f, 'skipping blank lines."""\n')
  s.type(f, '    numbers = []\n    for line in lines:\n        line = line.strip()\n        if not line:\n            continue\n        ')
  s.complete(f, 'numbers.app', 'end')
  s.type(f, '(float(line))\n    return numbers\n')
  s.wait(25_000)
  s.deleteText(f, '    # TODO: print count, mean, min and max\n')
  s.moveAfter(f, 'splitlines())\n')
  s.type(f, '    print("count", len(numbers))\n    print("mean", sum(numbers) / len(numbers))\n')
  s.run(f, 'python', { stdin: '4\n8\n6', stdout: 'count 3\nmean 6.0\n' })
  s.wait(14_000)
  s.type(f, '    print("min", min(numbers))\n    print("max", max(numbers))\n')
  s.run(f, 'python', {
    stdin: '',
    error: { type: 'ZeroDivisionError', message: 'division by zero', line: 23, traceback: 'Traceback (most recent call last):\n  File "main.py", line 27, in <module>\n    main()\n  File "main.py", line 23, in main\n    print("mean", sum(numbers) / len(numbers))\nZeroDivisionError: division by zero' },
    stdout: 'count 0\n',
  })
  s.wait(48_000)
  s.moveAfter(f, 'splitlines())\n')
  s.type(f, '    if not numbers:\n        print("no numbers")\n        return\n')
  // A typo, noticed and fixed.
  s.deleteText(f, 'sum(numbers) / len(numbers))')
  s.type(f, 'f"{sum(numbers) / len(numbrs):.2f}")')
  s.run(f, 'python', { error: { type: 'NameError', message: "name 'numbrs' is not defined", line: 25 } })
  s.wait(9_000)
  s.deleteText(f, 'numbrs')
  s.moveAfter(f, 'sum(numbers) / len(')
  s.type(f, 'numbers')
  s.wait(5_000)
  s.deleteText(f, 'print("min", min(numbers))')
  s.moveAfter(f, '        return\n')
  s.moveTo(f, s.text(f).indexOf('    print("max"'))
  s.type(f, '    print("min", f"{min(numbers):g}")\n')
  s.deleteText(f, '\n    print("max", max(numbers))')
  s.moveAfter(f, 'print("min", f"{min(numbers):g}")\n')
  s.type(f, '    print("max", f"{max(numbers):g}")')
  s.run(f, 'python', {
    tests: [
      { name: 'three numbers', passed: true, stdin: '4\n8\n6\n', expected: 'count 3\nmean 6.00\nmin 4\nmax 8\n', actual: 'count 3\nmean 6.00\nmin 4\nmax 8\n' },
      { name: 'blank lines', passed: true },
    ],
  })
  s.wait(30_000)
  s.note(undefined, 'reflection', 'The empty input case crashed at first because I divided by the length before checking it.')
  return s.record({
    id: 'att-typed', title: 'Running statistics', studentName: 'Maya Okafor', language: 'python', entry: 'main.py',
    tests: STATS_TESTS, viewer, submitted: 'student',
    reflection: 'I wrote read_numbers first and tested with the sample input. Formatting the mean took two tries.',
    instructions: 'Read numbers from standard input, one per line, and print their count, mean, minimum and maximum.',
  })
}

/* ───────────────────────────── notes ───────────────────────────── */

const FROM_INSTRUCTIONS = WORKSPACE_FACTS.instructions.text

export function notesAttempt(viewer: 'instructor' | 'student' = 'instructor'): AttemptRecord {
  const s = new Sim({ 'main.py': 'def area(w, h):\n    pass\n\n\nprint(area(3, 4))\n' }, { seed: 7, start: Date.UTC(2026, 10, 12, 16, 0, 0), keyMs: 160 })
  const f = 'main.py'
  s.wait(30_000)
  s.moveToEnd(f)
  // Copied from the instructions: the workspace says so itself.
  const fromInstructions = s.pasteExternal(f, '# Return the area of a w by h rectangle.\n')
  s.workspaceNote(fromInstructions, 'instructions')
  s.wait(20_000)
  // The student typed the workspace's words into a note of their own.
  const typedLikeWorkspace = s.pasteExternal(f, 'def perimeter(w, h):\n    return 2 * (w + h)\n')
  s.note(typedLikeWorkspace, 'other', FROM_INSTRUCTIONS)
  s.wait(20_000)
  // Recorded before notes said who wrote them.
  const legacy = s.pasteExternal(f, 'print(perimeter(3, 4))\n')
  s.note(legacy, 'other', WORKSPACE_FACTS['in-output'].text, true)
  s.wait(20_000)
  // Both: the workspace noted it, and the student added a note later.
  const both = s.pasteExternal(f, '# Area and perimeter of rectangles.\n')
  s.workspaceNote(both, 'instructions')
  s.note(both, 'course-material', 'The header comment from the week 1 handout.')
  s.wait(15_000)
  s.moveAfter(f, 'def area(w, h):\n')
  s.deleteText(f, '    pass')
  s.type(f, '    return w * h')
  s.run(f, 'python', { stdout: '12\n14\n' })
  return s.record({
    id: 'att-notes', title: 'Rectangles', studentName: 'Lena Fischer', language: 'python', entry: 'main.py',
    tests: [
      { name: 'sample', stdin: '', expected: '12\n14\n' },
      { name: 'square', stdin: '', expected: '12\n14\n', hidden: true },
    ],
    viewer, submitted: 'student', reflection: null,
    instructions: 'Return the area of a w by h rectangle.',
  })
}

/* ───────────────────────────── pastes ───────────────────────────── */

const CSV_STARTER = {
  'main.js': `const lines = require('fs').readFileSync(0, 'utf8').split('\\n')

// Each line is: name,score1,score2,...
// Print each student's name and average, highest average first.
`,
}

const PARSE_FROM_DOCS = `function splitCsvLine(line) {
  const out = []
  let field = ''
  let quoted = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') { field += '"'; i++ }
      else quoted = !quoted
    } else if (ch === ',' && !quoted) {
      out.push(field)
      field = ''
    } else {
      field += ch
    }
  }
  out.push(field)
  return out
}
`

const AI_BLOCK = `function averages(rows) {
  return rows
    .map(([name, ...scores]) => {
      const nums = scores.map(Number).filter((n) => !Number.isNaN(n))
      const avg = nums.reduce((a, b) => a + b, 0) / nums.length
      return { name: name.trim(), avg }
    })
    .filter((r) => Number.isFinite(r.avg))
    .sort((a, b) => b.avg - a.avg || a.name.localeCompare(b.name))
}
`

export function pastesAttempt(viewer: 'instructor' | 'student' = 'instructor'): AttemptRecord {
  const s = new Sim(CSV_STARTER, { seed: 23, start: Date.UTC(2026, 10, 10, 19, 12, 0), keyMs: 150 })
  const f = 'main.js'
  s.wait(70_000)
  s.moveToEnd(f)
  s.type(f, '\n')
  const docs = s.pasteExternal(f, PARSE_FROM_DOCS)
  s.note(docs, 'documentation', 'Adapted from the MDN page on parsing CSV; I added the doubled-quote case myself.')
  s.wait(40_000)
  s.type(f, '\nconst rows = lines.filter((l) => l.trim()).map(splitCsvLine)\n')
  s.run(f, 'javascript', { stdin: 'Ana,90,80\nBo,70,75', stdout: '' })
  s.away(4 * M + 20_000)
  s.type(f, '\n')
  const ai = s.pasteExternal(f, AI_BLOCK)
  s.wait(25_000)
  s.note(ai, 'ai-tool', 'Asked an AI tool how to sort by average and then by name. I rewrote the map step afterwards to skip blank scores.')
  s.wait(30_000)
  // Rewrites part of the pasted block by hand.
  s.deleteText(f, '      const nums = scores.map(Number).filter((n) => !Number.isNaN(n))\n')
  s.moveAfter(f, '.map(([name, ...scores]) => {\n')
  s.type(f, '      const nums = []\n      for (const sc of scores) {\n        if (sc.trim() === "") continue\n        nums.push(Number(sc))\n      }\n')
  s.moveToEnd(f)
  s.type(f, '\nfor (const r of averages(rows)) {\n  console.log(`${r.name} ${r.avg.toFixed(1)}`)\n}\n')
  s.run(f, 'javascript', { stdin: 'Ana,90,80\nBo,70,75\n"Lee, Jo",88,', stdout: 'Ana 85.0\nLee, Jo 88.0\nBo 72.5\n' })
  // A short paste with no note, and one where the student chose not to say.
  s.moveAfter(f, "const lines = require('fs').readFileSync(0, 'utf8').split('\\n')")
  s.backspace(f, 5)
  const regex = s.pasteExternal(f, "/\\r?\\n/)")
  s.wait(8_000)
  s.moveToEnd(f)
  s.type(f, '\n')
  const helper = s.pasteExternal(f, `function round1(n) {\n  return Math.round(n * 10) / 10\n}\n`)
  s.note(helper, 'skipped')
  s.note(regex, 'own-earlier', 'Line splitting from my lab 3 solution.')
  // Copies its own loop into a second place (inside the workspace).
  const loopAt = s.text(f).indexOf('for (const r of averages(rows)) {')
  s.moveToEnd(f)
  s.type(f, '\n')
  s.copyPaste(f, loopAt, loopAt + 'for (const r of averages(rows)) {'.length, f)
  s.backspace(f, 'for (const r of averages(rows)) {'.length)
  s.run(f, 'javascript', {
    tests: [
      { name: 'sample', passed: true },
      { name: 'quoted names', passed: true },
    ],
  })
  return s.record({
    id: 'att-pastes', title: 'Grade averages from CSV', studentName: 'Daniel Reyes', language: 'javascript', entry: 'main.js',
    tests: [
      { name: 'sample', stdin: 'Ana,90,80\nBo,70,75\n', expected: 'Ana 85.0\nBo 72.5\n' },
      { name: 'quoted names', stdin: '"Lee, Jo",88,92\n', expected: 'Lee, Jo 90.0\n' },
      { name: 'blank scores', stdin: 'Ana,90,\n', expected: 'Ana 90.0\n', hidden: true },
    ],
    viewer, submitted: 'student',
    reflection: 'The quoted-name case was the hard part. I used MDN for the parser and an AI tool for the sort.',
  })
}

/* ───────────────────────────── multi ───────────────────────────── */

const INV_STARTER = {
  'main.py': `from inventory import Inventory


def main():
    inv = Inventory()
    for line in open("orders.txt"):
        pass  # TODO: apply each order


if __name__ == "__main__":
    main()
`,
  'inventory.py': `class Inventory:
    def __init__(self):
        self.items = {}

    # TODO: add, remove, report
`,
  'orders.txt': `add apples 10
add pears 4
remove apples 3
add plums 7
remove pears 4
`,
}

export function multiAttempt(viewer: 'instructor' | 'student' = 'instructor'): AttemptRecord {
  const s = new Sim(INV_STARTER, { seed: 37, start: Date.UTC(2026, 10, 11, 16, 30, 0) })
  const inv = 'inventory.py'
  const main = 'main.py'
  s.focusFile(inv)
  s.wait(90_000)
  s.deleteText(inv, '    # TODO: add, remove, report\n')
  s.moveToEnd(inv)
  s.type(inv, '    def add(self, name, qty):\n        self.items[name] = self.items.get(name, 0) + qty\n\n')
  s.type(inv, '    def remove(self, name, qty):\n        have = self.items.get(name, 0)\n        if qty > have:\n            raise ValueError(f"only {have} {name} left")\n        self.items[name] = have - qty\n')
  s.focusFile(main)
  s.deleteText(main, '        pass  # TODO: apply each order\n')
  s.moveAfter(main, 'for line in open("orders.txt"):\n')
  s.type(main, '        op, name, qty = line.split()\n        if op == "add":\n            inv.add(name, int(qty))\n        else:\n            inv.remove(name, qty)\n')
  s.run(main, 'python', { error: { type: 'TypeError', message: "'>' not supported between instances of 'str' and 'int'", line: 9, file: 'inventory.py' } })
  s.wait(20_000)
  s.deleteText(main, 'inv.remove(name, qty)')
  s.type(main, 'inv.remove(name, int(qty))')
  s.run(main, 'python', { stdout: '' })
  s.away(11 * M, true)
  // A new file for the report, written partly with completions.
  s.newFile('report.py')
  s.focusFile('report.py')
  s.type('report.py', 'def format_report(items):\n    lines = []\n    for name in sorted(items):\n        ')
  s.complete('report.py', 'lines.app', 'end')
  s.type('report.py', '(f"{name}: {items[name]}")\n    return "\\n".join(lines)\n')
  s.focusFile(main)
  s.moveAfter(main, 'from inventory import Inventory\n')
  s.type(main, 'from report import format_report\n')
  s.moveAfter(main, 'inv.remove(name, int(qty))\n')
  s.type(main, '    print(format_report(inv.items))\n')
  s.run(main, 'python', { stdout: 'apples: 7\nplums: 7\npears: 0\n', tests: [
    { name: 'sample orders', passed: false, expected: 'apples: 7\nplums: 7\n', actual: 'apples: 7\npears: 0\nplums: 7\n' },
  ] })
  // End of the first sitting. Back the next day.
  s.wait(19 * H + 12 * M)
  s.focusFile('report.py')
  s.moveAfter('report.py', 'for name in sorted(items):\n')
  s.type('report.py', '        if items[name] == 0:\n            continue\n')
  s.format('report.py', '    return "\\n".join(lines)\n', '    return "\\n".join(lines) + "\\n"\n')
  s.run(main, 'python', { tests: [
    { name: 'sample orders', passed: true },
  ] })
  s.wait(5 * M + 30_000)
  s.focusFile(main)
  s.moveAfter(main, '        op, name, qty = line.split()\n')
  s.type(main, '        try:\n    ')
  // Undo of a mistaken deletion.
  const at = s.text(main).indexOf('            inv.remove(name, int(qty))')
  s.deleteRange(main, at, at + '            inv.remove(name, int(qty))'.length)
  s.undoInsert(main, at, '            inv.remove(name, int(qty))')
  s.wait(70_000)
  s.deleteText(main, '        try:\n    ')
  s.moveAfter(main, '            inv.remove(name, int(qty))')
  s.type(main, ' if int(qty) <= inv.items.get(name, 0) else print(f"cannot remove {qty} {name}")')
  s.run(main, 'python', { tests: [
    { name: 'sample orders', passed: true },
  ] })
  s.rename('report.py', 'reporting.py')
  s.focusFile(main)
  s.deleteText(main, 'from report import')
  s.moveAfter(main, 'from inventory import Inventory\n')
  s.type(main, 'from reporting import')
  s.run(main, 'python', { tests: [
    { name: 'sample orders', passed: true },
  ] })
  s.note(undefined, 'reflection', 'I kept remove() strict and check the quantity in main instead.')
  return s.record({
    id: 'att-multi', title: 'Inventory orders', studentName: 'Priya Natarajan', language: 'python', entry: 'main.py',
    tests: [
      { name: 'sample orders', stdin: '', expected: 'apples: 7\nplums: 7\n' },
      { name: 'remove too many', stdin: '', expected: 'cannot remove 5 pears\n', hidden: true },
    ],
    viewer, submitted: 'student',
    reflection: 'Splitting the report into its own file made main easier to read. The hidden test about removing too many took me a while.',
  })
}

/* ───────────────────────────── unknown ───────────────────────────── */

export function unknownAttempt(viewer: 'instructor' | 'student' = 'instructor'): AttemptRecord {
  const s = new Sim(STATS_STARTER, { seed: 51, start: Date.UTC(2026, 10, 12, 10, 0, 0) })
  const f = 'main.py'
  s.wait(30_000)
  s.deleteText(f, '    # TODO\n')
  s.moveAfter(f, 'skipping blank lines."""\n')
  s.type(f, '    return [float(x) for x in lines if x.strip()]\n')
  s.untrustedDom('keydown')
  s.wait(800)
  s.untrustedDom('input')
  s.moveAfter(f, 'splitlines())\n')
  s.untrustedTyping(f, '    print("count", len(numbers))\n')
  s.degraded('edit source metadata unavailable after a workbench reload')
  s.scriptedPaste(f, '    print("mean", sum(numbers) / len(numbers))\n')
  s.wait(4 * M)
  // The student's computer clock is set back by about an hour mid-attempt.
  s.shiftClock(-62 * M)
  s.offline(s.t + 9 * M)
  const replaced = s.text(f).replace('# TODO: print count, mean, min and max', '# prints count, mean, min and max')
  s.replaceDocument(f, replaced)
  s.wait(6 * M)
  s.type(f, '\n# done\n')
  s.run(f, 'python', { stdout: 'count 3\nmean 6.0\n' })
  return s.record({
    id: 'att-unknown', title: 'Running statistics', studentName: 'Tomás Lindqvist', language: 'python', entry: 'main.py',
    tests: STATS_TESTS, viewer, submitted: null,
  })
}

/* ───────────────────────────── empty ───────────────────────────── */

export function emptyAttempt(viewer: 'instructor' | 'student' = 'instructor'): AttemptRecord {
  const s = new Sim(STATS_STARTER, { seed: 61, start: Date.UTC(2026, 10, 13, 9, 15, 0) })
  s.wait(20_000)
  s.moveAfter('main.py', 'import sys\n')
  s.type('main.py', '# ')
  return s.record({
    id: 'att-empty', title: 'Running statistics', studentName: 'Sam Whitfield', language: 'python', entry: 'main.py',
    tests: STATS_TESTS, viewer, submitted: null, deadlineMin: 90,
  })
}

/* ───────────────────────────── late ───────────────────────────── */

/** Timed, 30 minutes: the connection drops near the end, and what was written
 *  before the limit reaches the server after it, and after the close. */
export function lateAttempt(viewer: 'instructor' | 'student' = 'instructor'): AttemptRecord {
  const start = Date.UTC(2026, 10, 13, 15, 0, 0)
  const s = new Sim(STATS_STARTER, { seed: 83, start })
  const f = 'main.py'
  s.wait(40_000)
  s.deleteText(f, '    # TODO\n')
  s.moveAfter(f, 'skipping blank lines."""\n')
  s.type(f, '    return [float(x) for x in lines if x.strip()]\n')
  s.run(f, 'python', { stdout: '' })
  s.wait(20 * M)
  // The laptop loses its connection at about 26 minutes; it is back at 34.
  s.offline(start + 34 * M)
  s.wait(5 * M)
  s.deleteText(f, '    # TODO: print count, mean, min and max\n')
  s.moveAfter(f, 'splitlines())\n')
  s.type(f, '    print("count", len(numbers))\n')
  return s.record({
    id: 'att-late', title: 'Running statistics', studentName: 'Ana Costa', language: 'python', entry: 'main.py',
    tests: STATS_TESTS, viewer, submitted: 'auto', deadlineMin: 30, lockAt: start + 32 * M,
    // The server's sweep sealed it a quarter of an hour after the limits.
    sealedAt: start + 48 * M,
    // The lab computer this was done on was used by another student first.
    sameBrowser: [{ attemptId: 'att-claims', name: 'Ravi Menon', startedAt: new Date(start - 50 * M).toISOString() }],
  })
}

/** Untimed, sealed by the server when the assignment closed: the student had stopped
 *  without pressing Submit. Its last events were typed up to the close and reached the
 *  server within a second or two of it. */
export function closeSealedAttempt(viewer: 'instructor' | 'student' = 'instructor'): AttemptRecord {
  const start = Date.UTC(2026, 10, 13, 22, 0, 0)
  const s = new Sim(STATS_STARTER, { seed: 85, start })
  const f = 'main.py'
  s.wait(30_000)
  s.deleteText(f, '    # TODO\n')
  s.moveAfter(f, 'skipping blank lines."""\n')
  s.type(f, '    return [float(x) for x in lines if x.strip()]\n')
  // The close comes while the last line is typed: its last keys reach the server just after.
  const closeAt = s.t - 300
  return s.record({
    id: 'att-close', title: 'Running statistics', studentName: 'Tomás Rivera', language: 'python', entry: 'main.py',
    tests: STATS_TESTS, viewer, submitted: 'auto', lockAt: closeAt, sealedAt: closeAt + 17 * M,
  })
}

/* ───────────────────────────── claims ───────────────────────────── */

/** Test counts no run of this assignment's tests could give, and output the server did not keep. */
export function claimsAttempt(viewer: 'instructor' | 'student' = 'instructor'): AttemptRecord {
  const s = new Sim(STATS_STARTER, { seed: 91, start: Date.UTC(2026, 10, 13, 18, 0, 0) })
  const f = 'main.py'
  s.wait(30_000)
  s.deleteText(f, '    # TODO\n')
  s.moveAfter(f, 'skipping blank lines."""\n')
  s.type(f, '    return [float(x) for x in lines if x.strip()]\n')
  s.run(f, 'python', { tests: [{ name: 'three numbers', passed: false, expected: 'count 3\n', actual: '' }, { name: 'blank lines', passed: false }] })
  s.wait(60_000)
  s.run(f, 'python', { stdout: 'count 3\n' })
  s.run(f, 'python', { stdout: 'count 3\nmean 6.0\n' })
  // A browser that reports twelve tests where the assignment shows students two.
  s.run(f, 'python', { tests: Array.from({ length: 12 }, (_, k) => ({ name: k < 2 ? STATS_TESTS[k].name : `extra case ${k - 1}`, passed: true })) })
  const rec = s.record({
    id: 'att-claims', title: 'Running statistics', studentName: 'Ravi Menon', language: 'python', entry: 'main.py',
    tests: STATS_TESTS, viewer, submitted: 'student',
  })
  // The attempt reached its output budget: the server kept only how these runs ended.
  const notKept = new Set(rec.runs.slice(1, 3).map((r) => r.runId))
  return { ...rec, runs: rec.runs.map((r) => (notKept.has(r.runId) ? { ...r, output: runOutputOutline(cleanRunUpload(r.output)) } : r)) }
}

/* ───────────────────────────── stopped tests ───────────────────────────── */

/** Test runs that ended before every test ran: one stopped by the student
 *  after the first test passed, one recorded before runs said how many tests
 *  they set out to run (stopped, so not known to be complete), and a full run. */
export function stoppedTestsAttempt(viewer: 'instructor' | 'student' = 'instructor'): AttemptRecord {
  const s = new Sim(STATS_STARTER, { seed: 97, start: Date.UTC(2026, 10, 13, 20, 0, 0) })
  const f = 'main.py'
  const shown = STATS_TESTS.filter((t) => !t.hidden)
  s.wait(30_000)
  s.deleteText(f, '    # TODO\n')
  s.moveAfter(f, 'skipping blank lines."""\n')
  s.type(f, '    return [float(x) for x in lines if x.strip()]\n')
  s.run(f, 'python', { tests: shown.map((t) => ({ name: t.name, passed: true })) })
  // Recorded before run.end carried a total: stopped, one test counted.
  s.run(f, 'python', { status: 'stopped', total: null, tests: [{ name: shown[0].name, passed: true }, { name: shown[1].name, passed: null, note: 'Not run: the test run was stopped.' }] })
  s.wait(40_000)
  s.run(f, 'python', { status: 'stopped', tests: [{ name: shown[0].name, passed: true }, { name: shown[1].name, passed: null, note: 'Not run: the test run was stopped.' }], total: shown.length })
  return s.record({
    id: 'att-stopped', title: 'Running statistics', studentName: 'Noor Haddad', language: 'python', entry: 'main.py',
    tests: STATS_TESTS, viewer, submitted: null,
  })
}

/* ───────────────────────────── program wrote files ───────────────────────────── */

const DEDUPE = 'def dedupe(xs):\n    seen = set()\n    return [x for x in xs if not (x in seen or seen.add(x))]\n'

/** A program that writes what it reads to a file. Run once with code pasted into its input
 *  (recorded as that paste, moved by the program); once with encoded text pasted into its
 *  input that the program decodes before writing (the record cannot match the two: the text
 *  is the program's writing, and the paste into the input is listed with the run); and once
 *  writing its own output. */
export function programWritesAttempt(viewer: 'instructor' | 'student' = 'instructor'): AttemptRecord {
  const s = new Sim({ 'main.py': '' }, { seed: 61, start: Date.UTC(2026, 10, 14, 16, 0, 0) })
  const f = 'main.py'
  s.wait(20_000)
  s.type(f, 'import sys\nopen("helper.py", "w").write(sys.stdin.read())\n')
  s.programRun(f, 'python', { input: { text: DEDUPE.replace(/\n/g, '\r') }, writes: [{ path: 'helper.py', text: DEDUPE, cause: { kind: 'paste.external', detail: 'program input' } }] })
  s.wait(50_000)
  s.type(f, 'import base64\n')
  const unique = DEDUPE.replace('dedupe', 'unique')
  s.programRun(f, 'python', { input: { text: `${btoa(unique)}\r` }, writes: [{ path: 'decoded.py', text: unique }] })
  s.wait(30_000)
  s.programRun(f, 'python', { writes: [{ path: 'counts.txt', text: 'apples 3\npears 5\nplums 12\n' }] })
  return s.record({
    id: 'att-program', title: 'Running statistics', studentName: 'Leo Brandt', language: 'python', entry: 'main.py',
    tests: STATS_TESTS, viewer, submitted: null,
  })
}

/* ───────────────────────────── server checks ───────────────────────────── */

/** What the server checks about a record itself: the workspace notes (one that
 *  does not hold, one it cannot check), an edit of a shape the workspace never records under its
 *  label (a whole line as one key press), a paste from outside whose text no edit carries, and
 *  events refused after the attempt was sealed. Built on the workspace-notes attempt. */
export function checksAttempt(viewer: 'instructor' | 'student' = 'instructor'): AttemptRecord {
  const rec = notesAttempt(viewer)
  const last = rec.events[rec.events.length - 1]
  const file = 'main.py'
  const text = rec.files[file]
  const line = 'print("the whole line at once")\n'
  const extra: CodeEvent[] = [
    { type: 'paste', seq: last.seq + 1, ts: last.ts + 4_000, file, pasteId: 'pv-lost-1', origin: 'external', chars: 120 },
    { type: 'edit', seq: last.seq + 2, ts: last.ts + 9_000, file, changes: [{ o: text.length, r: '', t: line }], cause: { kind: 'type' } },
  ]
  const events = [...rec.events, ...extra]
  const files = { ...rec.files, [file]: text + line }
  const shapes = new ShapeCounter()
  for (const e of events) shapes.add(e)
  const notes = events.filter((e) => e.type === 'note' && e.by === 'workspace')
  const workspaceNoteChecks = notes.map((n, k) => ({ seq: n.seq, ref: (n as { ref?: number }).ref ?? 0, fact: (n as { fact?: 'instructions' }).fact ?? 'instructions', held: k === 0 ? false : null }))
  const sealed = rec.submission ? new Date(rec.submission.createdAt).getTime() : last.ts
  return {
    ...rec,
    attempt: { ...rec.attempt, id: 'att-checks', lastSeq: events.length },
    studentName: 'Wen Zhao',
    events,
    receivedAt: [...rec.receivedAt, ...extra.map((e) => e.ts + 600)],
    files,
    submission: rec.submission && { ...rec.submission, files, createdAt: new Date(Math.max(sealed, last.ts + 12_000)).toISOString() },
    shapes: shapes.result(),
    workspaceNoteChecks,
    refused: { events: 3, firstSeq: events.length + 1, firstAt: new Date(last.ts + 30 * 60_000).toISOString(), lastAt: new Date(last.ts + 31 * 60_000).toISOString(), reportedBy: 'student-browser' },
  }
}

/* ───────────────────────────── long ───────────────────────────── */

const NAMES = ['parse_line', 'clean_token', 'merge_counts', 'top_words', 'load_stopwords', 'normalise', 'bucket_sizes', 'render_table', 'split_sentences', 'score_line']

function bodyFor(name: string, k: number): string {
  return `def ${name}_${k}(items, limit=${k % 7 + 3}):
    """Step ${k}: ${name.replace('_', ' ')} for the word counter."""
    result = []
    for i, item in enumerate(items):
        if i >= limit:
            break
        value = str(item).strip().lower()
        if value and not value.startswith("#"):
            result.append((value, len(value) * ${k % 5 + 1}))
    return sorted(result, key=lambda pair: (-pair[1], pair[0]))


`
}

/** Several thousand events: a long file typed function by function, with
 *  pastes, deletions, undo and runs along the way. `functions` = 18 gives
 *  about 4,900 events, 40 about 11,000, 80 about 22,000. */
export function longAttempt(functions = 18, viewer: 'instructor' | 'student' = 'instructor'): AttemptRecord {
  const s = new Sim({ 'words.py': '"""Word counter."""\n\n\n' }, { seed: 71, start: Date.UTC(2026, 10, 14, 13, 0, 0), keyMs: 120 })
  const f = 'words.py'
  for (let k = 0; k < functions; k++) {
    const name = NAMES[k % NAMES.length]
    s.moveToEnd(f)
    if (k % 6 === 5) {
      const seq = s.pasteExternal(f, bodyFor(name, k))
      if (k % 12 === 5) s.note(seq, 'course-material', `Function ${k} is from the week ${k % 9 + 1} lecture notes.`)
    } else {
      s.type(f, bodyFor(name, k))
    }
    if (k % 4 === 2) {
      const doomed = `        if i >= limit:\n            break\n`
      const at = s.text(f).lastIndexOf(doomed)
      s.deleteRange(f, at, at + doomed.length)
      if (k % 8 === 2) s.undoInsert(f, at, doomed)
    }
    if (k % 3 === 1) {
      s.run(f, 'python', k % 2 ? { error: { type: 'IndentationError', message: 'unexpected indent', line: 10 + k * 12 } } : { stdout: `${k * 3} words\n` })
    }
    if (k % 7 === 6) s.away(3 * M + k * 1000)
    if (k === Math.floor(functions / 2)) s.wait(2 * H)
    else s.wait(20_000 + (k % 5) * 30_000)
  }
  s.run(f, 'python', { tests: [{ name: 'counts', passed: true }, { name: 'stopwords', passed: false, expected: '', actual: 'the 1\na 1\n' }] })
  return s.record({
    id: 'att-long', title: 'Word counter', studentName: 'Jordan Ellis', language: 'python', entry: 'words.py',
    viewer, submitted: 'auto',
    tests: [{ name: 'counts', stdin: 'a b a', expected: 'a 2\nb 1\n' }, { name: 'stopwords', stdin: 'the a', expected: '' }, { name: 'ties', stdin: 'b a', expected: 'a 1\nb 1\n', hidden: true }],
  })
}

/* ───────────────────────────── roster ───────────────────────────── */

const ROSTER_NAMES = [
  'Aaliyah Brooks', 'Ben Carter', 'Chen Wei', 'Diego Morales', 'Elena Petrova', 'Fatima Al-Sayed', 'Grace Kim', 'Hiro Tanaka',
  'Isabel Duarte', 'Jamal Wright', 'Kavya Iyer', 'Liam O’Connor', 'Mei Lin', 'Noah Fischer', 'Olivia Mensah', 'Pedro Alves',
  'Quinn Harper', 'Rosa Jiménez', 'Sofia Rossi', 'Theo Nguyen', 'Uma Patel', 'Victor Hugo Silva', 'Wen Zhao', 'Yusuf Demir',
]

/** A short attempt with a random mix of typing, completions and pastes. */
function smallAttempt(i: number, live: Live = 'current'): { row: RosterRow } {
  const s = new Sim(STATS_STARTER, { seed: 100 + i, start: Date.UTC(2026, 10, 9, 13, 0, 0) + i * 37 * M, keyMs: 140 + (i % 5) * 30 })
  const f = 'main.py'
  const r = s.random
  s.wait(20_000 + r() * 60_000)
  s.deleteText(f, '    # TODO\n')
  s.moveAfter(f, 'skipping blank lines."""\n')
  const body = '    return [float(x) for x in lines if x.strip()]\n'
  if (r() < 0.3) {
    const seq = s.pasteExternal(f, body)
    if (r() < 0.6) s.note(seq, r() < 0.5 ? 'documentation' : 'own-earlier', 'List comprehension from the Python tutorial.')
  } else s.type(f, body)
  s.deleteText(f, '    # TODO: print count, mean, min and max\n')
  s.moveAfter(f, 'splitlines())\n')
  const out = '    if not numbers:\n        print("no numbers")\n        return\n    print("count", len(numbers))\n    print("mean", f"{sum(numbers) / len(numbers):.2f}")\n'
  if (r() < 0.2) s.pasteExternal(f, out)
  else s.type(f, out)
  if (r() < 0.25) s.away((2 + r() * 20) * M, r() < 0.5)
  const runs = Math.floor(r() * 5)
  for (let k = 0; k < runs; k++) s.run(f, 'python', r() < 0.35 ? { error: { type: 'SyntaxError', message: 'invalid syntax', line: 20 } } : { stdout: 'count 3\n' })
  if (r() < 0.15) s.untrustedTyping(f, '# ok\n')
  const passed = Math.floor(r() * 3)
  s.run(f, 'python', { tests: STATS_TESTS.filter((t) => !t.hidden).map((t, k) => ({ name: t.name, passed: k < passed })) })
  const inProgress = live !== 'current' || i % 9 === 4
  const rec = s.record({ id: `att-r${i}`, title: 'Running statistics', studentName: ROSTER_NAMES[i % ROSTER_NAMES.length], language: 'python', entry: 'main.py', tests: STATS_TESTS, submitted: inProgress ? null : i % 11 === 7 ? 'auto' : 'student' })
  return { row: rowOf(rec, live) }
}

/** How current an in-progress row's live summary is: up to date, behind
 *  (covers the first part of the events), or not worked out yet. */
type Live = 'current' | 'behind' | 'pending'

/** The roster row the server would give for `rec`: the summary bounded as
 *  the server bounds it (boundTestClaims, late arrivals), and live for an
 *  attempt in progress. */
export function rowOf(rec: AttemptRecord, live: Live = 'current'): RosterRow {
  const sealed = !!rec.submission
  const visible = rec.config.tests.filter((t) => !t.hidden).length
  const covered = live === 'behind' && !sealed ? rec.events.slice(0, Math.floor(rec.events.length * 0.7)) : rec.events
  const late = rec.late && (rec.late.afterDeadline || rec.late.afterClose) ? { late: rec.late } : {}
  const summary = rec.events.length && (sealed || live !== 'pending') ? { ...boundTestClaims(summarize(rec.starter, covered), visible), ...late,
    // What the limits were when the summary was made: at the seal for a sealed attempt.
    ...(sealed && rec.workspaceNoteChecks ? { workspaceNotes: noteCheckCounts(rec.workspaceNoteChecks) } : {}),
    basis: { asOf: sealed ? 'seal' as const : 'now' as const, at: sealed ? rec.attempt.submittedAt! : rec.attempt.lastSeenAt, lockAt: rec.assignment.lockAt, deadlineAt: rec.attempt.deadlineAt, visibleTests: visible } } : null
  const seen = new Date(rec.attempt.lastSeenAt).getTime()
  return {
    id: rec.attempt.id,
    userId: `u-${rec.attempt.id}`,
    studentName: rec.studentName,
    nameTyped: rec.nameTyped ?? true,
    sameNameAttempts: 1,
    ...(rec.sameBrowser ? { sameBrowser: rec.sameBrowser } : {}),
    refused: rec.refused ?? null,
    startedAt: rec.attempt.startedAt,
    lastSeenAt: rec.attempt.lastSeenAt,
    submittedAt: rec.attempt.submittedAt,
    deadlineAt: rec.attempt.deadlineAt,
    events: rec.events.length,
    autoSubmitted: sealed ? rec.submission!.autoSubmitted : null,
    summary,
    ...(sealed || !rec.events.length
      ? {}
      : {
          summaryAsOfSeq: summary ? covered.length : 0,
          summaryComputedAt: summary ? new Date(seen - (live === 'behind' ? 4 * M : 0)).toISOString() : null,
          summaryPending: live !== 'current',
        }),
  }
}

export function rosterFixture(extra: AttemptRecord[] = []): RosterResponse {
  const rows = [...extra.map((r) => rowOf(r)), ...Array.from({ length: 30 - extra.length }, (_, i) => smallAttempt(i).row)]
  // The same typed name twice more: a second browser, and "Not me" on a shared
  // computer. Nothing says whether it is one person or several.
  const again = (i: number, id: string, live: Live, laterMin: number): RosterRow => {
    const r = smallAttempt(i, live).row
    const start = new Date(r.startedAt).getTime() + laterMin * M
    const shift = (iso: string) => new Date(new Date(iso).getTime() + laterMin * M).toISOString()
    return {
      ...r, id, userId: `u-${id}`, studentName: 'Mei Lin', startedAt: new Date(start).toISOString(), lastSeenAt: shift(r.lastSeenAt),
      ...(r.summaryComputedAt ? { summaryComputedAt: shift(r.summaryComputedAt) } : {}),
    }
  }
  rows.push(again(3, 'att-mei-2', 'behind', 50), again(13, 'att-mei-3', 'pending', 95))
  // An LMS launch: the name is the account's own, not typed on the link.
  for (const r of rows) if (r.id === 'att-multi') r.nameTyped = false
  // Two students on one lab computer: each row names the other.
  const late = rows.find((r) => r.id === 'att-late')
  const claims = rows.find((r) => r.id === 'att-claims')
  if (late && claims) claims.sameBrowser = [{ attemptId: late.id, name: late.studentName, startedAt: late.startedAt }]
  const key = (n: string) => n.trim().toLowerCase()
  for (const r of rows) r.sameNameAttempts = rows.filter((x) => key(x.studentName) === key(r.studentName)).length
  rows.sort((a, b) => a.studentName.localeCompare(b.studentName))
  return {
    assignment: {
      id: 'a-preview', title: 'Running statistics', instructions: null, published: 'true', unlockAt: null,
      lockAt: new Date(Date.UTC(2026, 10, 16, 6, 59)).toISOString(), timeLimitMin: null, entryToken: 'k3Jx9QpL2', mode: 'code',
    },
    config: { language: 'python', entry: 'main.py' },
    attempts: rows,
  }
}
