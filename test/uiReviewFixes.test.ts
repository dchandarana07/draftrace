/**
 * UI findings from the polish-batch-1 adversarial review: copy that promised
 * more than the code does, stale or ambiguous controls, and the forced
 * incomplete-replay seal that instructors could not see.
 */
import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  AUTO_SEAL_INCOMPLETE_LABEL,
  UNPUBLISH_TOOLTIP,
  attemptStatus,
  detectCodeSignIn,
  isIncompleteAutoSeal,
  sealedChip,
  signedOutCopy,
  unpublishConfirmText,
} from '../src/lib/instructorUi'
import { assignmentButtonLabel, quizWordCount, sealedAttemptAction } from '../src/lib/studentUx'
import { SubmitConfirmDialog } from '../src/editor/SubmitConfirmDialog'

describe('Unpublish confirmation tells the truth about reloads', () => {
  it('does not promise a quiz student who reloads can still submit', () => {
    const text = unpublishConfirmText({ title: 'Quiz 1', mode: 'quiz', inProgress: 20 })
    expect(text).not.toMatch(/they can still submit/)
    expect(text).toMatch(/as long as their page stays open/)
    // The server now resumes an attempt already under way while unpublished
    // (quizAttemptAccess), so a reload no longer strands the student.
    expect(text).not.toMatch(/waiting screen|cannot continue/)
    expect(text).toMatch(/reloads can continue their attempt and submit within their own time limit/)
    expect(text).toMatch(/clock keeps running/)
    expect(text).toMatch(/20 students are still working/)
  })
  it('hedges for writing assignments and says nothing extra with no one in progress', () => {
    expect(unpublishConfirmText({ title: 'Essay', mode: null, inProgress: 1 })).toMatch(/1 student is still working.*may not be able to get back in/)
    expect(unpublishConfirmText({ title: 'Essay', inProgress: 0 })).toBe(
      'Unpublish “Essay”? Students will not be able to start until you publish it again.',
    )
  })
  it('tooltip no longer reassures without the reload caveat', () => {
    expect(UNPUBLISH_TOOLTIP).toMatch(/reloads may not be able to continue/)
  })
})

describe('signed-out notice on a Canvas-only deployment', () => {
  it('hides the code button unless code sign-in is confirmed on', () => {
    const off = signedOutCopy(false)
    expect(off.codeButton).toBe(false)
    expect(off.main).toMatch(/Open DraftTrace from your Canvas course to sign in/)
    expect(off.main).not.toMatch(/sign-in code/)
    // Unknown: no button, and no claim about which path this server has.
    const unknown = signedOutCopy(null)
    expect(unknown.codeButton).toBe(false)
    expect(unknown.main).toMatch(/Canvas course, or from the sign-in link/)
    const on = signedOutCopy(true)
    expect(on.codeButton).toBe(true)
    expect(on.main).toMatch(/sign-in code/)
  })
  it('does not tell someone who may never have signed in that their sign-in expired', () => {
    for (const c of [true, false, null] as const) expect(signedOutCopy(c).main).not.toMatch(/may have expired|your sign-in has expired/i)
    expect(signedOutCopy(null).main).toMatch(/If you were signed in before, that sign-in has ended\./)
  })
  it('uses the /me flag when the server reports it, without probing', async () => {
    const f = vi.fn()
    expect(await detectCodeSignIn(f as unknown as typeof fetch, async () => ({ codeSignIn: false }))).toBe(false)
    expect(await detectCodeSignIn(f as unknown as typeof fetch, async () => ({ codeSignIn: true }))).toBe(true)
    expect(f).not.toHaveBeenCalled()
  })
  it('falls back to probing the form: 404 means off, 200 means on, anything else is unknown', async () => {
    const me = async () => ({})
    const probe = (status: number) => vi.fn(async () => new Response('x', { status }))
    const off = probe(404)
    expect(await detectCodeSignIn(off as unknown as typeof fetch, me)).toBe(false)
    expect(off).toHaveBeenCalledWith('/api/auth/admin-login', expect.objectContaining({ method: 'GET' }))
    expect(await detectCodeSignIn(probe(200) as unknown as typeof fetch, me)).toBe(true)
    const boom = vi.fn(async () => { throw new TypeError('Failed to fetch') })
    expect(await detectCodeSignIn(boom as unknown as typeof fetch, async () => { throw new Error('500') })).toBeNull()
    expect(await detectCodeSignIn(probe(502) as unknown as typeof fetch, me)).toBeNull()
  })
})

