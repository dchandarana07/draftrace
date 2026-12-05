/**
 * Assemble one student's cross-assignment history for the instructor report
 * (the shape and the reasoning live in src/lib/studentHistory.ts).
 *
 * Order of operations matters for privacy and correctness:
 *  1. Identity first. A demo viewer or an anonymous (quiz-link) student gets no
 *     history, and nothing about the student's other sessions is read.
 *  2. Candidates: the student's submitted sessions on OTHER assignments
 *     (earlier attempts of this assignment are attempt history, linked in the
 *     report header, not a baseline), latest attempt per assignment.
 *  3. Access BEFORE the window: every candidate assignment is checked, in one
 *     query, with the SQL twin of the ownsAssignment rule the rest of the
 *     instructor routes use, so another
 *     instructor's course can neither leak into the view nor crowd this
 *     instructor's own assignments out of it.
 *  4. Window around the viewed submission's date, then one batched read of the
 *     stored measures. Prior sessions are never replayed here; a missing row
 *     is shown as "not analysed yet" and repairMissingMetrics fills it in.
 */
import { and, desc, eq, inArray, isNotNull, ne, sql } from 'drizzle-orm'
import { db, schema } from '../db/client'
import { accessibleAssignmentsWhere } from './assignmentAccess'
import { isAdmin } from '../middleware/currentUser'
import { normalizeAiLevel } from '../../src/lib/aiLevel'
import {
  engineVersionOf, identityKind, latestPerAssignment, parseAiCondition, pickWindow, processFromMetrics, productFromCategories,
  type HistoryEntry, type StudentHistory,
} from '../../src/lib/studentHistory'

/** Upper bound on the candidate scan (sessions, newest first). A student with
 *  more submitted sessions than this has their oldest ones left out. */
const CANDIDATE_CAP = 1000

type Viewer = { id: string; handle: string; role: string } | undefined

type ViewedSession = {
  id: string
  userId: string
  assignmentId: string | null
  title: string
  startedAt: Date
  submittedAt: Date | null
  /** sessions.ai_condition: the Ask AI condition the attempt started under. */
  aiCondition: string | null
}

/** The assignment columns as read from the row (aiLevel is the raw stored
 *  text; entry() normalizes it). */
type Context = Omit<HistoryEntry['context'], 'aiLevel' | 'aiCondition'> & { aiLevel?: string | null }
/** aiCondition is the session's own column (raw text), required so the query
 *  cannot silently stop selecting it. */
type Candidate = { id: string; assignmentId: string; startedAt: Date; submittedAt: Date; title: string; aiCondition: string | null } & Context
type Measures = {
  metrics: Map<string, { activeMs: number; typedWords: number; wpm: number; revisions: number }>
  categories: Map<string, Array<{ category: string; words: number; pct: number; engineVersion?: number | null }>>
  questions: Map<string, number>
}

export type HistoryDeps = {
  loadStudent(userId: string): Promise<{ handle: string; ltiUserId: string | null } | null>
  loadAssignment(id: string): Promise<({ title: string } & Context) | null>
  loadCandidates(userId: string, excludeSessionId: string, excludeAssignmentId: string | null): Promise<Candidate[]>
  /** Which of these assignments may the viewer read? One query for all. */
  visibleAssignments(viewer: NonNullable<Viewer>, assignmentIds: string[]): Promise<Set<string>>
  loadMeasures(sessionIds: string[]): Promise<Measures>
}

const contextCols = {
  mode: schema.assignments.mode,
  timeLimitMin: schema.assignments.timeLimitMin,
  wordTarget: schema.assignments.wordTarget,
  aiEnabled: schema.assignments.aiEnabled,
  aiLevel: schema.assignments.aiLevel,
}

