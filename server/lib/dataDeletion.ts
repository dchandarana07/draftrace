/**
 * Staff deletion of student data: one writing attempt, one coding attempt, or
 * every attempt on an assignment. The retention control behind the data
 * notices' "kept until your instructor or the site administrator deletes it"
 * (src/lib/dataNotice.ts, src/lib/code/dataNotice.ts). Coding data only when
 * CODE_DELETION_ENABLED=1 (codeDeletionEnabled below); otherwise the coding
 * notice says the record is kept, and every delete that would touch coding
 * data is refused whole.
 *
 * What goes:
 *   - writing: the session rows and, through ON DELETE CASCADE, everything
 *     recorded under them (events, snapshots, sources, submissions, metrics,
 *     category metrics, Ask AI messages).
 *   - coding: the code_attempts rows and, through ON DELETE CASCADE, their
 *     events, run outputs and submission (with its stored summary and note
 *     checks). Then every in-memory cache and queue keyed by those attempts
 *     (forgetCodeAttempts in lib/codeAttempts.ts).
 *   - then any ANONYMOUS identity (a quiz- or guest- handle, whose row holds
 *     only the typed name) left with no writing session and no coding attempt
 *     at all. Named accounts (LTI, instructors) are never deleted here, and
 *     neither are their course memberships: those come from verified course
 *     launches, hold no student work, and decide who may open the course's
 *     assignments (lib/courseAccess.ts).
 * The assignment row itself, its coding config and starter files are kept.
 * Hand-off tickets (lib/codeHandoff.ts) are left too: they live in memory for
 * minutes, name a person and an assignment (no attempt, no work), and lead
 * only to the entry page, where starting again is a new, empty attempt.
 *
 * What never goes: an attempt a student may still be working in. Deleting it
 * would race the recorder, the deadline sweeper and the summaries, and an
 * honest student would watch their editor or workspace stop mid-sentence. See
 * deletionBlock. A workspace that is open anyway (a laptop that slept past the
 * guard) is told on its next request that the attempt was deleted, and stops
 * (routes/code.ts requireUserOrGone).
 *
 * Every delete writes one data_deletions row per kind of attempt it removed,
 * and one log line: who, what scope, ids and counts. Never names or text.
 */
import { and, eq, inArray, isNull, notExists, or, like, sql } from 'drizzle-orm'
import { db, schema } from '../db/client'
import { DEADLINE_INGEST_GRACE_MS } from './assignmentGate'
import { forgetCodeAttempts } from './codeAttempts'
import { log } from './log'

/**
 * Whether staff may delete coding data on this server: CODE_DELETION_ENABLED=1,
 * and nothing else, turns it on. Off by default: recorded coding data is kept.
 * Read on every call, so the setting is never cached apart from the process
 * environment. Writing-data deletion does not depend on it.
 *
 * Off: a delete of one coding attempt is refused, and so is a delete of an
 * assignment's data when the assignment has any coding attempt (as a whole:
 * never only its writing part), with CODE_DELETION_OFF and nothing deleted.
 * The coding pages are told (`dataDeletion` in the entry, record and settings
 * replies of routes/code.ts), show no delete control, and show the coding data
 * notice's text for this state (src/lib/code/dataNotice.ts).
 */
export function codeDeletionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CODE_DELETION_ENABLED === '1'
}

export const CODE_DELETION_OFF = {
  ok: false as const,
  status: 409,
  body: { error: 'Deleting coding records is turned off on this site, so nothing was deleted. Coding records are kept.', code: 'code_deletion_off' },
}

/** An unsealed attempt open or active this recently counts as being written.
 *  Same span as the assignment window's late-write grace. A writing session's
 *  lastSeenAt moves with every event batch and with the snapshot the open
 *  editor posts every ~30 s even while the student only reads
 *  (server/routes/sessions.ts); a coding attempt's with every event batch and
 *  its openSeenAt with the open workspace's once-a-minute heartbeat
 *  (routes/code.ts POST /attempts/:id/open). So an open editor or workspace
 *  keeps its attempt blocked. A tab the browser has frozen or a laptop asleep
 *  sends nothing, and 15 minutes later looks closed. */
export const ACTIVE_WRITING_MS = 15 * 60_000

export type DeletionCandidate = {
  submittedAt: Date | null
  deadlineAt: Date | null
  lastSeenAt: Date
}

/**
 * Why this attempt cannot be deleted right now, or null when it can.
 *   - sealed (submitted or auto-submitted): always deletable
 *   - timed and still inside its deadline plus the ingest grace: the student
 *     may be writing, and the sweeper has not sealed it yet
 *   - untimed but open or active in the last ACTIVE_WRITING_MS (an open
 *     editor's or workspace's heartbeat keeps it fresh)
 * An abandoned, never-submitted draft IS deletable once its editor has been
 * closed for that long; otherwise an untimed assignment with no close date
 * could never be cleaned up.
 */
