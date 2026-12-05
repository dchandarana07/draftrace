/** Pure instructor-screen decisions: wording must stay true to the server's gate. */
import { describe, expect, it } from 'vitest'
import {
  attemptStatus, availability, canTogglePublish, friendlyError, isPublished, isSignedOutError,
  noPasteMessage, quizLink, reissueConfirmText, validateQuizForm,
} from '../src/lib/instructorUi'
import { readFileSync } from 'node:fs'
import { windowState } from '../server/lib/assignmentGate'

const NOW = Date.parse('2026-03-10T12:00:00Z')
const iso = (offsetMin: number) => new Date(NOW + offsetMin * 60_000).toISOString()

describe('assignment list controls', () => {
  it('treats only an explicit "false" as unpublished', () => {
    expect(isPublished({ published: 'false' })).toBe(false)
    expect(isPublished({ published: 'true' })).toBe(true)
    expect(isPublished({ published: null })).toBe(true)
  })

  it('builds a student link only for a quiz with a token', () => {
    expect(quizLink('https://x.test', { mode: 'quiz', entryToken: 'abc' })).toBe('https://x.test/q/abc')
    expect(quizLink('https://x.test', { mode: 'quiz', entryToken: null })).toBeNull()
    expect(quizLink('https://x.test', { mode: 'assignment', entryToken: 'abc' })).toBeNull()
    expect(quizLink('https://x.test', { mode: null, entryToken: 'abc' })).toBeNull()
  })

  it('offers the publish toggle unless Canvas owns the publish state', () => {
    expect(canTogglePublish({ id: 'a1', canvasAssignmentId: null })).toBe(true)
    expect(canTogglePublish({ id: 'a1', canvasAssignmentId: 42 })).toBe(false)
    expect(canTogglePublish({ id: 'a1', canvasAssignmentId: 42, mode: 'assignment' })).toBe(false)
    expect(canTogglePublish({ id: 'a1', canvasAssignmentId: 42, mode: 'quiz' })).toBe(false)
    expect(canTogglePublish({ id: 'unassigned', canvasAssignmentId: null })).toBe(false)
    // Canvas sync never copies `published` onto a coding row (canvasSync forRow).
    expect(canTogglePublish({ id: 'a1', canvasAssignmentId: 900, mode: 'code' })).toBe(true)
    expect(canTogglePublish({ id: 'a1', canvasAssignmentId: null, mode: 'code' })).toBe(true)
  })

  it('agrees with the server gate in every window state', () => {
    const cases = [
      { published: 'false', unlockAt: null, lockAt: null },
      // The audited bug: unpublished stays shut even after the open time.
      { published: 'false', unlockAt: iso(-60), lockAt: null },
      { published: 'true', unlockAt: iso(60), lockAt: null },
      { published: 'true', unlockAt: iso(-60), lockAt: iso(-1) },
      { published: 'true', unlockAt: iso(-60), lockAt: iso(60) },
      { published: null, unlockAt: null, lockAt: null },
    ]
    // windowState reads the real clock, so re-base the hour-wide offsets on it.
    const shift = Date.now() - NOW
    const move = (v: string | null) => (v ? new Date(Date.parse(v) + shift).toISOString() : null)
    for (const c of cases) {
      const live = { published: c.published, unlockAt: move(c.unlockAt), lockAt: move(c.lockAt) }
      const server = windowState({
        published: live.published,
        unlockAt: live.unlockAt ? new Date(live.unlockAt) : null,
        lockAt: live.lockAt ? new Date(live.lockAt) : null,
      })
      expect(availability(live).state).toBe(server)
    }
    expect(availability({ published: 'false', unlockAt: iso(-60), lockAt: null }, NOW).state).toBe('unpublished')
    expect(availability({ published: 'true', unlockAt: iso(60), lockAt: null }, NOW).state).toBe('locked_until')
    expect(availability({ published: 'true', unlockAt: null, lockAt: iso(-1) }, NOW).state).toBe('closed')
    expect(availability({ published: 'true', unlockAt: iso(-5), lockAt: iso(5) }, NOW).state).toBe('open')
  })
})

