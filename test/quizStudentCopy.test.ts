/** Quiz student copy and entry decisions from the batch-4 audit:
 *   - the done screen no longer warns an honest student whose answers are all
 *     in (quizCopyAfterSeal), and no longer sends everyone to Canvas
 *   - the name screen states the time a late starter really has
 *   - the waiting screen names the day when it is not today
 *   - a closed quiz with a remembered name but no attempt is just closed
 *   - the Continue screen describes the attempt as it is
 *   - the submit dialog is keyboard and screen-reader usable
 *   - on phones Ask AI does not cover the countdown
 *   - new quizzes are not blind, and Ask AI starts Off without a provider */
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import {
  quizConfirmCopy, quizCopyAfterSeal, quizLoadPhase, quizStartRefusedPhase, quizTimeCopy,
  quizWaitingCopy, quizWhen, sameDocContent,
} from '../src/lib/studentUx'
import { QuizCreateDialog, askAiAvailability } from '../src/components/QuizCreateDialog'

const quizSrc = readFileSync('src/pages/Quiz.tsx', 'utf8')

describe('done screen after a seal the page did not see succeed (item 2)', () => {
  const doc = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hi' }] }] }
  const local = JSON.stringify(doc)
  const reordered = { content: [{ content: [{ text: 'hi', type: 'text' }], type: 'paragraph' }], type: 'doc' }

  it('compares documents ignoring key order (jsonb), but not content', () => {
    expect(sameDocContent(doc, reordered)).toBe(true)
    expect(sameDocContent(doc, { ...doc, content: [] })).toBe(false)
    expect(sameDocContent([1, 2], [2, 1])).toBe(false)
    expect(sameDocContent({ a: 1 }, { a: 1, b: undefined })).toBe(false)
    expect(sameDocContent(null, {})).toBe(false)
  })

  it('a sealed answer equal to the local copy is an ordinary finish', () => {
    for (const drained of [true, false]) expect(quizCopyAfterSeal({ local, sealed: reordered, drained })).toBeNull()
  })

  it('a real difference keeps the local copy, drained or not', () => {
    for (const drained of [true, false]) {
      expect(quizCopyAfterSeal({ local, sealed: { type: 'doc', content: [] }, drained })).toBe(local)
    }
  })

  it('an unreadable sealed answer keeps the copy unless the drain already delivered everything', () => {
    expect(quizCopyAfterSeal({ local, sealed: undefined, drained: false })).toBe(local)
    expect(quizCopyAfterSeal({ local, sealed: undefined, drained: true })).toBeNull()
  })

  it('no local copy: a warning without a download, unless drained', () => {
    expect(quizCopyAfterSeal({ local: null, sealed: reordered, drained: false })).toBe('')
    expect(quizCopyAfterSeal({ local: null, sealed: undefined, drained: true })).toBeNull()
  })

  it('an unparsable local copy is kept as it is', () => {
    expect(quizCopyAfterSeal({ local: '{oops', sealed: reordered, drained: false })).toBe('{oops')
  })

  it('the warning says what to do with the copy on screen and names the quiz in the file', () => {
    expect(quizSrc).not.toMatch(/Keep the downloaded answer/)
    expect(quizSrc).toMatch(/Download the copy below and contact your instructor\./)
    expect(quizSrc).toMatch(/<RecoveryDownloads raw=\{recoveryCopy\} title=\{title \|\| 'quiz'\}/)
    expect(quizSrc).toMatch(/<DoneScreen sessionId=\{session\.id\} recoveryCopy=\{doneRecovery\} title=\{quiz\?\.title\}\s/)
  })
})

describe('done screen does not assume Canvas (item 49)', () => {
  it('offers the file without saying it must be uploaded to Canvas', () => {
    expect(quizSrc).not.toMatch(/upload it to the Canvas assignment/)
    expect(quizSrc).not.toMatch(/after uploading/)
    expect(quizSrc).toMatch(/If your instructor asked you to hand in a file as well \(in Canvas, for example\), download it here\./)
    expect(quizSrc).toMatch(/You can close this tab\./)
  })
})