export const dbHistoryDeps: HistoryDeps = {
  async loadStudent(userId) {
    const [u] = await db.select({ handle: schema.users.handle, ltiUserId: schema.users.ltiUserId })
      .from(schema.users).where(eq(schema.users.id, userId)).limit(1)
    return u ?? null
  },
  async loadAssignment(id) {
    const [a] = await db.select({ title: schema.assignments.title, ...contextCols })
      .from(schema.assignments).where(eq(schema.assignments.id, id)).limit(1)
    return a ?? null
  },
  async loadCandidates(userId, excludeSessionId, excludeAssignmentId) {
    const rows = await db
      .select({
        id: schema.sessions.id,
        assignmentId: schema.sessions.assignmentId,
        startedAt: schema.sessions.startedAt,
        submittedAt: schema.sessions.submittedAt,
        title: schema.assignments.title,
        aiCondition: schema.sessions.aiCondition,
        ...contextCols,
      })
      .from(schema.sessions)
      // Inner join: a free document (no assignment) is nobody's assignment and
      // is not part of a student's history.
      .innerJoin(schema.assignments, eq(schema.assignments.id, schema.sessions.assignmentId))
      .where(and(
        eq(schema.sessions.userId, userId),
        isNotNull(schema.sessions.submittedAt),
        ne(schema.sessions.id, excludeSessionId),
        excludeAssignmentId ? ne(schema.sessions.assignmentId, excludeAssignmentId) : sql`true`,
      ))
      .orderBy(desc(schema.sessions.submittedAt))
      .limit(CANDIDATE_CAP)
    return rows.map((r) => ({ ...r, assignmentId: r.assignmentId!, submittedAt: r.submittedAt! }))
  },
  // The SQL twin of ownsAssignment (kept in agreement with it; see
  // assignmentAccess.ts), so a long history costs one query, not one per
  // assignment.
  async visibleAssignments(viewer, ids) {
    if (ids.length === 0 || viewer.role !== 'instructor') return new Set()
    if (isAdmin(viewer)) return new Set(ids)
    const rows = await db
      .select({ id: schema.assignments.id })
      .from(schema.assignments)
      .where(and(inArray(schema.assignments.id, ids), accessibleAssignmentsWhere(viewer, 'read')))
    return new Set(rows.map((r) => r.id))
  },
  async loadMeasures(ids) {
    const out: Measures = { metrics: new Map(), categories: new Map(), questions: new Map() }
    if (ids.length === 0) return out
    const metrics = await db
      .select({
        sessionId: schema.sessionMetrics.sessionId,
        activeMs: schema.sessionMetrics.activeMs,
        typedWords: schema.sessionMetrics.typedWords,
        wpm: schema.sessionMetrics.wpm,
        revisions: schema.sessionMetrics.revisions,
      })
      .from(schema.sessionMetrics)
      .where(inArray(schema.sessionMetrics.sessionId, ids))
    for (const m of metrics) out.metrics.set(m.sessionId, m)
    const cats = await db
      .select({
        sessionId: schema.sessionCategoryMetrics.sessionId,
        category: schema.sessionCategoryMetrics.category,
        words: schema.sessionCategoryMetrics.words,
        pct: schema.sessionCategoryMetrics.pct,
        engineVersion: schema.sessionCategoryMetrics.engineVersion,
      })
      .from(schema.sessionCategoryMetrics)
      .where(inArray(schema.sessionCategoryMetrics.sessionId, ids))
    for (const c of cats) {
      const list = out.categories.get(c.sessionId) ?? []
      list.push(c)
      out.categories.set(c.sessionId, list)
    }
    const questions = await db
      .select({ sessionId: schema.chatMessages.sessionId, n: sql<number>`count(*)::int` })
      .from(schema.chatMessages)
      .where(and(inArray(schema.chatMessages.sessionId, ids), eq(schema.chatMessages.role, 'user')))
      .groupBy(schema.chatMessages.sessionId)
    for (const q of questions) out.questions.set(q.sessionId, Number(q.n))
    return out
  },
}

const iso = (d: Date | string | null): string | null => (d == null ? null : new Date(d).toISOString())

export async function studentHistory(
  viewer: Viewer,
  session: ViewedSession,
  deps: HistoryDeps = dbHistoryDeps,
): Promise<StudentHistory> {
  const none = (identity: StudentHistory['identity']): StudentHistory =>
    ({ identity, entries: [], omittedEarlier: 0, omittedLater: 0 })
  // The public demo (no instructor behind the request) never reads anyone's
  // other sessions.
  if (!viewer || viewer.role !== 'instructor') return none('demo')
  const student = await deps.loadStudent(session.userId)
  if (!student || identityKind(student) === 'anonymous') return none('anonymous')

  const all = latestPerAssignment(await deps.loadCandidates(session.userId, session.id, session.assignmentId))
  const readable = await deps.visibleAssignments(viewer, [...new Set(all.map((c) => c.assignmentId))])
  const visible = all.filter((c) => readable.has(c.assignmentId))

  const cutoff = (session.submittedAt ?? new Date()).getTime()
  const win = pickWindow(visible, cutoff)
  const shown = [...win.earlier, ...win.later]
  const measures = await deps.loadMeasures([...shown.map((c) => c.id), session.id])

  const entry = (
    c: { id: string; assignmentId: string | null; startedAt: Date; submittedAt: Date | null; title: string; attempts: number; aiCondition: string | null } & Context,
    relation: HistoryEntry['relation'],
  ): HistoryEntry => ({
    sessionId: c.id,
    assignmentId: c.assignmentId,
    assignmentTitle: c.title,
    startedAt: iso(c.startedAt)!,
    submittedAt: iso(c.submittedAt),
    relation,
    attempts: c.attempts,
    context: {
      mode: c.mode ?? null, timeLimitMin: c.timeLimitMin ?? null, wordTarget: c.wordTarget ?? null,
      aiEnabled: c.aiEnabled !== false, aiLevel: normalizeAiLevel(c.aiLevel),
      // The attempt's own condition; null for an attempt from before it was
      // recorded, which then falls back to aiEnabled/aiLevel (askAiCondition).
      aiCondition: parseAiCondition(c.aiCondition),
    },
    product: productFromCategories(measures.categories.get(c.id)),
    // Only when there is a product to qualify: a partial set shows "not analysed".
    engineVersion: productFromCategories(measures.categories.get(c.id)) ? engineVersionOf(measures.categories.get(c.id)) : null,
    process: processFromMetrics(measures.metrics.get(c.id)),
    interaction: { askAiQuestions: measures.questions.get(c.id) ?? 0 },
  })

  const own = session.assignmentId ? await deps.loadAssignment(session.assignmentId) : null
  const current = entry({
    id: session.id,
    assignmentId: session.assignmentId,
    startedAt: session.startedAt,
    submittedAt: session.submittedAt,
    // A free document has no assignment; its own title is the only name it has.
    title: own?.title ?? session.title,
    attempts: 1,
    mode: own?.mode ?? null,
    timeLimitMin: own?.timeLimitMin ?? null,
    wordTarget: own?.wordTarget ?? null,
    aiEnabled: own?.aiEnabled ?? true,
    aiLevel: own?.aiLevel ?? null,
    aiCondition: session.aiCondition ?? null,
  }, 'this')

  return {
    identity: 'persistent',
    entries: [
      ...win.earlier.map((c) => entry(c, 'earlier')),
      current,
      ...win.later.map((c) => entry(c, 'later')),
    ],
    omittedEarlier: win.omittedEarlier,
    omittedLater: win.omittedLater,
  }
}
