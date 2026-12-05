/**
 * Batch 5, track D: student-facing helpers.
 *  - item 25: an open quiz already handed in goes to Continue, not Begin
 *  - item 24: the writing editor's notice about the assignment's close
 *  - item 27: the quiz's steady "submission pending" banner
 *  - item 32: the save line's spoken text does not tick
 *  - item 47: the document list without re-reading every document
 */
import { readFileSync } from 'node:fs'
import { transformSync } from 'esbuild'
import { describe, expect, it, vi } from 'vitest'
import {
  ASSIGNMENT_CLOSE_GRACE_MS,
  assignmentCloseNotice,
  quizConfirmCopy,
  quizLoadPhase,
  quizPendingCopy,
} from '../src/lib/studentUx'
import { LATE_WRITE_GRACE_MS } from '../src/lib/instructorUi'
import { describeSave, spokenSave } from '../src/editor/StatusBar'
import { orderDocList, type DocListEntry } from '../src/store/doc'

describe('open quiz already handed in (item 25)', () => {
  const base = { state: 'open' as const, resumable: false, current: 'loading' as const, resumeRefused: false }
  it('a remembered name with a sealed attempt gets Continue, with the handed-in copy', () => {
    expect(quizLoadPhase({ ...base, userName: 'Vic Visit', attemptAccess: 'sealed' })).toBe('confirm')
    expect(quizConfirmCopy('sealed')).toMatch(/handed in/)
  })
  it('does not move a student who is already on another screen', () => {
    expect(quizLoadPhase({ ...base, userName: 'Vic Visit', attemptAccess: 'sealed', current: 'name' })).toBe('name')
    expect(quizLoadPhase({ ...base, userName: 'Vic Visit', attemptAccess: 'sealed', current: 'done' })).toBe('done')
  })
  it('no name, no attempt, or an older server: the name form as before', () => {
    expect(quizLoadPhase({ ...base, userName: null, attemptAccess: 'sealed' })).toBe('name')
    expect(quizLoadPhase({ ...base, userName: 'Vic Visit', attemptAccess: null })).toBe('name')
    expect(quizLoadPhase({ ...base, userName: 'Vic Visit' })).toBe('name')
  })
  it('an attempt in progress still resumes', () => {
    expect(quizLoadPhase({ ...base, resumable: true, userName: 'Vic Visit', attemptAccess: 'resume' })).toBe('confirm')
  })
})

describe('assignment close notice (item 24)', () => {
  const lock = Date.UTC(2026, 10, 20, 15, 0)
  const lockAt = new Date(lock).toISOString()
  const formatWhen = (iso: string) => `at ${new Date(iso).toISOString().slice(11, 16)}`
  const at = (ms: number, timed: boolean | undefined = false) => assignmentCloseNotice({ lockAt, now: lock + ms, submitted: false, timed, formatWhen })

  it('says nothing until 15 minutes before the close, or without a close', () => {
    expect(at(-16 * 60_000)).toBeNull()
    expect(assignmentCloseNotice({ lockAt: null, now: lock, submitted: false })).toBeNull()
    expect(assignmentCloseNotice({ lockAt: 'not a date', now: lock, submitted: false })).toBeNull()
  })
  it('warns before the close', () => {
    expect(at(-10 * 60_000)).toEqual({ phase: 'soon', text: 'This assignment closes at 15:00. Submit before then.' })
  })
  it('after the close, an untimed attempt is told Submit still works until the end of the grace', () => {
    expect(at(60_000)).toEqual({ phase: 'grace', text: 'This assignment closed at 15:00. You can still submit what you have until 15:15.' })
    expect(at(ASSIGNMENT_CLOSE_GRACE_MS)?.phase).toBe('grace')
  })
  it('a timed attempt, or one not yet known, is not promised the grace end (its own deadline is shorter)', () => {
    expect(at(60_000, true)).toEqual({ phase: 'grace', text: 'This assignment closed at 15:00. Submit what you have now.' })
    expect(assignmentCloseNotice({ lockAt, now: lock + 60_000, submitted: false, formatWhen })?.text).toBe('This assignment closed at 15:00. Submit what you have now.')
  })
  it('after the grace it says nothing: the device clock may run fast, and the server\'s answer speaks then', () => {
    expect(at(ASSIGNMENT_CLOSE_GRACE_MS + 1)).toBeNull()
  })
  it('says nothing once the attempt is submitted', () => {
    expect(assignmentCloseNotice({ lockAt, now: lock - 60_000, submitted: true })).toBeNull()
  })
  it('the text does not change from minute to minute inside a phase', () => {
    expect(at(-14 * 60_000)).toEqual(at(-60_000))
    expect(at(1_000)).toEqual(at(14 * 60_000))
  })
  it('the grace is the one the instructor report and the server use', () => {
    expect(ASSIGNMENT_CLOSE_GRACE_MS).toBe(LATE_WRITE_GRACE_MS)
    expect(ASSIGNMENT_CLOSE_GRACE_MS).toBe(15 * 60_000)
  })
  it('names the day when the close is not today (default formatter)', () => {
    const n = assignmentCloseNotice({ lockAt, now: lock + 60_000, submitted: false })
    expect(n?.text).toMatch(/^This assignment closed (at|on) /)
  })
})