export function deletionBlock(s: DeletionCandidate, now = Date.now()): 'time_remaining' | 'recently_active' | null {
  if (s.submittedAt) return null
  if (s.deadlineAt && now <= s.deadlineAt.getTime() + DEADLINE_INGEST_GRACE_MS) return 'time_remaining'
  if (now - s.lastSeenAt.getTime() < ACTIVE_WRITING_MS) return 'recently_active'
  return null
}

/** A coding attempt as deletionBlock judges it: its last sign of life is the later of
 *  its last accepted batch (lastSeenAt) and the open workspace's last heartbeat. */
export function codeCandidate(a: { submittedAt: Date | null; deadlineAt: Date | null; lastSeenAt: Date; openSeenAt: Date | null }): DeletionCandidate {
  const seen = a.openSeenAt && a.openSeenAt.getTime() > a.lastSeenAt.getTime() ? a.openSeenAt : a.lastSeenAt
  return { submittedAt: a.submittedAt, deadlineAt: a.deadlineAt, lastSeenAt: seen }
}

export type DeletionScope =
  | { kind: 'session'; sessionId: string }
  | { kind: 'code_attempt'; attemptId: string }
  /** Every writing session AND every coding attempt on the assignment. */
  | { kind: 'assignment'; assignmentId: string }

export type DeletionOutcome =
  | { ok: true; sessions: number; attempts: number; users: number }
  | { ok: false; status: number; body: { error: string; code: string; blocked?: number } }

export function activeRefusal(blocked: number, scope: DeletionScope['kind'], coding = scope === 'code_attempt'): Extract<DeletionOutcome, { ok: false }> {
  const doing = coding ? 'working' : 'writing'
  return {
    ok: false,
    status: 409,
    body: {
      code: 'session_active',
      blocked,
      error: scope !== 'assignment'
        ? `This student may still be ${doing}: their time is not up, or they had the attempt open in the last 15 minutes. Nothing was deleted. Try again once they submit, their time is up, or the attempt has been closed for 15 minutes.`
        : `${blocked} student${blocked === 1 ? ' may' : 's may'} still be ${doing}: time is left, or the attempt was open in the last 15 minutes. Nothing was deleted. Try again once ${blocked === 1 ? 'that attempt is' : 'those attempts are'} submitted, out of time, or closed for 15 minutes.`,
    },
  }
}

const NOT_FOUND = { ok: false as const, status: 404, body: { error: 'This record no longer exists.', code: 'not_found' } }

