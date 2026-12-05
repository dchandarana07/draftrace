/** Batch 5, track C: instructor wording for coding rows, closed drafts and time-up quizzes. */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement } from 'react'
import {
  LATE_WRITE_GRACE_MS, TIME_UP_LABEL, UNPUBLISH_TOOLTIP, attemptStatus, codeAssignmentRedirect,
  isClosedUnsubmitted, publishChipSuffix, publishNote, sealedChip, unpublishConfirmText, unpublishTooltip,
  unsubmittedChip,
} from '../src/lib/instructorUi'
import { LATE_WRITE_GRACE_MS as SERVER_GRACE } from '../server/lib/assignmentGate'
import { EMPTY_LIST_NOTE } from '../src/lib/courseAccessCopy'
import { QuizCreateDialog, trapTabTarget } from '../src/components/QuizCreateDialog'

const NOW = Date.parse('2026-03-10T12:00:00Z')
const iso = (offsetMin: number) => new Date(NOW + offsetMin * 60_000).toISOString()

describe('item 1: a Canvas-linked coding assignment is published here', () => {
  it('names Canvas only where Canvas sets the publish state', () => {
    expect(publishChipSuffix({ id: 'a', mode: 'assignment', canvasAssignmentId: 4 })).toMatch(/managed in Canvas/)
    expect(publishChipSuffix({ id: 'a', mode: 'code', canvasAssignmentId: 4 })).toBe('')
    expect(publishChipSuffix({ id: 'a', mode: 'quiz', canvasAssignmentId: null })).toBe('')
  })
  it('tells the instructor that publishing in Canvas does not open a code row', () => {
    expect(publishNote({ mode: 'code', canvasAssignmentId: 4, published: 'false' })).toMatch(/Publish it here too/)
    expect(publishNote({ mode: 'code', canvasAssignmentId: 4, published: 'true' })).toBeNull()
    expect(publishNote({ mode: 'code', canvasAssignmentId: null, published: 'false' })).toBeNull()
    expect(publishNote({ mode: 'assignment', canvasAssignmentId: 4, published: 'false' })).toBeNull()
  })
  it('matches the server: a code row may change `published` and Canvas sync leaves it alone', () => {
    expect(readFileSync('server/lib/assignmentConfig.ts', 'utf8')).toMatch(/CODE_ROW_FIELDS = new Set\([^)]*'published'/)
    const sync = readFileSync('server/lib/canvasSync.ts', 'utf8')
    const forRow = sync.slice(sync.indexOf('const forRow'), sync.indexOf(': fields', sync.indexOf('const forRow')))
    expect(forRow).toMatch(/row\.mode === 'code'/)
    expect(forRow).not.toMatch(/published/)
  })
})

describe('item 2: unpublishing a coding assignment', () => {
  it('does not use writing words or threaten a lock-out', () => {
    const text = unpublishConfirmText({ title: 'Lab 3', mode: 'code', inProgress: 3 })
    expect(text).toMatch(/3 students have attempts in progress/)
    expect(text).toMatch(/keeps being recorded/)
    expect(text).toMatch(/within any time limit and before the assignment closes/)
    expect(text).toMatch(/Only new attempts are stopped/)
    expect(text).not.toMatch(/Ask AI|sources|writing|may not be able/i)
    expect(unpublishConfirmText({ title: 'Lab 3', mode: 'code', inProgress: 1 })).toMatch(/1 student has an attempt in progress/)
    expect(unpublishConfirmText({ title: 'Lab 3', mode: 'code', inProgress: 0 })).not.toMatch(/in progress/)
  })
  it('picks the tooltip by mode and keeps the writing one', () => {
    expect(unpublishTooltip('code')).not.toMatch(/may not be able/)
    expect(unpublishTooltip('code')).toMatch(/already started can keep working and submit/)
    expect(unpublishTooltip('assignment')).toBe(UNPUBLISH_TOOLTIP)
    expect(unpublishTooltip(null)).toBe(UNPUBLISH_TOOLTIP)
  })
})

