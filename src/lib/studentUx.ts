/**
 * Small pure helpers behind the student-facing failure states: telling a dead
 * link from a dropped request, pacing screen-reader timer announcements, and
 * turning raw errors into something a student can act on.
 */
import { AI_MATCH_MIN_CHARS } from './aiTextMatch'
import { LATE_WRITE_GRACE_MS } from './instructorUi'
import { clock, when as whenAt } from './dateFormat'
import { TIME_UP_SKEW_MS } from './timeUpSkew'

/** `api` throws `"<status> <detail>"`. Only an explicit 404/410 means the link
 *  itself is wrong; a timeout, an offline browser, a 429 or a 5xx is a
 *  transient failure the student should be able to retry. */
export function isInvalidLinkError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err ?? '')
  return /^(404|410)\b/.test(message)
}

const TIMER_MILESTONES_MS = [10 * 60_000, 5 * 60_000, 2 * 60_000, 60_000, 30_000, 10_000]

function spoken(ms: number): string {
  if (ms >= 60_000) {
    const m = Math.round(ms / 60_000)
    return `${m} ${m === 1 ? 'minute' : 'minutes'} remaining`
  }
  return `${Math.round(ms / 1000)} seconds remaining`
}

/** What a screen reader should hear as the countdown moves from `prevMs` to
 *  `nowMs`: one announcement when the timer first appears, one per milestone
 *  crossed, and one at zero — never one per second. Null = say nothing. */
export function timerAnnouncement(prevMs: number | null, nowMs: number): string | null {
  if (nowMs <= 0) return prevMs === null || prevMs > 0 ? 'Time is up.' : null
  if (prevMs === null) {
    return nowMs >= 60_000
      ? spoken(Math.ceil(nowMs / 60_000) * 60_000)
      : spoken(Math.ceil(nowMs / 1000) * 1000)
  }
  // The smallest milestone crossed since the last tick (a throttled tab can
  // skip several; announce only the one that is true now).
  let crossed: number | null = null
  for (const m of TIMER_MILESTONES_MS) if (prevMs > m && nowMs <= m) crossed = m
  return crossed === null ? null : spoken(crossed)
}

/** A sign-in failure in words a student can act on (the raw text is
 *  `"500 Internal Server Error"` or a browser fetch message). */
export function describeAuthError(raw: string, online = true): string {
  if (!online || /failed to fetch|networkerror|load failed|timed? ?out/i.test(raw)) {
    return 'We could not reach DraftTrace. Check your internet connection, then try again.'
  }
  if (/^(401|403)\b/.test(raw)) {
    return 'Your sign-in has expired. Open DraftTrace again from your course page.'
  }
  if (/^429\b/.test(raw)) return 'Too many requests right now. Wait a moment, then try again.'
  return 'DraftTrace could not sign you in right now. This is usually temporary — try again in a moment.'
}

/** A 429: the server asked this page to slow down (a limit on reloads or
 *  requests, not a connection problem). Its own words, without the status,
 *  and how long to wait before trying again by itself: what the response
 *  said (Retry-After / RateLimit-Reset), else 30 s, kept between 2 s and
 *  2 min. Null for any other failure. */
export function serverAskedToWait(err: unknown): { said: string; retryMs: number } | null {
  const e = err as { status?: unknown; message?: unknown; retryAfterMs?: unknown } | null
  const message = typeof e?.message === 'string' ? e.message : ''
  if (e?.status !== 429 && !/^429\b/.test(message)) return null
  const said = withoutStatus(message).trim() || 'Too many requests right now.'
  const hinted = typeof e?.retryAfterMs === 'number' && Number.isFinite(e.retryAfterMs) ? e.retryAfterMs : 30_000
  return { said, retryMs: Math.min(120_000, Math.max(2_000, hinted)) }
}

/** What the student reads while the page waits out a 429 (serverAskedToWait). */
export function serverWaitCopy(wait: { said: string; retryMs: number }, what = 'Writing continues'): string {
  const s = Math.ceil(wait.retryMs / 1000)
  const said = /[.!?]$/.test(wait.said) ? wait.said : `${wait.said}.`
  return `The server is limiting requests from this page: “${said}” ${what} here by itself in about ${s} seconds.`
}

/** Strip the leading status code `api` puts on error messages. */
export function withoutStatus(message: string): string {
  return message.replace(/^\d{3}\s*/, '')
}