describe('quiz pending banner (item 27)', () => {
  it('time up while offline: says the answers are kept and keep the page open', () => {
    expect(quizPendingCopy({ reason: 'time', offline: true, localCopy: true })).toBe(
      'Time is up. You are offline. Your answers are saved in this browser and will be handed in as soon as you reconnect. Keep this page open.',
    )
  })
  it('a manual submit does not say time is up', () => {
    expect(quizPendingCopy({ reason: 'manual', offline: true, localCopy: true })).not.toMatch(/Time is up/)
    expect(quizPendingCopy({ reason: 'manual', offline: false, localCopy: true })).toMatch(/^Your answers have not reached the server yet/)
  })
  it('does not promise a browser copy it could not read', () => {
    expect(quizPendingCopy({ reason: 'time', offline: true, localCopy: false })).not.toMatch(/saved in this browser/)
    expect(quizPendingCopy({ reason: 'time', offline: false, localCopy: false })).not.toMatch(/saved in this browser/)
  })
})

describe('quiz time-up retries keep the message (item 27)', () => {
  // Same approach as test/quizSubmission.test.ts: run the page's own finish().
  const source = readFileSync(new URL('../src/pages/Quiz.tsx', import.meta.url), 'utf8')
  const begin = source.indexOf("async (reason: 'manual' | 'time') => {")
  const end = source.indexOf('\n    },\n    [editor, session.id', begin)
  const code = transformSync('const finish = ' + source.slice(begin, end) + '\n}', { loader: 'ts' }).code
  function harness() {
    const env = {
      finished: { current: false }, confirmed: { current: false }, handingOver: { current: false },
      movedAwayRef: { current: false }, liveWriterRef: { current: true },
      requested: { current: null as string | null }, nextSubmitAttempt: { current: 0 },
      editor: { setEditable: vi.fn(), getJSON: () => ({ text: 'answer' }), getText: () => 'answer' },
      setSubmitting: vi.fn(), setPendingSubmission: vi.fn(), setSubmitError: vi.fn(),
      pendingCount: vi.fn(() => 3), ready: vi.fn(async () => 'ready'), flushNow: vi.fn(async () => {}),
      api: { submit: vi.fn(async () => ({})), getSession: vi.fn(async () => ({ session: { submittedAt: null } })) },
      session: { id: 's' }, backupKey: 'backup', localStorage: { removeItem: vi.fn() }, onDone: vi.fn(),
      setTimeout: (fn: () => void) => { fn(); return 0 }, dead: false,
      freezeNow: vi.fn(), resumeNow: vi.fn(),
      bounded: (promise: Promise<unknown>) => promise,
      readSealed: vi.fn(async () => undefined as unknown), quizCopyAfterSeal: () => null,
    }
    const run = (reason: 'manual' | 'time') => new Function(...Object.keys(env), code + '; return finish')(...Object.values(env))(reason)
    return { env, run }
  }

  it('an automatic retry at time-up never clears the pending message', async () => {
    const { env, run } = harness()
    await run('time')
    expect(env.setSubmitError).toHaveBeenNthCalledWith(1, '')
    const pending = env.setSubmitError.mock.calls.at(-1)?.[0] as string
    expect(pending).toMatch(/keep this page open/)
    env.setSubmitError.mockClear()
    for (let i = 0; i < 3; i++) {
      env.nextSubmitAttempt.current = 0
      await run('time')
    }
    expect(env.setSubmitError).not.toHaveBeenCalledWith('')
    expect(env.setSubmitError).toHaveBeenCalledWith(pending)
  })

  it('the banner\'s "could not read" check matches the message finish() sets', async () => {
    const { env, run } = harness()
    env.ready.mockResolvedValue('failed')
    await run('time')
    const message = env.setSubmitError.mock.calls.at(-1)?.[0] as string
    expect(source).toContain("submitError.startsWith('Could not read your saved recording')")
    expect(message.startsWith('Could not read your saved recording')).toBe(true)
  })
})

