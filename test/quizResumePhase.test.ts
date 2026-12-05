/**
 * Quiz.tsx load(): a student who reloads mid-quiz while the instructor has
 * unpublished it (or moved the open time later) has an attempt in progress.
 * Before: load() sent every 'unpublished' / 'locked_until' quiz to the
 * waiting screen ("Not open yet") before it looked at `resumable`, so the
 * student was locked out of their own attempt while the clock kept running.
 */
import { describe, expect, it } from 'vitest'
import { quizLoadPhase, quizStartRefusedPhase, quizWaitingCopy } from '../src/lib/studentUx'

describe('quiz reload while the quiz is not open', () => {
  it('offers to continue an attempt in progress instead of the waiting screen', () => {
    for (const state of ['unpublished', 'locked_until'] as const) {
      expect(quizLoadPhase({ state, resumable: true, userName: 'Ada', current: 'loading', resumeRefused: false })).toBe('confirm')
      // The waiting room's poll also flips to Continue.
      expect(quizLoadPhase({ state, resumable: true, userName: 'Ada', current: 'waiting', resumeRefused: false })).toBe('confirm')
    }
  })

  it('a student with no attempt still waits', () => {
    expect(quizLoadPhase({ state: 'unpublished', resumable: false, userName: 'Ada', current: 'loading', resumeRefused: false })).toBe('waiting')
    expect(quizLoadPhase({ state: 'locked_until', resumable: true, userName: null, current: 'loading', resumeRefused: false })).toBe('waiting')
  })

  it('once the server refused the resume, the poll does not bounce back to Continue until the quiz opens', () => {
    expect(quizLoadPhase({ state: 'unpublished', resumable: true, userName: 'Ada', current: 'waiting', resumeRefused: true })).toBe('waiting')
    expect(quizLoadPhase({ state: 'open', resumable: true, userName: 'Ada', current: 'waiting', resumeRefused: true })).toBe('confirm')
  })

  it('a refused /start (403) while not open goes back to waiting (with its poll), not to the name form', () => {
    expect(quizStartRefusedPhase('unpublished', '403 this quiz is not open right now.')).toBe('waiting')
    expect(quizStartRefusedPhase('locked_until', '403 this quiz has not opened yet.')).toBe('waiting')
    expect(quizStartRefusedPhase('open', '403 this quiz is closed.')).toBe('name')
    expect(quizStartRefusedPhase(undefined, '403 x')).toBe('name')
  })

  it('a timeout, 5xx or 429 while not open is NOT a refusal: back to Continue to retry, never parked on waiting', () => {
    for (const msg of ['timed out', '500 Internal Server Error', '429 Too many requests', 'Failed to fetch', 'Could not load the attempt questions. Please retry.']) {
      expect(quizStartRefusedPhase('unpublished', msg)).toBe('confirm')
      expect(quizStartRefusedPhase('locked_until', msg)).toBe('confirm')
    }
    expect(quizStartRefusedPhase('open', '500 x')).toBe('name')
  })

  it('keeps the existing open / closed behaviour', () => {
    expect(quizLoadPhase({ state: 'open', resumable: true, userName: 'Ada', current: 'loading', resumeRefused: false })).toBe('confirm')
    expect(quizLoadPhase({ state: 'open', resumable: false, userName: null, current: 'retry', resumeRefused: false })).toBe('name')
    expect(quizLoadPhase({ state: 'open', resumable: false, userName: null, current: 'name', resumeRefused: false })).toBe('name')
    expect(quizLoadPhase({ state: 'closed', resumable: false, userName: 'Ada', current: 'loading', resumeRefused: false })).toBe('confirm')
    expect(quizLoadPhase({ state: 'closed', resumable: false, userName: null, current: 'loading', resumeRefused: false })).toBe('closed')
  })

  it('the waiting screen tells a student with an attempt that their work is kept and the clock runs', () => {
    expect(quizWaitingCopy({ unlockAt: null, inProgress: false, timed: true })).toBe('Not open yet. Keep this page open.')
    const mid = quizWaitingCopy({ unlockAt: null, inProgress: true, timed: true })
    expect(mid).toMatch(/work so far is kept/)
    expect(mid).toMatch(/time limit keeps running/)
    expect(mid).not.toMatch(/start by itself/)
    // No clock to warn about on an untimed quiz.
    expect(quizWaitingCopy({ unlockAt: null, inProgress: true, timed: false })).not.toMatch(/time limit/)
    const at = quizWaitingCopy({ unlockAt: '2026-11-17T15:00:00Z', inProgress: true, timed: false, formatTime: () => '3:00 PM' })
    expect(at).toMatch(/opens again at 3:00 PM/)
  })
})

describe('standalone Sign out uses the codeSignIn flag', async () => {
  const { signedOutDestination } = await import('../src/components/RoleSwitcher')
  it('goes home when the server says code sign-in is off, else to the code form', async () => {
    expect(await signedOutDestination(async () => ({ codeSignIn: false }))).toBe('/')
    expect(await signedOutDestination(async () => ({ codeSignIn: true }))).toBe('/api/auth/admin-login')
    // Older server (no flag), an error, or no answer: unchanged destination.
    expect(await signedOutDestination(async () => ({}))).toBe('/api/auth/admin-login')
    expect(await signedOutDestination(async () => { throw new Error('500') })).toBe('/api/auth/admin-login')
    expect(await signedOutDestination(() => new Promise(() => {}), 10)).toBe('/api/auth/admin-login')
  })
})