/** A readable, filesystem-safe download name from a document title. */
export function downloadName(title: string | undefined, suffix: string, extension: string): string {
  const base = (title ?? '')
    .normalize('NFKD')
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .slice(0, 60)
    .replace(/-+$/, '')
  return `${base || 'document'}-${suffix}.${extension}`
}

/** Hand the browser a text file to save. */
export function downloadTextFile(filename: string, text: string, type = 'text/plain;charset=utf-8'): void {
  const url = URL.createObjectURL(new Blob([text], { type }))
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/** The quiz header's total word count. When the instructor set a word target
 *  the page tells the student to "aim for about N words in total", so the
 *  total has to be visible at every width (compact `212/300` on phones).
 *  Without a target the count may hide on narrow screens to save room. */
export function quizWordCount(
  words: number,
  target: number | null | undefined,
): { showOnPhone: boolean; short: string; long: string; spoken: string } {
  const unit = words === 1 ? 'word' : 'words'
  const long = `${words} ${unit}`
  if (target == null) return { showOnPhone: false, short: long, long, spoken: long }
  return {
    showOnPhone: true,
    short: `${words}/${target}`,
    long,
    spoken: `${words} ${unit} of about ${target}`,
  }
}

/** The label on an assignment card's action button. "Try again" is offered
 *  only while the button can actually be pressed: after a failed open the
 *  list refetches, and a card that became Closed or Opens-later must show
 *  that state, not a disabled retry. */
export function assignmentButtonLabel(o: {
  opening: boolean
  failed: boolean
  clickable: boolean
  actionLabel: string
}): string {
  if (o.opening) return 'Opening…'
  if (o.failed && o.clickable) return 'Try again'
  return o.actionLabel
}

export type AttemptSummary = { sessionId: string; attempt: number; submittedAt: string | null }

/** What the sealed-attempt banner may offer. The server reuses an existing
 *  unsubmitted attempt instead of creating a new one, so when one exists the
 *  banner must say "Continue attempt N" (no blank-page promise). Otherwise
 *  the next attempt number counts every attempt, not the one being viewed. */
export function sealedAttemptAction(
  attempts: AttemptSummary[],
  viewingSessionId: string | null | undefined,
): { kind: 'continue' | 'start'; attempt: number } {
  // The attempt on screen is sealed; a stale list may not show that yet.
  const open = attempts
    .filter((t) => !t.submittedAt && t.sessionId !== viewingSessionId)
    .sort((a, b) => b.attempt - a.attempt)[0]
  if (open) return { kind: 'continue', attempt: open.attempt }
  const highest = attempts.reduce((m, t) => Math.max(m, t.attempt), 0)
  return { kind: 'start', attempt: Math.max(highest, attempts.length) + 1 }
}

// ── Quiz entry phases ──────────────────────────────────────────────────────

export type QuizPhase = 'loading' | 'retry' | 'resuming' | 'confirm' | 'error' | 'closed' | 'waiting' | 'name' | 'writing' | 'done'
type QuizState = 'open' | 'locked_until' | 'closed' | 'unpublished'
/** What /start would do with this browser's attempt (GET /api/quiz/:token
 *  `attemptAccess`): null = no attempt it would hand back. `undefined` means
 *  the server did not say (an older server), so callers keep the old rules. */
export type QuizAttemptAccess = 'sealed' | 'resume' | 'recovery' | null

/** Where Quiz.tsx load() goes. A student with an attempt in progress
 *  (`resumable` + a known name) is offered Continue even while the quiz is
 *  unpublished or not yet (re)opened: the server may let the attempt resume,
 *  and the waiting screen alone locked an honest student out of their own
 *  work while the clock ran. If the server refused that resume
 *  (`resumeRefused`), the waiting-room poll stays on waiting until the quiz
 *  opens or closes, instead of bouncing to Continue every 10 seconds.
 *  A closed quiz offers Continue only when there is an attempt to open or
 *  download: a remembered name alone led to a Begin form that could never
 *  start. An open quiz this browser already handed in offers Continue too
 *  (to the done screen), never a fresh Begin form. */
export function quizLoadPhase(i: {
  state: QuizState
  resumable: boolean
  userName: string | null
  current: QuizPhase
  resumeRefused: boolean
  attemptAccess?: QuizAttemptAccess
}): QuizPhase {
  const fresh = i.current === 'loading' || i.current === 'retry' || i.current === 'waiting'
  if (i.state === 'closed') {
    if (!i.userName) return 'closed'
    // An older server does not say; Continue is then the only way back to a
    // submitted attempt's download.
    if (i.attemptAccess === undefined) return 'confirm'
    return i.attemptAccess ? 'confirm' : 'closed'
  }
  if (i.state === 'locked_until' || i.state === 'unpublished') {
    if (i.resumable && i.userName && !i.resumeRefused) return fresh ? 'confirm' : i.current
    return 'waiting'
  }
  if (i.resumable && i.userName) return fresh ? 'confirm' : i.current
  // Handed in already (Back, a reload of the done screen, the Canvas link
  // again): the Continue screen says so and offers the download. A fresh
  // "Begin" form here invited a second timed attempt under a differently
  // typed name. "Not me" on that screen still serves a shared computer.
  if (i.attemptAccess === 'sealed' && i.userName) return fresh ? 'confirm' : i.current
  return fresh ? 'name' : i.current
}

/** Where a failed /start goes. While the quiz is not open the name form has
 *  no poll and nothing to start. Only the server's refusal (403) sends the
 *  student to the waiting screen, which offers Continue again when the quiz
 *  opens. A timeout, 5xx or 429 says nothing about the attempt, so it goes
 *  back to Continue to retry; parking it on waiting would lock a student out
 *  of a resumable attempt while their clock runs. A refusal because the quiz
 *  is closed (the server's `code`, or the state last loaded) shows the closed
 *  screen, not a Begin button that fails every time. */
export function quizStartRefusedPhase(lastState: QuizState | undefined, message: string, code?: string): QuizPhase {
  const refused = /^403\b/.test(message)
  if (refused && (code === 'closed' || lastState === 'closed')) return 'closed'
  if (lastState === 'closed') return 'confirm'
  if (lastState !== 'unpublished' && lastState !== 'locked_until') return 'name'
  return refused ? 'waiting' : 'confirm'
}

/** The Continue screen's sentence, from what /start would do with the
 *  attempt. Only a sealed attempt is offered as a download; an attempt
 *  still in progress is never described as submitted. 'sealed' does not say
 *  who sealed it: the student's Submit, or the server at time-up for a
 *  student who closed the tab, so its sentence must not say "you submitted". */
export function quizConfirmCopy(access: QuizAttemptAccess | undefined): string {
  if (access === 'resume') return 'Your quiz is still in progress. You will continue where you left off.'
  if (access === 'recovery') return 'Your time for this quiz is up. Continue to finish saving what you wrote and hand it in.'
  if (access === 'sealed') return 'This quiz has been handed in. Open it to download your answers.'
  return 'Open your existing attempt or download your submitted answers.'
}

/** Was this quiz attempt handed in because its time ran out? Its seal time
 *  (or, when the page has not heard it, now on the server's clock) at or past
 *  its deadline less TIME_UP_SKEW_MS, the same threshold the server's "time"
 *  trigger uses (server/lib/submitTrigger.ts timeUp), so the student and the
 *  instructor are told the same thing. */
export function quizSealedAtTimeUp(
  session: { deadlineAt?: string | null; submittedAt?: string | null },
  now: number,
): boolean {
  const deadline = session.deadlineAt ? Date.parse(session.deadlineAt) : NaN
  if (!Number.isFinite(deadline)) return false
  const sealed = session.submittedAt ? Date.parse(session.submittedAt) : now
  return Number.isFinite(sealed) && sealed >= deadline - TIME_UP_SKEW_MS
}

/** A quiz link the server does not know: the coding entry page's words. */
export const QUIZ_BAD_LINK = {
  heading: 'This link does not open an assignment',
  body: 'It may be an old link that your instructor has replaced, or it may be incomplete. Ask your instructor for the current link.',
} as const

/** The quiz's done-screen heading. */
export function quizDoneHeading(o: { recovery: boolean; timeUp: boolean }): string {
  if (o.recovery) return o.timeUp ? 'Time is up. Your attempt is closed.' : 'Your attempt is closed.'
  return o.timeUp ? 'Time is up, so your answers were handed in.' : 'Your answers are in.'
}

/** "at 3:04 PM" for a time later today (by the student's own calendar), else
 *  "on Fri, Nov 20, 3:04 PM" (the product's one form, src/lib/dateFormat.ts):
 *  a bare time on a link opened the day before reads as today. */
export function quizWhen(iso: string, now: number): string {
  const at = new Date(iso)
  if (at.toDateString() === new Date(now).toDateString()) return `at ${clock(at)}`
  return `on ${whenAt(at, now)}`
}

/** How long before a writing assignment's close the editor starts saying so. */
export const ASSIGNMENT_CLOSE_WARNING_MS = 15 * 60_000
/** After the close, the server still takes writing and Submit on an existing
 *  attempt for this long (the 'grace' gate the submit route uses). One value,
 *  shared with the instructor report (src/lib/instructorUi.ts). */
export const ASSIGNMENT_CLOSE_GRACE_MS = LATE_WRITE_GRACE_MS

/** The writing editor's notice about the assignment's close (lockAt), or null
 *  when there is nothing to say. Starts ASSIGNMENT_CLOSE_WARNING_MS before the
 *  close; between the close and the end of the grace it says Submit still
 *  works, which is what the server allows. It names the end of the grace only
 *  when the attempt is known to have no time limit of its own (`timed`
 *  false): a timed attempt's own deadline has a much shorter grace. After the
 *  grace it says nothing: `now` is the device clock, which can run fast, and
 *  a refused submit or a stopped recording is reported from the server's
 *  answer instead. The text holds no ticking count, so it can sit in a live
 *  region. Nothing is disabled from it. */
export function assignmentCloseNotice(o: {
  lockAt: string | null | undefined
  now: number
  submitted: boolean
  /** The attempt has its own deadline (a time limit); undefined = not known. */
  timed?: boolean
  formatWhen?: (iso: string) => string
}): { phase: 'soon' | 'grace'; text: string } | null {
  if (!o.lockAt || o.submitted) return null
  const lock = Date.parse(o.lockAt)
  if (!Number.isFinite(lock)) return null
  const when = o.formatWhen ?? ((iso: string) => quizWhen(iso, o.now))
  if (o.now < lock - ASSIGNMENT_CLOSE_WARNING_MS) return null
  if (o.now < lock) return { phase: 'soon', text: `This assignment closes ${when(o.lockAt)}. Submit before then.` }
  const graceEnd = new Date(lock + ASSIGNMENT_CLOSE_GRACE_MS).toISOString()
  if (o.now > lock + ASSIGNMENT_CLOSE_GRACE_MS) return null
  return o.timed === false
    ? { phase: 'grace', text: `This assignment closed ${when(o.lockAt)}. You can still submit what you have until ${when(graceEnd).replace(/^at /, '')}.` }
    : { phase: 'grace', text: `This assignment closed ${when(o.lockAt)}. Submit what you have now.` }
}

/** The quiz banner while a submission is pending (offline, or the hand-in
 *  could not get through yet). One steady sentence: the automatic retries
 *  every few seconds must not make it flash. `localCopy` is false when the
 *  saved recording in this browser could not be read, so the banner does not
 *  promise what it cannot see. */
export function quizPendingCopy(o: { reason: 'manual' | 'time' | null; offline: boolean; localCopy: boolean }): string {
  const lead = o.reason === 'time' ? 'Time is up. ' : ''
  const kept = o.localCopy ? ' Your answers are saved in this browser' : ' Your answers are still on this page'
  if (o.offline) return `${lead}You are offline.${kept} and will be handed in as soon as you reconnect. Keep this page open.`
  return `${lead}Your answers have not reached the server yet. This page keeps trying.${o.localCopy ? ' They are saved in this browser.' : ''} Keep this page open.`
}

/** The time line on the quiz name screen. The server caps a timed attempt at
 *  the window's close (deadlineFor: min(start + limit, lockAt)), so a student
 *  who opens the quiz late is told the time they will really have.
 *  `now` is the server-corrected clock. Null = nothing to say. */
export function quizTimeCopy(o: {
  timeLimitMin: number | null
  lockAt: string | null
  now: number
  formatWhen?: (iso: string) => string
}): string | null {
  const when = o.formatWhen ?? ((iso: string) => quizWhen(iso, o.now))
  if (!o.timeLimitMin) return o.lockAt ? `This quiz closes ${when(o.lockAt)}.` : null
  const lockMs = o.lockAt ? new Date(o.lockAt).getTime() : null
  if (o.lockAt && lockMs !== null && lockMs - o.now < o.timeLimitMin * 60_000) {
    // Rounded down: never promise a minute the student will not get.
    const m = Math.floor(Math.max(0, lockMs - o.now) / 60_000)
    const left = m < 1 ? 'less than a minute' : `about ${m} ${m === 1 ? 'minute' : 'minutes'}`
    return `This quiz closes ${when(o.lockAt)}, so you will have ${left} once you begin, not the full ${o.timeLimitMin}.`
  }
  return `You will have ${o.timeLimitMin} ${o.timeLimitMin === 1 ? 'minute' : 'minutes'} once you begin.`
}

/** The waiting screen's line. A student with an attempt in progress is told
 *  their work is kept and, on a timed quiz, that the clock is not paused.
 *  `formatTime` (tests) formats a bare time; otherwise the line also names the
 *  day when it is not today (quizWhen). */
export function quizWaitingCopy(o: {
  unlockAt: string | null
  inProgress: boolean
  timed: boolean
  formatTime?: (iso: string) => string
  now?: number
}): string {
  const fmt = o.formatTime
  const when = (iso: string) => (fmt ? `at ${fmt(iso)}` : quizWhen(iso, o.now ?? Date.now()))
  if (!o.inProgress) {
    return o.unlockAt
      ? `Opens ${when(o.unlockAt)}. Keep this page open — it will start by itself.`
      : 'Not open yet. Keep this page open.'
  }
  const again = o.unlockAt ? ` It opens again ${when(o.unlockAt)}.` : ''
  const clock = o.timed ? ' Your time limit keeps running.' : ''
  return `This quiz is not open right now. Your work so far is kept.${again} Keep this page open — you can continue as soon as it opens again.${clock}`
}

/** Two stored documents hold the same content. Key order is ignored: the
 *  sealed answer comes back from a jsonb column, which reorders keys. */
export function sameDocContent(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a)) {
    const bb = b as unknown[]
    return a.length === bb.length && a.every((v, i) => sameDocContent(v, bb[i]))
  }
  const ao = a as Record<string, unknown>
  const bo = b as Record<string, unknown>
  const ak = Object.keys(ao)
  return ak.length === Object.keys(bo).length &&
    ak.every((k) => Object.prototype.hasOwnProperty.call(bo, k) && sameDocContent(ao[k], bo[k]))
}