describe('assignment card after a failed open refreshes to Closed or Opens', () => {
  it('never shows "Try again" on a button that cannot be pressed', () => {
    expect(assignmentButtonLabel({ opening: false, failed: true, clickable: false, actionLabel: 'Closed' })).toBe('Closed')
    expect(assignmentButtonLabel({ opening: false, failed: true, clickable: false, actionLabel: 'Opens Nov 20, 9:00 AM' })).toBe('Opens Nov 20, 9:00 AM')
  })
  it('still offers a retry while the card is actionable', () => {
    expect(assignmentButtonLabel({ opening: false, failed: true, clickable: true, actionLabel: 'Continue writing' })).toBe('Try again')
    expect(assignmentButtonLabel({ opening: true, failed: true, clickable: true, actionLabel: 'Continue writing' })).toBe('Opening…')
    expect(assignmentButtonLabel({ opening: false, failed: false, clickable: true, actionLabel: 'Start writing' })).toBe('Start writing')
  })
})

describe('sealed banner: continue an open attempt instead of promising a blank page', () => {
  const t = (sessionId: string, attempt: number, submitted: boolean) => ({
    sessionId, attempt, submittedAt: submitted ? '2026-11-01T00:00:00Z' : null,
  })
  it('offers "Continue attempt 2" when attempt 2 is still open', () => {
    expect(sealedAttemptAction([t('s1', 1, true), t('s2', 2, false)], 's1')).toEqual({ kind: 'continue', attempt: 2 })
  })
  it('numbers the next attempt from all attempts, not the one being viewed', () => {
    expect(sealedAttemptAction([t('s1', 1, true), t('s2', 2, true)], 's1')).toEqual({ kind: 'start', attempt: 3 })
  })
  it('ignores the viewed attempt when a stale list still shows it unsubmitted', () => {
    expect(sealedAttemptAction([t('s1', 1, false)], 's1')).toEqual({ kind: 'start', attempt: 2 })
  })
})

describe('quiz word total on phones', () => {
  it('stays visible in compact form when there is a word target', () => {
    expect(quizWordCount(212, 300)).toEqual({ showOnPhone: true, short: '212/300', long: '212 words', spoken: '212 words of about 300' })
    expect(quizWordCount(1, 300).long).toBe('1 word')
  })
  it('may hide on phones when there is no target', () => {
    expect(quizWordCount(212, null).showOnPhone).toBe(false)
    expect(quizWordCount(212, undefined).showOnPhone).toBe(false)
  })
})

describe('submit dialog buttons have distinct accessible names', () => {
  it('error state: the header X is "Close dialog", the footer button is "Close"', () => {
    const html = renderToStaticMarkup(
      createElement(SubmitConfirmDialog, { state: { status: 'error', error: 'offline' }, onClose: () => {} }),
    )
    expect(html).toContain('Submission failed')
    expect(html).toContain('aria-label="Close dialog"')
    expect(html.match(/aria-label="Close"/g)).toBeNull()
    // Exactly one button whose accessible name is exactly "Close" (its text).
    const exactClose = [...html.matchAll(/<button([^>]*)>([\s\S]*?)<\/button>/g)].filter(([, attrs, body]) => {
      const label = /aria-label="([^"]*)"/.exec(attrs)?.[1]
      const name = label ?? body.replace(/<[^>]+>/g, '').trim()
      return name === 'Close'
    })
    expect(exactClose).toHaveLength(1)
  })
})

describe('forced seal from an incomplete replay is visible to instructors', () => {
  const session = { submittedAt: '2026-11-10T12:00:00Z', deadlineAt: '2026-11-10T11:55:00Z' }
  it('gets its own attempt status instead of a normal auto-submit', () => {
    const s = attemptStatus(session, { autoSubmitted: true, replayMismatch: true })
    expect(s.kind).toBe('auto_submitted_incomplete')
    expect(s.label).toBe(AUTO_SEAL_INCOMPLETE_LABEL)
    expect(s.detail).toMatch(/could not be replayed/)
    expect(s.detail).toMatch(/This alone is not evidence about the student/)
    expect(s.final).toBe(true)
    expect(s.tone).toBe('watch')
  })
  it('keeps the plain auto-submit status when the replay was complete or the field is absent', () => {
    expect(attemptStatus(session, { autoSubmitted: true, replayMismatch: null }).kind).toBe('auto_submitted')
    expect(attemptStatus(session, { autoSubmitted: true }).kind).toBe('auto_submitted')
  })
  it('does not apply to a student-pressed submission whose replay differs', () => {
    expect(isIncompleteAutoSeal({ autoSubmitted: false, replayMismatch: true })).toBe(false)
    expect(attemptStatus(session, { autoSubmitted: false, replayMismatch: true }).kind).toBe('submitted')
  })
  it('marks the roster row', () => {
    expect(sealedChip({ autoSubmitted: true, replayMismatch: true })).toMatchObject({ tone: 'incomplete', label: 'auto-sealed · incomplete' })
    expect(sealedChip({ autoSubmitted: true })).toMatchObject({ tone: 'auto', label: 'auto-sealed' })
    expect(sealedChip({ autoSubmitted: null })).toMatchObject({ tone: 'submitted', label: 'submitted' })
  })
})
