/**
 * The data notice for coding assignments (src/lib/code/dataNotice.ts): its copy
 * stays true of the code, it claims nothing the writing notice says that is
 * false for code, and the per-attempt stamp records what happened. Same style
 * as test/dataNotice.test.ts: where a sentence rests on a fact in the code, a
 * test reads that fact, so changing it fails here until the copy (and its
 * number in CODE_NOTICE_VERSIONS) change with it. The notice has two texts,
 * one per state of the server's coding-deletion setting (CODE_DELETION_ENABLED):
 * the shared sections are checked in both.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  CODE_NOTICE_VERSIONS, EARLIER_CODE_NOTICE_VERSIONS, codeNoticeSections, codeNoticeStamp, codeNoticeVersion, describeCodeNoticeStamp, outdatedCodeNotice, sectionText,
} from '../src/lib/code/dataNotice'
import { NOTICE_VERSION, noticeSections } from '../src/lib/dataNotice'
import { CodeDataNotice } from '../src/code/ui/DataControls'

const STATES = [true, false] as const
const textOf = (deletable: boolean) => codeNoticeSections(deletable).map((s) => `${s.heading}: ${sectionText(s)}`).join('\n')
const sectionOf = (deletable: boolean, id: string) => sectionText(codeNoticeSections(deletable).find((s) => s.id === id)!)
// The checks that hold in either state read both texts.
const text = STATES.map(textOf).join('\n')
const section = (id: string) => STATES.map((d) => sectionOf(d, id)).join('\n')
const CODE_NOTICE_VERSION = codeNoticeVersion(true)
const read = (f: string) => readFileSync(f, 'utf8')

describe('coding notice copy', () => {
  it('covers what is recorded, how it is used, who can see it, and how long it is kept, like the writing notice', () => {
    const writing = noticeSections({ aiEnabled: false }).map((s) => s.heading)
    for (const d of STATES) {
      expect(codeNoticeSections(d).map((s) => s.id)).toEqual(['recorded', 'use', 'access', 'kept'])
      expect(codeNoticeSections(d).map((s) => s.heading)).toEqual(writing)
    }
  })

  it('the two texts differ only in how long it is kept', () => {
    const [on, off] = STATES.map((d) => codeNoticeSections(d))
    expect(on.slice(0, 3)).toEqual(off.slice(0, 3))
    expect(on[3]).not.toEqual(off[3])
  })

  it('does not copy writing-only claims that are false for code', () => {
    // No Ask AI in the coding workspace (aiEnabled false on every coding assignment).
    expect(text).not.toMatch(/Ask AI|OpenRouter/)
    // No writing-process measures, no automated-typing check, no download.
    expect(text).not.toMatch(/typing pace|automated typing|keystrokes/i)
    expect(text).not.toMatch(/can download a copy/)
    expect(text).toMatch(/DraftTrace has no download of it/)
  })

  it('names every reader, the same-browser link, and the instructor run of hidden tests', () => {
    expect(section('access')).toMatch(/instructors running this assignment/)
    expect(section('access')).toMatch(/teaching assistants of its course when the course is linked from your learning management system/)
    expect(section('access')).toMatch(/site administrator/)
    expect(section('access')).toMatch(/Other students cannot see it/)
    expect(section('access')).toMatch(/came from the same browser, not that they are the same person/)
    expect(section('use')).toMatch(/hidden ones included, in their own browser; that result is not saved/)
  })

  it('names what the review found missing or wrong in an earlier draft', () => {
    // The workspace writes fixed notes of its own about pastes (WORKSPACE_FACTS), so the student's note is not the only one.
    expect(section('recorded')).toMatch(/the few fixed notes the workspace adds itself about where a paste came from/)
    expect(section('use')).toMatch(/Apart from the workspace’s fixed notes, your own note is the only account/)
    // The whole user agent is kept, which names the operating system.
    expect(section('recorded')).toMatch(/its name and version and your operating system/)
    expect(section('recorded')).toMatch(/tries to send work after you submit or after time is up/)
    expect(section('access')).toMatch(/they can look at it while you work, not only after you submit/)
    expect(sectionOf(true, 'kept')).toMatch(/A note of who deleted it and when is kept/)
    for (const d of STATES) {
      expect(sectionOf(d, 'kept')).toMatch(/stays signed in as you until you sign out of it; closing the tab does not do that/)
      // Found by the browser test: the editor library keeps its colours and panel sizes in localStorage.
      expect(sectionOf(d, 'kept')).toMatch(/The editor also keeps its colours and panel sizes in this browser, nothing of your work/)
    }
  })

  it('labels and counts, never scores or verdicts, nothing from speed', () => {
    expect(section('use')).toMatch(/not scores or verdicts/)
    expect(section('use')).toMatch(/Nothing is worked out from how fast you type/)
    expect(text).not.toMatch(/proof|detects? AI|AI-generated|cheat/i)
  })

  it('says how long it is kept without inventing a period, and what this browser keeps', () => {
    expect(sectionOf(true, 'kept')).toMatch(/^Until your instructor or the site administrator deletes it\./)
    for (const d of STATES) {
      expect(sectionOf(d, 'kept')).toMatch(/kept in this browser/)
      expect(sectionOf(d, 'kept')).toMatch(/removed once the server has it, and the rest when you submit or sign out of this browser/)
    }
    expect(text).not.toMatch(/\d+\s+(days|months|years)/)
  })

  it('with deletion off, says the record is kept and staff cannot delete it here, and nothing about deleting it', () => {
    const kept = sectionOf(false, 'kept')
    expect(kept).toMatch(/^It is kept with the assignment\. On this site, DraftTrace gives your instructor and the site administrator no way to delete coding records/)
    // Only what is true in this state: no deletion, no audit note, no "found the attempt was deleted".
    expect(kept).not.toMatch(/deletes it|Deleting removes|who deleted it|was deleted/)
    // And no promise for ever: "on this site", which the setting can change.
    expect(kept).not.toMatch(/never be deleted|cannot ever|permanently kept/)
  })

  it('what is recorded reads as a list, with the same content', () => {
    for (const d of STATES) {
      const rec = codeNoticeSections(d).find((s) => s.id === 'recorded')!
      expect(rec.points!.length).toBeGreaterThanOrEqual(4)
      expect(rec.after).toMatch(/^Nothing outside this page is recorded/)
    }
  })

  it('has its own versions, one per text, apart from the writing notice', () => {
    expect(CODE_NOTICE_VERSIONS).toEqual({ deletable: 3, kept: 4 })
    expect(codeNoticeVersion(true)).toBe(3)
    expect(codeNoticeVersion(false)).toBe(4)
    // A changed text never reuses a number: the earlier ones stay on older attempts' stamps.
    expect(EARLIER_CODE_NOTICE_VERSIONS).toEqual({ deletable: [1], kept: [2] })
    const all = [...Object.values(CODE_NOTICE_VERSIONS), ...Object.values(EARLIER_CODE_NOTICE_VERSIONS).flat()]
    expect(new Set(all).size).toBe(all.length)
    // Separate counters: the code never reads or writes users.notice_version_acked.
    expect(read('server/routes/code.ts')).not.toMatch(/noticeVersionAcked|recordNoticeAck|NOTICE_VERSION\b(?!_)/)
    void NOTICE_VERSION
  })

  it('renders every section in the component the entry page and the student record use', () => {
    for (const d of STATES) {
      const html = renderToStaticMarkup(createElement(CodeDataNotice, { title: 'About your data', deletable: d }))
      for (const s of codeNoticeSections(d)) {
        expect(html).toContain(s.heading)
        for (const p of s.points ?? []) expect(html).toContain(`<li>${p.replace(/&/g, '&amp;')}</li>`)
      }
      expect(html).toContain('data-testid="code-data-notice"')
      expect(html.includes('Until your instructor or the site administrator deletes it')).toBe(d)
    }
    const entry = read('src/pages/CodeEntry.tsx')
    expect(entry).toMatch(/<CodeDataNotice[^>]*deletable=\{deletable\}/)
    // The page sends the version of the text it showed, for the state the server said it is in.
    expect(entry).toMatch(/const deletable = info\?\.dataDeletion === true/)
    expect(entry).toMatch(/noticeVersion: codeNoticeVersion\(deletable\)/)
    expect(read('src/pages/code/CodeAttemptReport.tsx')).toMatch(/<CodeDataNotice[^>]*deletable=\{record\.dataDeletion === true\}/)
  })
})

/** The copy rests on these facts. If one changes, update the notice AND give it a new number in CODE_NOTICE_VERSIONS. */
describe('the facts the coding notice rests on still hold', () => {
  it('course TAs can read LMS-linked work; only instructors may delete', async () => {
    const { READ_ROLES, WRITE_ROLES } = await import('../server/lib/courseAccess')
    expect(READ_ROLES).toContain('ta')
    expect(WRITE_ROLES).not.toContain('ta')
    const code = read('server/routes/code.ts')
    // The record is the owner's or a reader's of the assignment (read access includes TAs).
    expect(code).toMatch(/const isInstructor = !isOwner && \(await ownsAssignment\(req\.user!, attempt\.assignmentId\)\)/)
    expect(read('server/routes/dataControls.ts')).toMatch(/ownsAssignment\(req\.user!, assignmentId, 'write'\)/)
  })

  it('no export or download reads the coding tables (so "no download of it" stays true)', () => {
    const coding = /codeAttempts|codeEvents|codeRuns|codeSubmissions|code_attempts|code_events|code_runs|code_submissions/
    for (const f of ['server/routes/instructor.ts', 'server/lib/exportPackage.ts', 'server/lib/exportDoc.ts', 'server/lib/zip.ts']) {
      // Code only: a comment that names the coding tables reads nothing.
      const src = read(f).replace(/import \{ attemptCounts \} from '..\/lib\/codeAttempts'/, '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
      expect(src, f).not.toMatch(coding)
    }
    for (const f of readdirSync('src/code/ui')) expect(read(`src/code/ui/${f}`), f).not.toMatch(/download=|\.zip|export\.csv/)
    expect(read('src/pages/code/CodeAttemptReport.tsx')).not.toMatch(/download=|\.zip|export\.csv/)
  })

  it('the instructor test run stays in the instructor page', () => {
    const run = read('src/code/ui/TestRunNow.tsx')
    expect(run).toMatch(/it is not\s*\*?\s*uploaded, not stored, and not part of the record/)
    expect(run).not.toMatch(/fetch\(|codeApi\./)
  })

  it('nothing is inferred from speed: the summary keeps no score', () => {
    expect(read('src/lib/code/summary.ts')).toMatch(/there is no score and no label/)
    expect(read('src/code/ui/Limits.tsx')).toMatch(/Nothing is inferred from speed or size/)
  })

  it('what is recorded: the event kinds and meta the notice names', () => {
    const protocol = read('src/lib/code/protocol.ts')
    for (const t of ["type: 'edit'", "type: 'file.create'", "type: 'file.rename'", "type: 'file.delete'", "type: 'copy'", "type: 'attention'", "type: 'run'", "type: 'run.end'", "type: 'note'"]) {
      expect(protocol).toContain(t)
    }
    const fromCapture = read('src/lib/code/fromCapture.ts')
    expect(fromCapture).toMatch(/kind: 'session', library: .*userAgent/)
    expect(fromCapture).toMatch(/kind: 'settings'/)
    expect(fromCapture).toMatch(/kind: 'scripted-input'/)
    // Copies are recorded by length and place, not their text.
    expect(protocol).toMatch(/export type CopyEvent = Base & \{ type: 'copy'; file: string; copyId: string; chars: number; o\?: number; cut\?: boolean \}/)
  })

  it('says the record includes which file is open only if the workspace records it', () => {
    // The protocol defines an `active` event (which file is open); the notice may name it only
    // while something in the workspace or its adapter creates one. Either side changing alone fails here.
    const sources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
      d.isDirectory() ? sources(`${dir}/${d.name}`) : /\.(ts|tsx|mts|js)$/.test(d.name) ? [`${dir}/${d.name}`] : [])
    const producers = [...sources('ide/src'), ...sources('src/lib/code')].filter((f) => f !== 'src/lib/code/protocol.ts')
    const creates = producers.filter((f) => /type:\s*['"`]active['"`]/.test(read(f)))
    expect(/which file is open/i.test(text)).toBe(creates.length > 0)
  })

  it('says when the student can open the record without implying the server keeps it from them before', () => {
    // The owner can open GET /attempts/:id/record at any time; the pages link to it once submitted.
    expect(section('access')).toMatch(/the same record you can open \(a link to it appears when you submit\)/)
    expect(section('access')).not.toMatch(/you can open after you submit/)
    const session = read('ide/src/session/session.ts')
    expect(session).not.toMatch(/You can see the same record after you submit/)
  })

  it('the workspace writes fixed notes of its own; the full user agent, refused work and in-progress viewing are real', () => {
    const protocol = read('src/lib/code/protocol.ts')
    expect(protocol).toMatch(/export const WORKSPACE_FACTS = \{/)
    expect(read('ide/src/capture/capture.ts')).toMatch(/userAgent: navigator\.userAgent/)
    const code = read('server/routes/code.ts')
    expect(code).toMatch(/refusedThroughSeq: through/)
    expect(code).toMatch(/maxAge: 1000 \* 60 \* 60 \* 24 \* 30/)
    // The record route serves staff whether or not the attempt is sealed.
    const record = code.slice(code.indexOf("router.get('/attempts/:id/record'"), code.indexOf('/* ─────────────────────────── instructor'))
    expect(record).not.toMatch(/submittedAt[^\n]*(403|404)/)
    expect(read('ide/src/session/session.ts')).toMatch(/async function showDeleted\(\)[\s\S]*?local\?\.clear\(\)/)
  })

  it('identities minted in a browser that held another carry its lineage, which staff see', () => {
    const code = read('server/routes/code.ts')
    expect(code).toMatch(/browserLineage: lineageAfter\(req\.user\)/)
    expect(code).toMatch(/sameBrowser: isInstructor && student \?/)
  })

  it('this browser keeps unsent work, drops it when acknowledged, and clears it at submit and sign-out', () => {
    const store = read('src/lib/code/recorderStore.ts')
    expect(store).toMatch(/indexedDB\.open\(DB_NAME/)
    expect(store).toMatch(/drafttrace-code-unsent:/)
    const recorder = read('src/lib/code/recorder.ts')
    expect(recorder).toMatch(/this\.write\(\(\) => this\.opts\.store\.dropThrough\(seq\)\)/)
    const session = read('ide/src/session/session.ts')
    expect(session).toMatch(/if \(answered\) await store\?\.clear\(\)/)
    expect(session).toMatch(/if \(plan !== 'keep'\) \{/)
  })

  it('deleting removes the attempt and an emptied typed-name identity', () => {
    const del = read('server/lib/dataDeletion.ts')
    expect(del).toMatch(/tx\.delete\(schema\.codeAttempts\)/)
    expect(del).toMatch(/like\(schema\.users\.handle, 'quiz-%'\)/)
    const schema = read('server/db/schema.ts')
    for (const t of ['codeEvents', 'codeRuns']) {
      expect(schema).toMatch(new RegExp(`export const ${t} = pgTable\\([\\s\\S]*?references\\(\\(\\) => codeAttempts\\.id, \\{ onDelete: 'cascade' \\}\\)`))
    }
    expect(schema).toMatch(/export const codeSubmissions = pgTable\('code_submissions', \{\s*attemptId: uuid\('attempt_id'\)\s*\.primaryKey\(\)\s*\.references\(\(\) => codeAttempts\.id, \{ onDelete: 'cascade' \}\)/)
  })
})

describe('codeNoticeStamp: what a NEW attempt records', () => {
  it('the entry page carrying the current state\'s version is acknowledged, in either state', () => {
    for (const d of STATES) {
      const v = codeNoticeVersion(d)
      expect(codeNoticeStamp(v, d)).toEqual({ noticeVersion: v, noticeMode: 'acknowledged' })
    }
  })
  it('no version, a string, another number, or the other state\'s version is not recorded (never refused by the stamp)', () => {
    for (const d of STATES) {
      const v = codeNoticeVersion(d)
      for (const x of [undefined, null, String(v), v + 1, 0, codeNoticeVersion(!d)]) {
        expect(codeNoticeStamp(x, d)).toEqual({ noticeVersion: v, noticeMode: 'not_recorded' })
      }
    }
  })
  it('an older, newer or other-state numeric version is an out-of-date page; absent or malformed is not', () => {
    for (const d of STATES) {
      const v = codeNoticeVersion(d)
      expect(outdatedCodeNotice(v + 5, d)).toBe(true)
      expect(outdatedCodeNotice(codeNoticeVersion(!d), d)).toBe(true)
      expect(outdatedCodeNotice(v, d)).toBe(false)
      expect(outdatedCodeNotice(undefined, d)).toBe(false)
      expect(outdatedCodeNotice(String(v), d)).toBe(false)
    }
  })
  it('staff wording: one line per state, and older attempts say none is on record', () => {
    expect(describeCodeNoticeStamp(3, 'acknowledged')).toMatch(/data notice for coding assignments \(version 3, which says staff can delete the record\)/)
    expect(describeCodeNoticeStamp(4, 'acknowledged')).toMatch(/\(version 4, shown while this site did not let staff delete coding records\)/)
    // Attempts stamped with the earlier texts' numbers keep their meaning.
    expect(describeCodeNoticeStamp(1, 'acknowledged')).toMatch(/data notice for coding assignments \(version 1, which says staff can delete the record\)/)
    expect(describeCodeNoticeStamp(2, 'acknowledged')).toMatch(/\(version 2, shown while this site did not let staff delete coding records\)/)
    expect(describeCodeNoticeStamp(1, 'not_recorded')).toMatch(/No data-notice acknowledgement is on record/)
    expect(describeCodeNoticeStamp(null, null)).toMatch(/started before coding attempts recorded which data notice was shown/)
    expect(describeCodeNoticeStamp(undefined, undefined)).toMatch(/none is on record/)
  })
})