/** What the quiz done screen still offers after a seal this page did not see
 *  succeed itself (a lost submit response, a seal at time-up, a recorder the
 *  server stopped). null = nothing is missing, so no warning; '' = something
 *  may be missing but there is no local copy to offer; else the local copy.
 *   local:   this browser's copy of the document (null: none kept)
 *   sealed:  the sealed answer's content, or undefined when it could not be read
 *   drained: every recorded change reached the server before the seal (the
 *            submit path saw pendingCount() === 0, and the server refuses
 *            events after a seal, so the sealed record holds all of them)
 *  An honest student whose answers are all in is never told work may be
 *  missing; a real difference, or one that cannot be ruled out, keeps the copy. */
export function quizCopyAfterSeal(o: { local: string | null; sealed: unknown; drained: boolean }): string | null {
  if (o.drained && (o.sealed === undefined || o.local === null)) return null
  if (o.local === null) return ''
  if (o.sealed === undefined) return o.local
  try {
    if (sameDocContent(JSON.parse(o.local), o.sealed)) return null
  } catch { /* an unreadable copy is kept as it is */ }
  return o.local
}

// ── Image notices ──────────────────────────────────────────────────────────

function mb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** Student-facing words for an image notice (see src/editor/imageNotices.ts).
 *  Calm, says what happened and what to do; never suggests the student did
 *  anything wrong, and never claims more than the record shows. */
