/** Who wrote a note: the student, or the workspace itself. */
import { describe, expect, it } from 'vitest'
import { eventProblem, noteBy, WORKSPACE_FACTS, type CodeEvent, type NoteEvent } from '../src/lib/code/protocol'
import { summarize } from '../src/lib/code/summary'
import { buildIndex } from '../src/code/attemptIndex'
import { describeEvent } from '../src/code/ui/describe'
import { notesAttempt, pastesAttempt } from '../src/code/fixtures/attempts'
import { checkBatch, eventData, rowToEvent } from '../server/lib/codeBatch'
import type { AttemptRecord } from '../src/code/types'

const indexOf = (r: AttemptRecord) =>
  buildIndex(r.starter, r.events, { receivedAt: r.receivedAt, runOutputs: r.runs, serverFiles: r.files, submissionFiles: r.submission?.files })

const WORDS = WORKSPACE_FACTS.instructions.text
const note = (extra: Partial<NoteEvent> & Record<string, unknown>) => ({ seq: 2, ts: 2, type: 'note', ref: 1, kind: 'course-material', text: WORDS, ...extra })
const wsNote = (extra: Record<string, unknown> = {}) => note({ by: 'workspace', fact: 'instructions', ...extra })

describe('note authorship', () => {
  it('accepts student, workspace and absent; refuses anything else', () => {
    expect(eventProblem(wsNote())).toBeNull()
    for (const [fact, f] of Object.entries(WORKSPACE_FACTS)) expect(eventProblem(wsNote({ fact, kind: f.kind, text: f.text }))).toBeNull()
    expect(eventProblem(note({ by: 'student' }))).toBeNull()
    expect(eventProblem(note({}))).toBeNull()
    expect(eventProblem(note({ by: 'instructor' }))).toBe('bad by')
    expect(eventProblem(note({ by: true }))).toBe('bad by')
    // The workspace states one of its fixed facts about one paste, in that fact's exact words.
    expect(eventProblem(wsNote({ ref: undefined }))).toBe('bad workspace note')
    expect(eventProblem(wsNote({ fact: undefined }))).toBe('bad workspace note')
    expect(eventProblem(wsNote({ fact: 'toString' }))).toBe('bad workspace note')
    expect(eventProblem(wsNote({ text: 'Noted by the workspace: copied from the course notes.' }))).toBe('bad workspace note')
    expect(eventProblem(wsNote({ fact: 'in-files' }))).toBe('bad workspace note') // the instructions sentence under another fact
    expect(eventProblem(wsNote({ kind: 'ai-tool' }))).toBe('bad workspace note')
    expect(eventProblem(note({ by: 'student', fact: 'instructions' }))).toBe('bad fact')
  })

  it('keeps the field through the server batch and storage, and old rows without it still load', () => {
    const paste: CodeEvent = { seq: 1, ts: 1, type: 'edit', file: 'main.py', changes: [{ o: 0, r: '', t: 'x = 1' }], cause: { kind: 'paste.external' } }
    const result = checkBatch({ files: { 'main.py': '' }, lastSeq: 0, chain: '' }, [paste, wsNote()])
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const stored = result.accepted.map((e) => ({ seq: e.seq, ts: e.ts, type: e.type, data: eventData(e) }))
    expect(stored[1].data).toMatchObject({ by: 'workspace', fact: 'instructions', ref: 1 })
    const back = stored.map(rowToEvent)
    expect(back[1]).toEqual(wsNote())
    // A row stored before the field existed.
    const old = rowToEvent({ seq: 2, ts: 2, type: 'note', data: { ref: 1, kind: 'other', text: 'from the slides' } }) as NoteEvent
    expect(old.by).toBeUndefined()
    expect(noteBy(old)).toBe('student')
    expect(summarize({ 'main.py': '' }, [paste, old]).notedPastes).toBe(1)
  })

  it('counts only the student’s notes as notes, and the workspace’s apart', () => {
    const rec = notesAttempt()
    const s = summarize(rec.starter, rec.events)
    // Four pastes: workspace only; student in the workspace's words; a note from before `by`; workspace and student.
    expect(s.externalPastes).toBe(4)
    expect(s.notedPastes).toBe(3)
    expect(s.workspaceNotedPastes).toBe(1)
    const index = indexOf(rec)
    expect(index.notedPastes).toBe(3)
    expect(index.workspaceNotedPastes).toBe(1)
    expect(index.legacyWorkspaceWording).toBe(1)
    const pastes = index.insertions.filter((i) => i.kind === 'paste.external')
    expect(pastes.map((p) => p.notes.map(noteBy))).toEqual([['workspace'], ['student'], ['student'], ['workspace', 'student']])
    // The same words typed by the student stay the student's.
    expect(pastes[1].notes[0].text).toBe(pastes[0].notes[0].text)
  })

  it('a paste with only a workspace note is not one with a note from the student', () => {
    const paste: CodeEvent = { seq: 1, ts: 1, type: 'edit', file: 'main.py', changes: [{ o: 0, r: '', t: 'print(1)' }], cause: { kind: 'paste.external' } }
    const ws = wsNote() as NoteEvent
    expect(summarize({ 'main.py': '' }, [paste, ws])).toMatchObject({ notedPastes: 0, workspaceNotedPastes: 1 })
    expect(summarize({ 'main.py': '' }, [paste, ws, { ...ws, seq: 3, by: 'student', text: 'From the slides.' }])).toMatchObject({ notedPastes: 1, workspaceNotedPastes: 0 })
    expect(describeEvent(ws, () => null)).toBe('The workspace noted where pasted text came from')
    expect(describeEvent({ ...ws, by: 'student', fact: undefined }, () => null)).toBe('Added a note (course material)')
  })

  it('records made before notes carried `by` load, count every note as the student’s, and say which read like the workspace’s', () => {
    for (const rec of [pastesAttempt(), notesAttempt()]) {
      const legacy = rec.events.map((e) => (e.type === 'note' ? (({ by: _by, fact: _fact, ...rest }) => rest)(e) : e)) as CodeEvent[]
      for (const e of legacy) expect(eventProblem(e)).toBeNull()
      const s = summarize(rec.starter, legacy)
      const pasted = new Set(legacy.filter((e) => e.type === 'edit' && e.cause.kind === 'paste.external').map((e) => e.seq))
      const noted = new Set(legacy.filter((e): e is NoteEvent => e.type === 'note' && e.kind !== 'skipped' && pasted.has(e.ref ?? -1)).map((e) => e.ref))
      expect(s.notedPastes).toBe(noted.size)
      expect(s.workspaceNotedPastes).toBe(0)
      const prefixed = legacy.filter((e) => e.type === 'note' && (e.text ?? '').startsWith('Noted by the workspace:')).length
      expect(indexOf({ ...rec, events: legacy }).legacyWorkspaceWording).toBe(prefixed)
    }
    // The notes fixture without `by`: all four pastes count as noted by the student; three notes read like the workspace's.
    const rec = notesAttempt()
    const legacy = rec.events.map((e) => (e.type === 'note' ? (({ by: _by, fact: _fact, ...rest }) => rest)(e) : e)) as CodeEvent[]
    expect(summarize(rec.starter, legacy).notedPastes).toBe(4)
    expect(indexOf({ ...rec, events: legacy }).legacyWorkspaceWording).toBe(4)
  })
})