export async function deleteStudentData(
  scope: DeletionScope,
  actor: { id: string; handle: string },
  now = Date.now(),
): Promise<DeletionOutcome> {
  if (scope.kind === 'code_attempt' && !codeDeletionEnabled()) return CODE_DELETION_OFF
  const outcome = await db.transaction(async (tx) => {
    // Lock the rows first: a concurrent submit, ingest batch or sweeper seal
    // either lands before this (and the attempt is then sealed or fresh, and
    // judged so) or waits and finds the row gone. Writing rows, then coding rows.
    const rows = scope.kind === 'code_attempt' ? [] : await tx
      .select({
        id: schema.sessions.id,
        userId: schema.sessions.userId,
        assignmentId: schema.sessions.assignmentId,
        submittedAt: schema.sessions.submittedAt,
        deadlineAt: schema.sessions.deadlineAt,
        lastSeenAt: schema.sessions.lastSeenAt,
      })
      .from(schema.sessions)
      .where(scope.kind === 'session'
        ? eq(schema.sessions.id, scope.sessionId)
        : eq(schema.sessions.assignmentId, scope.assignmentId))
      // One lock order for every delete (by id), so two at once wait for each other, never deadlock.
      .orderBy(schema.sessions.id)
      .for('update')
    const attempts = scope.kind === 'session' ? [] : await tx
      .select({
        id: schema.codeAttempts.id,
        userId: schema.codeAttempts.userId,
        assignmentId: schema.codeAttempts.assignmentId,
        submittedAt: schema.codeAttempts.submittedAt,
        deadlineAt: schema.codeAttempts.deadlineAt,
        lastSeenAt: schema.codeAttempts.lastSeenAt,
        openSeenAt: schema.codeAttempts.openSeenAt,
      })
      .from(schema.codeAttempts)
      .where(scope.kind === 'code_attempt'
        ? eq(schema.codeAttempts.id, scope.attemptId)
        : eq(schema.codeAttempts.assignmentId, scope.assignmentId))
      .orderBy(schema.codeAttempts.id)
      .for('update')
    if (scope.kind === 'session' && rows.length === 0) return NOT_FOUND
    if (scope.kind === 'code_attempt' && attempts.length === 0) return NOT_FOUND
    // Checked under the row locks: an assignment with coding attempts is refused whole, never
    // cleared of its writing data alone.
    if (attempts.length > 0 && !codeDeletionEnabled()) {
      return scope.kind === 'assignment'
        ? { ...CODE_DELETION_OFF, body: { ...CODE_DELETION_OFF.body, error: 'This assignment has coding attempts, and deleting coding records is turned off on this site, so nothing was deleted.' } }
        : CODE_DELETION_OFF
    }
    const blocked = rows.filter((r) => deletionBlock(r, now) !== null).length
      + attempts.filter((a) => deletionBlock(codeCandidate(a), now) !== null).length
    if (blocked > 0) return activeRefusal(blocked, scope.kind, attempts.length > 0 && rows.length === 0)
    if (rows.length === 0 && attempts.length === 0) return { ok: true as const, sessions: 0, attempts: 0, users: 0, sessionIds: [] as string[], attemptIds: [] as string[] }

    const sessionIds = rows.map((r) => r.id)
    const attemptIds = attempts.map((a) => a.id)
    if (sessionIds.length) await tx.delete(schema.sessions).where(inArray(schema.sessions.id, sessionIds))
    if (attemptIds.length) await tx.delete(schema.codeAttempts).where(inArray(schema.codeAttempts.id, attemptIds))
    const owners = [...new Set([...rows.map((r) => r.userId), ...attempts.map((a) => a.userId)])]
    const removedUsers = await tx
      .delete(schema.users)
      .where(and(
        inArray(schema.users.id, owners),
        or(like(schema.users.handle, 'quiz-%'), like(schema.users.handle, 'guest-%')),
        notExists(tx.select({ one: sql`1` }).from(schema.sessions).where(eq(schema.sessions.userId, schema.users.id))),
        notExists(tx.select({ one: sql`1` }).from(schema.codeAttempts).where(eq(schema.codeAttempts.userId, schema.users.id))),
        notExists(tx.select({ one: sql`1` }).from(schema.assignments).where(eq(schema.assignments.createdBy, schema.users.id))),
        isNull(schema.users.ltiUserId),
      ))
      .returning({ id: schema.users.id })
    const assignmentId = scope.kind === 'assignment' ? scope.assignmentId : (rows[0] ?? attempts[0]).assignmentId
    // One audit row per kind removed. The users count goes on the first row
    // written, so the rows of one action add up to what it removed.
    let users = removedUsers.length
    if (sessionIds.length) {
      await tx.insert(schema.dataDeletions).values({
        actorId: actor.id, actorHandle: actor.handle, scope: scope.kind === 'assignment' ? 'assignment' : 'session',
        assignmentId, sessionIds, sessions: sessionIds.length, users,
      })
      users = 0
    }
    if (attemptIds.length) {
      await tx.insert(schema.dataDeletions).values({
        actorId: actor.id, actorHandle: actor.handle, scope: scope.kind === 'assignment' ? 'code_assignment' : 'code_attempt',
        assignmentId, sessionIds: attemptIds, sessions: attemptIds.length, users,
      })
    }
    return { ok: true as const, sessions: sessionIds.length, attempts: attemptIds.length, users: removedUsers.length, sessionIds, attemptIds }
  })
  if (!outcome.ok) return outcome
  // Only once the rows are gone for good (the transaction committed).
  if (outcome.attemptIds.length) forgetCodeAttempts(outcome.attemptIds)
  if (outcome.sessions > 0 || outcome.attempts > 0) {
    log.info('data_deleted', {
      by: actor.id,
      scope: scope.kind,
      assignment: scope.kind === 'assignment' ? scope.assignmentId : undefined,
      sid: scope.kind === 'session' ? scope.sessionId : undefined,
      attempt: scope.kind === 'code_attempt' ? scope.attemptId : undefined,
      sessions: outcome.sessions,
      attempts: outcome.attempts,
      users: outcome.users,
    })
  }
  return { ok: true, sessions: outcome.sessions, attempts: outcome.attempts, users: outcome.users }
}

/**
 * Was this coding attempt deleted by staff? The workspace asks about its own
 * attempt id; ids are random, so the answer says nothing a caller did not
 * already hold. Asked only where a request would otherwise answer 404 or 401,
 * never on a request that found its attempt. The containment test uses the
 * GIN index on data_deletions.session_ids (data_deletions_session_ids_idx).
 */
export async function codeAttemptDeleted(attemptId: string): Promise<boolean> {
  const [hit] = await db
    .select({ one: sql<number>`1` })
    .from(schema.dataDeletions)
    .where(and(
      inArray(schema.dataDeletions.scope, ['code_attempt', 'code_assignment']),
      sql`${schema.dataDeletions.sessionIds} @> ${JSON.stringify([attemptId])}::jsonb`,
    ))
    .limit(1)
  return !!hit
}