type ImageNoticeInput =
  | { kind: 'refused'; reason: 'cannot-shrink' | 'too-large' | 'unreadable'; bytes?: number }
  | { kind: 'reduced' }
  | { kind: 'not-stored'; count: number; recovered?: boolean }

/** Whether a page shows this image notice. A blind quiz shows nothing new
 *  (src/pages/Quiz.tsx): the "not saved" notice only became reachable with the
 *  saved-copy check, so it is withheld there. The intake notices (refused,
 *  reduced) predate it, name no record, and explain an image that did not go
 *  in, so they still show. */
export function showImageNotice(n: ImageNoticeInput, page: { blind?: boolean }): boolean {
  return !(page.blind && n.kind === 'not-stored')
}

/** `where` picks the vocabulary, like recorderStoppedCopy: the quiz page never
 *  talks about a "record", it says "saving", like its save chip. */
export function imageNoticeCopy(n: ImageNoticeInput, where: 'document' | 'quiz' = 'document'): { title: string; body: string } {
  if (n.kind === 'not-stored') {
    // No number above one: the same images undone and redone are reported
    // again, and a count the student cannot see on the page would overclaim.
    const one = n.count === 1
    if (where === 'quiz') {
      const who = one ? 'An image in your answers was' : 'Some images in your answers were'
      const it = one ? 'it' : 'them'
      return {
        title: one ? 'An image could not be saved' : 'Some images could not be saved',
        body: n.recovered
          ? `${who} too large to save with your answers, so ${one ? 'a placeholder now shows in its place' : 'placeholders now show in their place'}. Your writing is not affected. If you need ${it}, add a smaller copy, such as a screenshot.`
          : `${who} too large to save with your answers, so ${one ? 'a placeholder is saved in its place' : 'placeholders are saved in their place'}. ${one ? 'It still shows' : 'They still show'} on this page, and your writing is not affected. If you need ${it}, replace ${it} with a smaller copy, such as a screenshot.`,
      }
    }
    const who = one ? 'An image in your document was' : 'Some images in your document were'
    const it = one ? 'it' : 'them'
    return {
      title: one ? 'An image was not saved in the record' : 'Some images were not saved in the record',
      // Recovered: the page was rebuilt from the saved record, so it now
      // shows the placeholder too. Otherwise the image is still on the page.
      body: n.recovered
        ? `${who} too large to keep in the saved writing record, so ${one ? 'a placeholder now shows in its place' : 'placeholders now show in their place'}. Your writing is not affected. If you need ${it}, add a smaller copy, such as a screenshot.`
        : `${who} too large to keep in the saved writing record, so the record shows a placeholder in ${one ? 'its' : 'their'} place. ${one ? 'It still shows' : 'They still show'} on this page, and your writing is not affected. If you need ${it}, replace ${it} with a smaller copy, such as a screenshot.`,
    }
  }
  if (n.kind === 'reduced') {
    return {
      title: 'Image added at a smaller size',
      body: 'This image was very large, so it was added at a lower quality to keep your work saving reliably.',
    }
  }
  const size = n.bytes ? ` (${mb(n.bytes)})` : ''
  if (n.reason === 'unreadable') {
    return {
      title: 'Image not added',
      body: 'This image could not be read. Save it as a JPG or PNG, then add it again. Your writing is not affected.',
    }
  }
  return {
    title: 'Image not added',
    body: n.reason === 'cannot-shrink'
      ? `This image is too large to add${size}, and this browser cannot shrink this file type. Save it as a JPG or PNG, or take a smaller screenshot, then add it again. Your writing is not affected.`
      : `This image is too large to add${size}, even at a smaller size. Try a smaller screenshot or a JPG. Your writing is not affected.`,
  }
}