describe('name screen time line (item 3)', () => {
  const now = Date.parse('2026-11-19T15:10:00Z')
  const when = (iso: string) => `at <${iso}>`
  it('a quiz with time to spare promises the full limit', () => {
    expect(quizTimeCopy({ timeLimitMin: 30, lockAt: null, now })).toBe('You will have 30 minutes once you begin.')
    expect(quizTimeCopy({ timeLimitMin: 30, lockAt: '2026-11-19T16:00:00Z', now, formatWhen: when })).toBe('You will have 30 minutes once you begin.')
    expect(quizTimeCopy({ timeLimitMin: 1, lockAt: null, now })).toBe('You will have 1 minute once you begin.')
  })
  it('a late starter is told the window closes first, rounded down', () => {
    const t = quizTimeCopy({ timeLimitMin: 30, lockAt: '2026-11-19T15:15:30Z', now, formatWhen: when })
    expect(t).toBe('This quiz closes at <2026-11-19T15:15:30Z>, so you will have about 5 minutes once you begin, not the full 30.')
    expect(quizTimeCopy({ timeLimitMin: 30, lockAt: '2026-11-19T15:11:00Z', now, formatWhen: when })).toMatch(/about 1 minute once/)
    expect(quizTimeCopy({ timeLimitMin: 30, lockAt: '2026-11-19T15:10:40Z', now, formatWhen: when })).toMatch(/less than a minute/)
  })
  it('an untimed quiz with a close time says when it closes; with neither, nothing', () => {
    expect(quizTimeCopy({ timeLimitMin: null, lockAt: '2026-11-19T16:00:00Z', now, formatWhen: when })).toBe('This quiz closes at <2026-11-19T16:00:00Z>.')
    expect(quizTimeCopy({ timeLimitMin: null, lockAt: null, now })).toBeNull()
  })
  it('Quiz.tsx shows the helper on the name screen with the server-corrected clock', () => {
    expect(quizSrc).toMatch(/quizTimeCopy\(\{ timeLimitMin: quiz\.timeLimitMin, lockAt: quiz\.lockAt, now: Date\.now\(\) \+ clockOffset \}\)/)
    expect(quizSrc).not.toMatch(/You will have \{quiz\.timeLimitMin\} minutes/)
  })
})

describe('dates on the waiting screen (item 3)', () => {
  it('today is a bare time; another day names the day', () => {
    const at = new Date(2026, 10, 19, 15, 4)
    const sameDay = new Date(2026, 10, 19, 9, 0).getTime()
    const dayBefore = new Date(2026, 10, 18, 15, 0).getTime()
    expect(quizWhen(at.toISOString(), sameDay)).toMatch(/^at /)
    const other = quizWhen(at.toISOString(), dayBefore)
    // The product's one form (src/lib/dateFormat.ts): weekday, month, day, 12-hour time.
    expect(other).toBe('on Thu, Nov 19, 3:04 PM')
  })
  it('the waiting copy uses it when no formatter is injected', () => {
    const at = new Date(2026, 10, 20, 15, 4).toISOString()
    const c = quizWaitingCopy({ unlockAt: at, inProgress: false, timed: true, now: new Date(2026, 10, 19, 15, 0).getTime() })
    expect(c).toMatch(/^Opens on Fri, Nov 20, 3:04 PM\. Keep this page open/)
    const mid = quizWaitingCopy({ unlockAt: at, inProgress: true, timed: true, now: new Date(2026, 10, 19, 15, 0).getTime() })
    expect(mid).toMatch(/It opens again on Fri, Nov 20, 3:04 PM/)
  })
})

describe('closed quiz with a remembered name (item 6)', () => {
  const base = { state: 'closed' as const, resumable: false, userName: 'Ana Lee', current: 'loading' as const, resumeRefused: false }
  it('no attempt to open: the closed screen, not Continue into a Begin that fails', () => {
    expect(quizLoadPhase({ ...base, attemptAccess: null })).toBe('closed')
  })
  it('a submitted or recoverable attempt still gets Continue', () => {
    expect(quizLoadPhase({ ...base, attemptAccess: 'sealed' })).toBe('confirm')
    expect(quizLoadPhase({ ...base, attemptAccess: 'recovery', resumable: true })).toBe('confirm')
  })
  it('an older server that does not say keeps today’s Continue', () => {
    expect(quizLoadPhase(base)).toBe('confirm')
  })
  it('a start refused because the quiz is closed shows the closed screen', () => {
    expect(quizStartRefusedPhase('closed', '403 this quiz is closed.')).toBe('closed')
    // Closed between the load and Begin: the server's code says so.
    expect(quizStartRefusedPhase('open', '403 this quiz is closed.', 'closed')).toBe('closed')
    // A dropped request on a closed quiz retries Continue, not a name form.
    expect(quizStartRefusedPhase('closed', 'timed out')).toBe('confirm')
    // Unchanged elsewhere.
    expect(quizStartRefusedPhase('unpublished', '403 x', 'unpublished')).toBe('waiting')
    expect(quizStartRefusedPhase('open', '400 please enter your name')).toBe('name')
  })
  it('Quiz.tsx reads attemptAccess from the quiz response and passes the server code', () => {
    expect(quizSrc).toMatch(/attemptAccess: access \}\)\)/)
    expect(quizSrc).toMatch(/quizStartRefusedPhase\(quiz\?\.state, msg, typeof code === 'string' \? code : undefined\)/)
  })
})