describe('new-quiz form validation', () => {
  const ok = { title: 'Quiz 1', questions: ['What is X?', ''], timeLimit: '15', wordTarget: '300', unlockAt: '', lockAt: '' }
  it('accepts the default pilot configuration', () => {
    expect(validateQuizForm(ok)).toBeNull()
    expect(validateQuizForm({ ...ok, wordTarget: '' })).toBeNull()
    expect(validateQuizForm({ ...ok, unlockAt: '2026-03-10T09:00', lockAt: '2026-03-10T10:00' })).toBeNull()
  })
  it('requires a title and a question', () => {
    expect(validateQuizForm({ ...ok, title: '  ' })).toMatch(/title/i)
    expect(validateQuizForm({ ...ok, questions: ['', ' '] })).toMatch(/question/i)
  })
  it('rejects a blank or out-of-range time limit', () => {
    expect(validateQuizForm({ ...ok, timeLimit: '' })).toMatch(/time limit/i)
    expect(validateQuizForm({ ...ok, timeLimit: '0' })).toMatch(/between 1 and 480/)
    expect(validateQuizForm({ ...ok, timeLimit: '481' })).toMatch(/between 1 and 480/)
    expect(validateQuizForm({ ...ok, timeLimit: '7.5' })).toMatch(/whole number/)
  })
  it('requires the close time to be after the open time', () => {
    expect(validateQuizForm({ ...ok, unlockAt: '2026-03-10T10:00', lockAt: '2026-03-10T09:00' })).toMatch(/after the open time/)
    expect(validateQuizForm({ ...ok, unlockAt: '2026-03-10T10:00', lockAt: '2026-03-10T10:00' })).toMatch(/after the open time/)
  })
  it('rejects a bad word target', () => {
    expect(validateQuizForm({ ...ok, wordTarget: '0' })).toMatch(/word target/i)
  })
})

describe('attempt status', () => {
  it('labels a student submission as final', () => {
    const s = attemptStatus({ submittedAt: iso(-10), deadlineAt: null }, { autoSubmitted: false }, NOW)
    expect(s.kind).toBe('submitted')
    expect(s.final).toBe(true)
  })
  it('distinguishes a deadline auto-seal', () => {
    const s = attemptStatus({ submittedAt: iso(-10), deadlineAt: iso(-25) }, { autoSubmitted: true }, NOW)
    expect(s.kind).toBe('auto_submitted')
    expect(s.final).toBe(true)
    expect(s.label).toMatch(/auto-submitted/i)
  })
  it('labels an unsubmitted attempt as not final', () => {
    const untimed = attemptStatus({ submittedAt: null, deadlineAt: null }, null, NOW)
    expect(untimed.kind).toBe('in_progress')
    expect(untimed.final).toBe(false)
    expect(untimed.label).toMatch(/not final/i)
    const timed = attemptStatus({ submittedAt: null, deadlineAt: iso(5) }, null, NOW)
    expect(timed.kind).toBe('in_progress')
  })
  it('does not call a past-deadline, unsealed attempt in progress or final', () => {
    const s = attemptStatus({ submittedAt: null, deadlineAt: iso(-3) }, null, NOW)
    expect(s.kind).toBe('awaiting_seal')
    expect(s.final).toBe(false)
  })
})

describe('attribution empty state', () => {
  it('never claims typed-start-to-finish without evidence', () => {
    expect(noPasteMessage({ events: 0, aiInserts: 0 })).toMatchObject({ clean: false })
    expect(noPasteMessage({ events: 0, aiInserts: 0 }).text).toMatch(/no writing activity/i)
    expect(noPasteMessage({ events: 40, aiInserts: 2 })).toMatchObject({ clean: false })
    expect(noPasteMessage({ events: 40, aiInserts: 2 }).text).toMatch(/2 Ask AI inserts are/)
    expect(noPasteMessage({ events: 40, aiInserts: 1 }).text).toMatch(/1 Ask AI insert is/)
    expect(noPasteMessage({ events: 40, aiInserts: 0 })).toMatchObject({ clean: true })
  })
})

describe('access errors', () => {
  it('recognises a signed-out response and strips status codes for display', () => {
    expect(isSignedOutError('401 not logged in')).toBe(true)
    expect(isSignedOutError('403 instructor only')).toBe(false)
    expect(isSignedOutError('500 boom')).toBe(false)
    expect(friendlyError('409 Questions cannot change')).toBe('Questions cannot change')
    expect(friendlyError('Failed to fetch')).toBe('Failed to fetch')
  })
})

describe('re-issue confirmation', () => {
  // The server's reissue handler raises the account's session epoch, so every
  // browser the instructor is signed in on is signed out. The admin must be
  // told that, not the opposite.
  const route = readFileSync(new URL('../server/routes/instructor.ts', import.meta.url), 'utf8')
  const reissue = route.slice(route.indexOf("'/accounts/:id/reissue'"), route.indexOf("'/accounts/:id/revoke'"))
  it('matches the server: an active instructor is signed out everywhere', () => {
    expect(reissue).toMatch(/endSessionsEverywhere\(id\)/)
    const text = reissueConfirmText(true)
    expect(text).toMatch(/signed out on every browser/i)
    expect(text).toMatch(/new code to sign back in/i)
    expect(text).not.toMatch(/stay signed in/i)
    expect(text).toMatch(/assignments and student data are kept/i)
  })
  it('an inactive account gets its access back', () => {
    expect(reissueConfirmText(false)).toBe('This restores their access.')
  })
})
