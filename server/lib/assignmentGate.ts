/**
 * Pure availability logic for assignments — no DB imports, so tests can load
 * it without a DATABASE_URL and every route shares one definition of "open".
 */

export type AssignmentWindowState = 'open' | 'locked_until' | 'closed' | 'unpublished'

export type AssignmentWindowFields = {
  published: string | null
  unlockAt: Date | null
  lockAt: Date | null
}

/** Availability gate shared by listing (display) and session creation (enforcement). */
export function windowState(a: AssignmentWindowFields, now = Date.now()): AssignmentWindowState {
  if (a.published === 'false') return 'unpublished'
  if (a.unlockAt && a.unlockAt.getTime() > now) return 'locked_until'
  if (a.lockAt && a.lockAt.getTime() < now) return 'closed'
  return 'open'
}

/**
 * How long after an assignment's lockAt writes are still accepted. The client
 * flushes its event buffer every 2s and on tab-hide, so a student who types
 * until the bell has in-flight batches arriving AFTER the lock moment — and
 * the recorder treats a 403 as terminal: it stops recording and locks the
 * editor. The unsent events stay in the browser's durable queue (the next
 * open re-sends them, and this gate refuses them again). Rejecting those
 * trailing flushes would cut off the last minute of exactly the sessions we
 * most need intact. Late arrivals are still timestamped, so analysis can see
 * they landed after lock; the grace changes what we KEEP, not what we claim.
 */
// Must be at least DEADLINE_INGEST_GRACE_MS: a late starter's timed deadline
// is capped at lockAt, and their closed-lid drain then has to clear BOTH
// gates — when this was 10 minutes against 15 there, minutes 10–15 refused
// exactly the students with the least slack while the sweeper still waited.
export const LATE_WRITE_GRACE_MS = 15 * 60_000

/**
 * Availability gate for WRITES to an assignment-bound session. The caller
 * picks the mode, and the distinction is load-bearing. Before unlock and when
 * unpublished, 'strict' refuses and 'grace' always passes (an existing session
 * there means the instructor changed the config under live writers). After
 * lock, 'grace' passes only for LATE_WRITE_GRACE_MS:
 *
 *   'grace'  — event/snapshot ingestion and submit of an ALREADY-EXISTING
 *              session. These preserve work that was legitimately in flight
 *              when the bell rang.
 *   'strict' — everything that would START or EXTEND work: creating a session,
 *              chat (Ask AI persists messages into the record), source edits,
 *              title/heartbeat patches. Grace here would quietly reopen the
 *              assignment for LATE_WRITE_GRACE_MS after lock — a reviewer proved a
 *              student could mint a fresh session post-lock, write, and submit.
 *
 * Known, accepted boundary: a session started BEFORE lock can still append
 * events during the grace and then submit — client timestamps cannot prove a
 * batch was in flight at the bell, so we keep the data and let the timestamps
 * tell the story (post-lock activity is visible in the record). The
 * server-authoritative quiz timer closes this properly by sealing sessions at
 * deadline instead of trusting the window alone.
 *
 * Returns null when the write may proceed.
 */
export function assignmentWriteBlock(
  a: AssignmentWindowFields,
  mode: 'strict' | 'grace' = 'strict',
  /** When the write is judged to have happened (a submit that waited its turn: when it arrived). */
  now = Date.now(),
): { status: number; body: Record<string, unknown> } | null {
  const state = windowState(a, now)
  if (state === 'locked_until' || state === 'unpublished') {
    // Strict paths (create/chat/sources/patch) stop here. Grace paths — event
    // and snapshot ingestion, submit of an existing session — do NOT: a
    // session can only exist if creation passed the strict gate while the
    // window was open, so hitting this state mid-session means the INSTRUCTOR
    // changed the config (unpublished it, moved unlockAt forward) under live
    // writers. The client recorder treats 403 as terminal: it stops and
    // locks the editor, and its unsent events stay in that browser, refused
    // on every later open while this state lasts — blocking here would turn
    // an instructor mis-click into a recording cut off mid-session, exactly
    // the recordings the pilot exists to collect.
    // Data preservation wins; the timestamps still tell the story.
    if (mode === 'grace') return null
    if (state === 'locked_until') {
      return {
        status: 403,
        body: {
          error: `this assignment opens ${a.unlockAt?.toLocaleString() ?? 'later'}.`,
          code: 'assignment_locked',
          unlockAt: a.unlockAt,
        },
      }
    }
    return { status: 403, body: { error: 'this assignment is not published.', code: 'unpublished' } }
  }
  if (state === 'closed') {
    const lockedAt = a.lockAt?.getTime() ?? 0
    if (mode === 'grace' && now - lockedAt <= LATE_WRITE_GRACE_MS) return null
    return {
      status: 403,
      body: { error: 'this assignment is closed.', code: 'assignment_closed', lockAt: a.lockAt },
    }
  }
  return null
}

