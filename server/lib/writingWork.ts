/**
 * Whether a writing session holds anything a student made: a text-bearing
 * event (typing, a paste, an image, an undo, any edit), a snapshot of a
 * document that is not blank, a source, an Ask AI message, a submission, or a
 * title of its own (the editor's rename; one that is neither the default nor
 * the assignment's current title counts, so a renamed assignment errs toward
 * work).
 *
 * What does not count, because the editor sends it without the student
 * making anything (src/hooks/useSessionRecorder.ts):
 *   - 'blur' / 'focus' events with no steps: the tab going away and coming
 *     back. Any other event counts, whatever its source, steps or delta.
 *   - the snapshot the recorder posts every 30 s while the editor is open,
 *     typing or not, when it holds a blank document: only the doc node and
 *     paragraphs, with no text, image or any other node in it.
 *
 * A session someone only opened (a student who clicked a Canvas link before
 * the instructor set it up as a coding assignment, routes/code.ts) holds
 * nothing and does not stand in the way of a change to its assignment, but
 * only once nobody may be writing in it: an editor open right now shows a
 * blank page that the student may type into the next second. The test is the
 * product's own deletion guard (lib/dataDeletion.ts deletionBlock): not
 * sealed and either inside its time limit or seen in the last
 * ACTIVE_WRITING_MS (the open editor's snapshot heartbeat keeps lastSeenAt
 * fresh). When unsure, something counts as work. Such a session is never
 * deleted by these callers: recorded data is only ever deleted by staff
 * (lib/dataDeletion.ts).
 *
 * Every writing path that adds events, snapshots, sources, chat messages or
 * a submission to a session takes that session's row lock first
 * (routes/sessions.ts requireWritableSession and submit, routes/chat.ts
 * appendChatMessage, lib/deadlineSweeper.ts). Callers that change an
 * assignment by what its sessions hold therefore lock them first
 * (lockedSessionsWithoutWork) and judge in a later statement, which sees
 * everything committed before the lock was granted.
 */
import { inArray, sql, type SQL, type SQLWrapper } from 'drizzle-orm'
import { db, schema } from '../db/client'
import { deletionBlock } from './dataDeletion'

type Tx = Pick<typeof db, 'select'>

/** SQL: the session `s` (a sessions row in the outer query) holds work. */
function holdsWork(): SQL {
  const s = schema.sessions
  return sql`(
    ${s.submittedAt} is not null
    or (${s.title} <> 'Untitled document' and ${s.title} is distinct from
      (select ${schema.assignments.title} from ${schema.assignments} where ${schema.assignments.id} = ${s.assignmentId}))
    or exists (select 1 from ${schema.events} where ${schema.events.sessionId} = ${s.id}
      and not (${schema.events.source} in ('blur', 'focus') and ${schema.events.steps} = '[]'::jsonb))
    or exists (select 1 from ${schema.snapshots} where ${schema.snapshots.sessionId} = ${s.id}
      and jsonb_path_exists(${schema.snapshots.content}, 'strict $.** ? (@.type != "doc" && @.type != "paragraph")'))
    or exists (select 1 from ${schema.sources} where ${schema.sources.sessionId} = ${s.id})
    or exists (select 1 from ${schema.submissions} where ${schema.submissions.sessionId} = ${s.id})
    or exists (select 1 from ${schema.chatMessages} where ${schema.chatMessages.sessionId} = ${s.id}))`
}

/** Sessions on this assignment that hold work (a WHERE clause on sessions). The id may be a column of an outer query. */
export function sessionsWithWork(assignmentId: string | SQLWrapper): SQL {
  return sql`${schema.sessions.assignmentId} = ${assignmentId} and ${holdsWork()}`
}

/** How many sessions on this assignment hold work, and how many people own them. Unlocked: for display. */
export async function writingWorkOn(dbx: Pick<typeof db, 'select'>, assignmentId: string): Promise<{ sessions: number; people: number }> {
  const [r] = await dbx
    .select({ sessions: sql<number>`count(*)::int`, people: sql<number>`count(distinct ${schema.sessions.userId})::int` })
    .from(schema.sessions)
    .where(sessionsWithWork(assignmentId))
  return { sessions: Number(r?.sessions ?? 0), people: Number(r?.people ?? 0) }
}

/**
 * Inside a transaction that already holds the assignment's row lock (so no
 * session can be added to it): locks every session on the assignment, then,
 * in a separate statement, judges which hold work. A writer that added work
 * before the lock was granted has committed by then and is seen; one that
 * comes later waits for this transaction and then sees what the caller did
 * to the assignment (its session itself is never removed here).
 *
 *   withWork / people  sessions holding work, and how many people own them
 *   active             sessions with no work yet that someone may be writing
 *                      in right now (deletionBlock)
 *   empty              sessions with no work that nobody has had open for
 *                      ACTIVE_WRITING_MS
 */
export async function lockedSessionsWithoutWork(tx: Tx, assignmentId: string, now = Date.now()): Promise<{ withWork: number; people: number; active: string[]; empty: string[] }> {
  const locked = await tx
    .select({ id: schema.sessions.id })
    .from(schema.sessions)
    .where(sql`${schema.sessions.assignmentId} = ${assignmentId}`)
    .for('update')
  if (!locked.length) return { withWork: 0, people: 0, active: [], empty: [] }
  const ids = locked.map((r) => r.id)
  const judged = await tx
    .select({
      id: schema.sessions.id,
      userId: schema.sessions.userId,
      submittedAt: schema.sessions.submittedAt,
      deadlineAt: schema.sessions.deadlineAt,
      lastSeenAt: schema.sessions.lastSeenAt,
      work: sql<boolean>`${holdsWork()}`,
    })
    .from(schema.sessions)
    .where(inArray(schema.sessions.id, ids))
  const working = judged.filter((r) => r.work)
  const idle = judged.filter((r) => !r.work)
  return {
    withWork: working.length,
    people: new Set(working.map((r) => r.userId)).size,
    active: idle.filter((r) => deletionBlock(r, now) !== null).map((r) => r.id),
    empty: idle.filter((r) => deletionBlock(r, now) === null).map((r) => r.id),
  }
}