describe('item 3: the writing page sends a coding assignment to its own page', () => {
  it('follows the machine code, not the message', () => {
    const err = Object.assign(new Error('409 This is a coding assignment. Its attempts are on its own page.'), { status: 409, code: 'code_assignment' })
    expect(codeAssignmentRedirect(err, 'abc-1')).toBe('/instructor/code/abc-1')
    expect(codeAssignmentRedirect(Object.assign(new Error('409 x'), { code: 'other' }), 'abc-1')).toBeNull()
    expect(codeAssignmentRedirect(new Error('409 This is a coding assignment.'), 'abc-1')).toBeNull()
    expect(codeAssignmentRedirect(err, 'unassigned')).toBeNull()
    expect(codeAssignmentRedirect(err, undefined)).toBeNull()
  })
  it('the list redirects with replace before any empty state', () => {
    const page = readFileSync('src/pages/InstructorList.tsx', 'utf8')
    expect(page).toMatch(/codeAssignmentRedirect\(err, assignmentId\)[\s\S]{0,120}navigate\(codePage, \{ replace: true \}\)\s*\n\s*return/)
  })
})

describe('item 24: a closed, never-submitted draft', () => {
  it('shares the late-write grace with the server', () => {
    expect(LATE_WRITE_GRACE_MS).toBe(SERVER_GRACE)
  })
  const untimed = (lockOffsetMin: number | null) => ({ submittedAt: null, deadlineAt: null, assignmentLockAt: lockOffsetMin == null ? null : iso(lockOffsetMin) })
  it('is final and never "will change as they keep working" after close plus grace', () => {
    const s = attemptStatus(untimed(-16), null, NOW)
    expect(s.kind).toBe('closed_unsubmitted')
    expect(s.final).toBe(true)
    expect(s.detail).toMatch(/^Not submitted\. The assignment closed on .+; this is the last draft recorded\.$/)
    expect(s.detail).not.toMatch(/keep working/)
  })
  it('during the grace it is not final and says until when', () => {
    const s = attemptStatus(untimed(-5), null, NOW)
    expect(s.kind).toBe('in_progress')
    expect(s.final).toBe(false)
    expect(s.detail).toMatch(/closed on .+ can still arrive until/)
    expect(s.detail).not.toMatch(/keep working/)
  })
  it('before the close, and without a close time, it is live work', () => {
    expect(attemptStatus(untimed(30), null, NOW).detail).toMatch(/will change as they keep working/)
    expect(attemptStatus(untimed(null), null, NOW).kind).toBe('in_progress')
    expect(attemptStatus({ submittedAt: null, deadlineAt: null }, null, NOW).kind).toBe('in_progress')
    expect(attemptStatus({ submittedAt: null, assignmentLockAt: 'not a date' }, null, NOW).kind).toBe('in_progress')
  })
  it('a timed attempt past its deadline stays with the sweeper; a submission wins', () => {
    expect(attemptStatus({ submittedAt: null, deadlineAt: iso(-20), assignmentLockAt: iso(-20) }, null, NOW).kind).toBe('awaiting_seal')
    expect(attemptStatus({ submittedAt: iso(-30), deadlineAt: null, assignmentLockAt: iso(-60) }, { autoSubmitted: false }, NOW).kind).toBe('submitted')
  })
  it('the list chip uses the same rule', () => {
    expect(isClosedUnsubmitted(untimed(-16), NOW)).toBe(true)
    expect(unsubmittedChip(untimed(-16), NOW)).toMatchObject({ closed: true, label: 'not submitted · closed' })
    expect(unsubmittedChip(untimed(-14), NOW)).toMatchObject({ closed: false, label: 'in progress' })
    expect(unsubmittedChip({ submittedAt: null, lastSeenAt: iso(0) } as never, NOW).label).toBe('in progress')
  })
})