/** What Enter in the quiz name field does. On a quiz that shows the data
 *  notice, only the Begin button (which says it confirms the notice) may start
 *  the attempt and record the acknowledgement, so Enter brings the notice into
 *  view instead. A blind quiz shows no notice and keeps Enter-to-start. */
export function quizNameEnterAction(o: { blind: boolean; ready: boolean; starting: boolean }): 'start' | 'show-notice' | 'none' {
  if (o.starting || !o.ready) return 'none'
  return o.blind ? 'start' : 'show-notice'
}

/** The hint under an Ask AI answer too long to insert (writing editor only).
 *  A manual copy counts as AI text only when the pasted text matches the
 *  answer and is at least AI_MATCH_MIN_CHARS long (src/lib/aiTextMatch.ts). */
export function askAiCopyHint(maxWords: number): string {
  return `Only short answers (up to ${maxWords} words) can be inserted. Use longer ones as advice and write in your own words. ` +
    `Passages you copy from here and paste unchanged are recorded as AI text; a phrase under ${AI_MATCH_MIN_CHARS} characters counts as an ordinary paste.`
}

/** Dev-only affordances (role switching, the Instructor shortcut) must not
 *  render in a production build, where the dev login is disabled server-side. */
export const IS_DEV_BUILD: boolean = (import.meta as { env?: { DEV?: boolean } }).env?.DEV ?? false