/**
 * What a quiz that is NOT open offers the cookie owner of an attempt that
 * already exists. One definition for GET /api/quiz/:token (what the page
 * offers) and POST /start (what it hands back), so the two cannot disagree.
 *
 *   'sealed'   — the attempt was submitted: read-only done screen.
 *   'resume'   — a writable resume, same session and same clock. Only while
 *                the quiz is PAUSED (unpublished, or unlockAt moved forward)
 *                and the attempt's own deadline has not passed. Unpublishing
 *                stops NEW starts; it must not lock out a student whose page
 *                reloaded mid-exam. Ingest and submit already pass this state
 *                (the 'grace' gate above), so a resumed page can record and
 *                submit; Ask AI, sources and title edits stay on the strict
 *                gate and stop while paused.
 *   'recovery' — drain-only: the editor stays frozen and only buffered
 *                evidence is accepted, while BOTH ingestion graces admit it.
 *   null       — nothing to hand back; /start refuses.
 *
 * Never called for an open quiz: /start handles that state itself.
 */
export type QuizAttemptAccess = 'sealed' | 'resume' | 'recovery' | null

/** attemptAccess on an OPEN quiz (GET /api/quiz/:token): 'sealed' once
 *  handed in; 'recovery' when the attempt's own time is up but the server
 *  has not sealed it yet (Continue hands it in, so the Continue screen must
 *  not call it in progress); else 'resume'. */
export function openQuizAttemptAccess(
  latest: { submittedAt: Date | null; deadlineAt: Date | null },
  now = Date.now(),
): Exclude<QuizAttemptAccess, null> {
  if (latest.submittedAt) return 'sealed'
  return deadlineBlock(latest.deadlineAt, 'strict', now) ? 'recovery' : 'resume'
}

export function quizAttemptAccess(
  a: AssignmentWindowFields,
  existing: { submittedAt: Date | null; deadlineAt: Date | null } | null | undefined,
): QuizAttemptAccess {
  if (!existing) return null
  if (existing.submittedAt) return 'sealed'
  const state = windowState(a)
  if (state === 'open') return null
  // A paused quiz whose window has also run out is closed for this purpose:
  // an untimed attempt must not stay writable past lockAt just because the
  // instructor unpublished it.
  const pastLock = !!a.lockAt && a.lockAt.getTime() < Date.now()
  if (state !== 'closed' && !pastLock) {
    if (!deadlineBlock(existing.deadlineAt, 'strict')) return 'resume'
    return deadlineBlock(existing.deadlineAt, 'ingest') ? null : 'recovery'
  }
  const lockedAt = a.lockAt?.getTime() ?? 0
  const windowGrace = Date.now() - lockedAt <= LATE_WRITE_GRACE_MS
  return windowGrace && !deadlineBlock(existing.deadlineAt, 'ingest') ? 'recovery' : null
}

/**
 * Post-deadline grace for a TIMED session's data writes. Much shorter than the
 * assignment-window grace: the timer is visible to the student, the client
 * auto-submits at zero, and this only needs to cover in-flight batches and the
 * auto-submit round-trip — not minutes of extra writing.
 */
export const DEADLINE_WRITE_GRACE_MS = 2 * 60_000