describe('Continue screen copy (item 55)', () => {
  it('an attempt in progress is never called submitted', () => {
    expect(quizConfirmCopy('resume')).not.toMatch(/submitted/)
    expect(quizConfirmCopy('resume')).toMatch(/still in progress/)
    expect(quizConfirmCopy('recovery')).not.toMatch(/continue where you left off/i)
    // A sweeper seal at time-up is not the student's Submit: no "you submitted".
    expect(quizConfirmCopy('sealed')).toBe('This quiz has been handed in. Open it to download your answers.')
    expect(quizConfirmCopy('sealed')).not.toMatch(/you (already )?submitted/i)
    expect(quizConfirmCopy(undefined)).toBe('Open your existing attempt or download your submitted answers.')
    expect(quizSrc).toMatch(/\{quizConfirmCopy\(attemptAccess\)\}/)
  })
})

describe('submit dialog (item 7)', () => {
  const from = quizSrc.indexOf('function QuizSubmitDialog(')
  const dialog = quizSrc.slice(from, quizSrc.indexOf('\n}\n', from))
  it('is named and described, starts on Keep writing, closes on Escape and returns focus', () => {
    expect(dialog).toMatch(/role="dialog"/)
    expect(dialog).toMatch(/aria-labelledby=\{titleId\}/)
    expect(dialog).toMatch(/<h2 id=\{titleId\}[^>]*>Submit your answers\?<\/h2>/)
    expect(dialog).toMatch(/aria-describedby=\{bodyId\}/)
    expect(dialog).toMatch(/cancelRef\.current\?\.focus\(\)\n\s*return \(\) => previous\?\.focus\?\.\(\)/)
    expect(dialog).toMatch(/e\.key === 'Escape'[\s\S]*onCancel\(\)/)
    expect(dialog).toMatch(/ref=\{cancelRef\}[\s\S]*Keep writing/)
  })
  it('never shows over a submission already under way', () => {
    expect(quizSrc).toMatch(/confirming && !submitting && !pendingSubmission && \(\s*<QuizSubmitDialog/)
    expect(quizSrc).toMatch(/if \(submitting \|\| pendingSubmission\) setConfirming\(false\)/)
  })
})

describe('Not me on a closed quiz (item 6)', () => {
  it('goes to the closed screen, not to a Begin form that cannot start', () => {
    expect(quizSrc).toMatch(/setPhase\(quiz\.state === 'closed' \? 'closed' : 'name'\)/)
  })
})

describe('Ask AI on a phone keeps the countdown in view (item 5)', () => {
  it('the row under the header is the containing block of the phone panel', () => {
    expect(quizSrc).toMatch(/<div className="flex min-h-0 flex-1 max-md:\[transform:translateZ\(0\)\]">/)
  })
})

describe('new quiz dialog (items 48, 54)', () => {
  const html = renderToStaticMarkup(createElement(QuizCreateDialog, { onClose: () => undefined, onCreated: () => undefined }))
  it('blind mode is not pre-ticked and says what it hides', () => {
    const box = /<input type="checkbox"[^>]*>(?=<span[^>]*><span[^>]*>Blind mode)/.exec(html)
    expect(box).not.toBeNull()
    expect(box![0]).not.toMatch(/checked/)
    expect(html.replace(/<[^>]+>/g, ' ')).toMatch(/outside AI provider/)
  })
  it('reads provider availability from /me, and keeps the default when the server does not say', async () => {
    expect(await askAiAvailability(async () => ({ askAiAvailable: false }))).toBe(false)
    expect(await askAiAvailability(async () => ({ askAiAvailable: true }))).toBe(true)
    expect(await askAiAvailability(async () => ({ user: null }))).toBeUndefined()
    expect(await askAiAvailability(async () => { throw new Error('500') })).toBeUndefined()
  })
})