describe('save line for screen readers (item 32)', () => {
  const t0 = 1_000_000
  it('the visible label ticks, the spoken text does not', () => {
    const a = describeSave({ saveState: 'saved', lastSavedAt: t0, sync: 'synced', now: t0 + 11_000 })
    const b = describeSave({ saveState: 'saved', lastSavedAt: t0, sync: 'synced', now: t0 + 21_000 })
    expect(a.label).not.toBe(b.label)
    expect(spokenSave(a, 'synced')).toBe('Saved')
    expect(spokenSave(b, 'synced')).toBe('Saved')
  })
  it('a stalled upload is spoken without its minute count', () => {
    const a = describeSave({ saveState: 'saved', lastSavedAt: t0, sync: 'stalled', unsentSince: t0, now: t0 + 2 * 60_000 })
    const b = describeSave({ saveState: 'saved', lastSavedAt: t0, sync: 'stalled', unsentSince: t0, now: t0 + 7 * 60_000 })
    expect(a.label).not.toBe(b.label)
    expect(spokenSave(a, 'stalled')).toBe(spokenSave(b, 'stalled'))
    expect(spokenSave(a, 'stalled')).toMatch(/keep this tab open/)
  })
  it('other states are spoken as shown', () => {
    const offline = describeSave({ saveState: 'saved', lastSavedAt: t0, sync: 'offline', now: t0 })
    expect(spokenSave(offline, 'offline')).toBe(offline.label)
    const saving = describeSave({ saveState: 'saving', lastSavedAt: t0, sync: 'synced', now: t0 })
    expect(spokenSave(saving, 'synced')).toBe('Saving…')
  })
})

describe('document list without content (item 47)', () => {
  const e = (id: string, title = id, extra: Partial<DocListEntry> = {}): DocListEntry =>
    ({ id, sessionId: null, assignmentId: null, title, createdAt: 1, updatedAt: 1, ...extra })
  it('follows IndexedDB recency order and drops removed documents', () => {
    const { list, missing } = orderDocList(['b', 'a'], [e('a'), e('b'), e('gone')])
    expect(list.map((d) => d.id)).toEqual(['b', 'a'])
    expect(missing).toEqual([])
  })
  it('reports documents this tab has never seen', () => {
    expect(orderDocList(['new', 'a'], [e('a')])).toEqual({ list: [e('a')], missing: ['new'] })
  })
  it('the first entry for an id wins (the store before a stale copy)', () => {
    expect(orderDocList(['a'], [e('a', 'Renamed'), e('a', 'Old')]).list[0].title).toBe('Renamed')
  })
  it('before the index has been read, shows what it knows', () => {
    expect(orderDocList(undefined, [e('a'), e('b')]).list.map((d) => d.id)).toEqual(['a', 'b'])
  })
  it('never carries content', () => {
    const withContent = { ...e('a'), content: { type: 'doc' } } as DocListEntry
    expect(orderDocList(['a'], [withContent]).list[0]).not.toHaveProperty('content')
  })
})