/**
 * Ingest-only grace for EVENTS and SNAPSHOTS after a timed deadline. Far wider
 * than the submit grace: a student who closes the lid at the bell reopens
 * minutes later, and the durable queue's drain must still be accepted — those
 * transactions were produced BEFORE the deadline and carry their original
 * timestamps; judging them by arrival time would destroy exactly the
 * recordings the pilot exists to collect. The sweeper waits this long before
 * sealing, so late drains land before the record closes.
 */
export const DEADLINE_INGEST_GRACE_MS = 15 * 60_000

/**
 * The two late counts for one ingested batch of a timed attempt, cutoff =
 * deadline + DEADLINE_WRITE_GRACE_MS:
 *
 * - lateArrived: rows this batch inserted, when the batch REACHED the server
 *   after the cutoff (server clock). Says when the data arrived, not when it
 *   was written: a laptop closed or offline at the bell drains work typed in
 *   time, and the ingest grace accepts it for DEADLINE_INGEST_GRACE_MS.
 * - lateStamped (stamped and arrived after the cutoff): edits (attention
 *   events excluded) whose device timestamp is after the cutoff AND that
 *   arrived after it. Writing after time was up looks like this; so does a
 *   device clock running ahead whose work was also uploaded late (a closed
 *   lid with a fast clock), so it is not proof of late writing. An event
 *   cannot have been made after it reached the server, so an event stamped
 *   late that arrived before the cutoff proves only that the device clock
 *   runs ahead; it is reported as clockAheadMs, never as late writing.
 *
 * Neither count can tell a modified client from an honest one (every
 * timestamp is the client's word); they say where to look in the replay.
 */
/** Event sources that record attention (the tab hidden / the window losing
 *  focus, and back), not an edit. Never late writing: a laptop reopened after
 *  the bell records a 'focus' stamped after the deadline. The submissions
 *  list's SQL (server/lib/eventCountSql.ts lateStampedEditsFilter) excludes
 *  the same sources. */
export const ATTENTION_SOURCES = ['blur', 'focus'] as const
const isAttention = (source: string) => (ATTENTION_SOURCES as readonly string[]).includes(source)

export function lateCounts(
  deadlineAt: Date | null,
  events: ReadonlyArray<{ ts: number; source: string }>,
  inserted: number,
  now: number,
): { lateStamped: number; lateArrived: number; clockAheadMs: number } {
  if (!deadlineAt) return { lateStamped: 0, lateArrived: 0, clockAheadMs: 0 }
  const cutoff = deadlineAt.getTime() + DEADLINE_WRITE_GRACE_MS
  const arrivedLate = now > cutoff
  // Set-aside markers (source 'set_aside:*', a change the device could not
  // upload) are not edits: their time can be a stand-in, and a recording
  // problem must never count as late writing (eventCountSql.ts does the same).
  const edits = events.filter((e) => !isAttention(e.source) && !e.source.startsWith('set_aside'))
  const maxTs = events.reduce((m, e) => Math.max(m, e.ts), -Infinity)
  return {
    lateStamped: arrivedLate ? edits.filter((e) => e.ts > cutoff).length : 0,
    lateArrived: arrivedLate ? inserted : 0,
    clockAheadMs: Math.max(0, maxTs - now),
  }
}

/**
 * Availability gate for the per-session deadline (server-computed at session
 * creation for timed assignments). Same strict/grace split as the window gate,
 * plus 'ingest': submit gets the short grace (DEADLINE_WRITE_GRACE_MS) so the
 * auto-submit round-trip survives, event/snapshot ingestion gets the wider
 * DEADLINE_INGEST_GRACE_MS, and everything else stops at zero.
 */
export function deadlineBlock(
  deadlineAt: Date | null,
  mode: 'strict' | 'grace' | 'ingest' = 'strict',
  now = Date.now(),
): { status: number; body: Record<string, unknown> } | null {
  if (!deadlineAt) return null
  const over = now - deadlineAt.getTime()
  if (over <= 0) return null
  if (mode === 'grace' && over <= DEADLINE_WRITE_GRACE_MS) return null
  if (mode === 'ingest' && over <= DEADLINE_INGEST_GRACE_MS) return null
  return {
    status: 403,
    body: { error: 'time is up for this attempt.', code: 'deadline_passed', deadlineAt },
  }
}
