/**
 * Wording and numbers on the coding pages, as the final walkthrough found
 * them: one line number for a paste, one count of its characters, "1 minute",
 * a link that leads nowhere, "Nothing was deleted." said once; and the
 * setup review's findings about the workspace page (one runner probe, no
 * stand-alone workbench in production).
 */
import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { buildIndex } from '../src/code/attemptIndex'
import { whereWords } from '../src/code/ui/Insertions'
import { failed } from '../src/code/ui/DataControls'
import { minutes } from '../src/pages/CodeEntry'
import { nonSpaceChars, type CodeEvent } from '../src/lib/code/protocol'
import { nonSpace } from '../src/code/attemptIndex'

const read = (f: string) => readFileSync(f, 'utf8')

describe('a paste has one line number', () => {
  const starter = { 'main.py': 'a = 1\nb = 2\nc = 3\nd = 4\n\n' }
  const PASTED = '# from the docs'
  const offset = starter['main.py'].length - 1 // the empty line 5
  const paste: CodeEvent[] = [
    { seq: 1, ts: 1, type: 'paste', file: 'main.py', pasteId: 'p1', origin: 'external', chars: PASTED.length },
    { seq: 2, ts: 2, type: 'edit', file: 'main.py', pasteId: 'p1', changes: [{ o: offset, r: '', t: PASTED }], cause: { kind: 'paste.external' } },
  ]

  it('where it went in, when it is still there', () => {
    const ins = buildIndex(starter, paste).insertions.find((i) => i.kind === 'paste.external')!
    expect(ins.line).toBe(5)
    expect(whereWords(ins)).toBe('line 5')
  })

  it('where it is now, with where it went in, once a line above it moved it (the code beside the list shows line 6)', () => {
    // A line typed at the top afterwards.
    const later: CodeEvent[] = [...paste, { seq: 3, ts: 3, type: 'edit', file: 'main.py', changes: [{ o: 0, r: '', t: 'x = 0\n' }], cause: { kind: 'type' } }]
    const index = buildIndex(starter, later)
    const ins = index.insertions.find((i) => i.kind === 'paste.external')!
    expect(ins.line).toBe(5)
    expect(ins.whereNow).toEqual([{ file: 'main.py', from: 6, to: 6 }])
    expect(whereWords(ins)).toBe('line 6 now (went in at line 5)')
  })

  it('its size is counted the same way in the workspace and on the record (no spaces)', () => {
    const text = '# str.split() with no arguments splits on any run of whitespace'
    expect(nonSpaceChars(text)).toBe(text.replace(/[ \t\n\r]/g, '').length)
    expect(nonSpace).toBe(nonSpaceChars)
    // The workspace counts a paste with that function and says how it counted.
    const session = read('ide/src/session/session.ts')
    expect(session).toMatch(/chars: nonSpaceChars\(text\)/)
    expect(session).toMatch(/character\$\{n === 1 \? '' : 's'\} \(not counting spaces\)/)
    expect(session).not.toMatch(/chars: text\.length/)
  })
})

describe('words', () => {
  it('"1 minute", not "1 minutes"', () => {
    expect(minutes(1)).toBe('1 minute')
    expect(minutes(45)).toBe('45 minutes')
    expect(read('src/pages/CodeEntry.tsx')).toMatch(/You will have \{minutes\(info\.timeLimitMin\)\} once you begin/)
  })

  it('a link that leads nowhere does not blame the copying: it may be an old link that was replaced', () => {
    const entry = read('src/pages/CodeEntry.tsx')
    expect(entry).not.toMatch(/copied only in part/)
    expect(entry).toMatch(/It may be an old link that your instructor has replaced, or it may be incomplete\. Ask your instructor for the current link\./)
    // Only a 404 is "no assignment": a lost connection is said as itself.
    expect(entry).toMatch(/err\.status === 404\) setMissing\(true\)/)
  })

  it('"Nothing was deleted." is said once, whoever says it first', () => {
    const server = 'This student may still be working: their time is not up, or they had the attempt open in the last 15 minutes. Nothing was deleted. Try again later.'
    expect(failed(new Error(server))).toBe(server)
    expect(failed(new Error('Something else went wrong.'))).toBe('Nothing was deleted. Something else went wrong.')
    expect(failed(new TypeError('Failed to fetch'))).toBe('Nothing was deleted. Could not reach the server. Check your connection and try again.')
  })

  it('the coding roster\'s empty state says what the writing roster says', () => {
    expect(read('src/pages/code/CodeRoster.tsx')).toContain('No students have started this assignment yet.')
    expect(read('src/pages/InstructorList.tsx')).toContain('No students have started this assignment yet.')
  })

  it('dates on the coding pages use the one coding form ("Sat, Nov 21, 10:49 PM")', () => {
    for (const f of ['src/pages/CodeEntry.tsx', 'src/code/CodeAssignmentDialog.tsx', 'ide/src/session/ui.ts', 'ide/src/session/saveState.ts']) {
      expect(read(f), f).not.toMatch(/toLocale(Date|Time)?String\(\[\]/)
    }
    expect(read('src/code/format.ts')).not.toMatch(/clockSec/)
  })
})

describe('the workspace page (setup review)', () => {
  it('one runner probe, shared by the workspace and the record page', () => {
    expect(existsSync('ide/src/runnerProbe.ts')).toBe(false)
    // The workspace also takes the browsers it names from there (RUN_BROWSERS), as the entry page does.
    expect(read('ide/src/entry.ts')).toMatch(/import \{ RUN_BROWSERS, canRunPrograms \} from '\.\.\/\.\.\/src\/code\/runnerProbe'/)
    expect(read('src/code/ui/TestRunNow.tsx')).toMatch(/import\('\.\.\/runnerProbe'\)/)
  })

  it('in production, /ide/ without ?attempt= is a plain page, and the stand-alone workbench is left out of the build', () => {
    const entry = read('ide/src/entry.ts')
    expect(entry).toMatch(/\} else if \(import\.meta\.env\.MODE === 'production'\) \{[\s\S]*?showGate\('Open this from your assignment'/)
    expect(entry).toMatch(/\} else \{\n {2}await import\('\.\/main\.js'\)\n\}/)
    const main = read('ide/src/main.ts')
    expect(main).not.toMatch(/Until the server integration exists|Later: a durable queue|Remove once every change is persisted/)
  })

  it('the protocol module carries no dead format constants', () => {
    expect(read('src/lib/code/protocol.ts')).not.toMatch(/CODE_FORMAT/)
  })
})