describe('item 29: a quiz handed in when time ran out', () => {
  it('says so in the report, and admits a last-second Submit reads the same', () => {
    const s = attemptStatus({ submittedAt: iso(-1), deadlineAt: iso(-1), timeUp: true }, { autoSubmitted: false }, NOW)
    expect(s.kind).toBe('time_up')
    expect(s.label).toBe('Handed in automatically when time ran out')
    expect(s.final).toBe(true)
    expect(s.detail).toMatch(/last few seconds looks the same/)
    expect(s.detail).not.toMatch(/The student submitted/)
  })
  it('sweeper seals keep their own wording', () => {
    expect(attemptStatus({ submittedAt: iso(-1), deadlineAt: iso(-2), timeUp: true }, { autoSubmitted: true }, NOW).kind).toBe('auto_submitted')
    expect(attemptStatus({ submittedAt: iso(-1), deadlineAt: iso(-2), timeUp: true }, { autoSubmitted: true, replayMismatch: true }, NOW).kind).toBe('auto_submitted_incomplete')
    expect(attemptStatus({ submittedAt: iso(-1), deadlineAt: iso(5) }, { autoSubmitted: false }, NOW).kind).toBe('submitted')
  })
  it('the roster chip', () => {
    expect(sealedChip({ autoSubmitted: false, timeUp: true })).toMatchObject({ tone: 'time', label: 'time ran out' })
    expect(sealedChip({ autoSubmitted: false, timeUp: true }).title).toContain(TIME_UP_LABEL)
    expect(sealedChip({ autoSubmitted: true, timeUp: true }).tone).toBe('auto')
    expect(sealedChip({ autoSubmitted: false }).tone).toBe('submitted')
  })
})

describe('item 21: first-run copy names coding assignments', () => {
  it('the empty list and the accounts page', () => {
    expect(EMPTY_LIST_NOTE).toMatch(/“New quiz” or “New coding assignment”/)
    const page = readFileSync('src/pages/InstructorAccounts.tsx', 'utf8')
    expect(page).toMatch(/creates quizzes and coding assignments/)
    expect(page).toMatch(/>Assignments<\/th>/)
    expect(page).not.toMatch(/>Quizzes<\/th>/)
    // The example address in the form is a neutral one, not a real person or institution.
    expect(page).toMatch(/placeholder="name@school\.edu"/)
    expect(page).not.toMatch(/@asu\.edu/)
  })
})

describe('item 37: the new-quiz dialog', () => {
  it('keeps Tab inside, wrapping at both ends and pulling focus back in', () => {
    const [a, b, c] = ['a', 'b', 'c']
    expect(trapTabTarget([a, b, c], c, true, false)).toBe(a)
    expect(trapTabTarget([a, b, c], a, true, true)).toBe(c)
    expect(trapTabTarget([a, b, c], b, true, false)).toBeNull()
    expect(trapTabTarget([a, b, c], 'outside', false, false)).toBe(a)
    expect(trapTabTarget([a, b, c], null, false, true)).toBe(c)
    expect(trapTabTarget<string>([], null, false, false)).toBeNull()
  })
  it('names the dialog by its heading and labels every question and remove button', () => {
    const html = renderToStaticMarkup(createElement(QuizCreateDialog, { onClose: () => {}, onCreated: () => {} }))
    const labelledby = /role="dialog" aria-modal="true" aria-labelledby="([^"]+)"/.exec(html)?.[1]
    expect(labelledby).toBeTruthy()
    expect(html).toContain(`<h2 id="${labelledby}"`)
    expect(html).toMatch(/<textarea[^>]*aria-label="Question 1"/)
    expect(html).toMatch(/<textarea[^>]*aria-label="Question 2"/)
    expect(html).toContain('aria-label="Remove question 1"')
    expect(html).toContain('aria-label="Remove question 2"')
  })
})
