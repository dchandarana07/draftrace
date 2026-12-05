/**
 * Canvas assignment sync — "automatic things work automatically."
 *
 * DraftTrace is a layer on top of Canvas: an assignment the instructor creates
 * in Canvas must appear here WITHOUT waiting for a first launch. LTI 1.1
 * launches can't enumerate a course, so this uses the Canvas REST API with a
 * server-side token:
 *
 *   CANVAS_BASE_URL   e.g. https://<school>.instructure.com
 *   CANVAS_API_TOKEN  an instructor/admin API token for that instance
 *
 * Triggers: an instructor LTI launch (fire-and-forget, when Canvas confirms the
 * launch's course), an on-demand sync during a student launch, and the manual "Sync from Canvas" button. The
 * long-term replacement is LTI 1.3 + Names-and-Roles/Line-Items, blocked on an
 * account-admin Developer Key.
 */
import { and, eq, isNotNull, isNull } from 'drizzle-orm'
import { db, schema } from '../db/client'
import { log } from './log'
import { newAssignmentAskAi } from './askAiDefault'

const BASE = (process.env.CANVAS_BASE_URL ?? '').replace(/\/$/, '')
const TOKEN = process.env.CANVAS_API_TOKEN ?? ''

export function canvasSyncConfigured(): boolean {
  return Boolean(BASE && TOKEN)
}

/**
 * Which Canvas course LTI context `contextId` is, as Canvas itself reports it.
 *
 * Trust model. The LTI 1.1 consumer key and secret are shared by every
 * installation, and Canvas signs literal custom fields as given, so a valid
 * signature proves only "some installer sent this". The opaque ids a launch
 * carries (context_id, user_id) cannot be guessed, but a Canvas course id or
 * assignment id is a small public number: anyone holding the secret, or any
 * installer who types canvas_course_id=12345 into the tool's custom fields,
 * can claim one. So nothing a launch claims about its course counts until
 * Canvas says which course the launch's context is
 * (GET /api/v1/courses/lti_context_id:<ctx>). The answer is one of:
 *
 *   confirmed    Canvas named the course.
 *   refuted      Canvas answered, and the context is no course this token can
 *                see (401/403/404 or another 4xx): a fabricated context, one
 *                from another Canvas, or a token Canvas rejects (expired or
 *                revoked; logged as canvas_token_rejected). Remembered for a
 *                few minutes.
 *   unreachable  Canvas did not answer usefully (network error, timeout, 408,
 *                429, Canvas's own throttling 403 "Rate Limit Exceeded", 5xx,
 *                an unreadable reply). Not remembered: the next launch asks.
 *   unchecked    No Canvas REST configured, or no context to ask about.
 *
 * Only 'confirmed' vouches for a course. Every other state leaves the launch
 * with its context_id alone (server/routes/lti.ts): an outage or throttling
 * can be waited for or provoked, so it is no evidence of honesty.
 *
 * A confirmed pair is cached in process only. A confirmed launch also writes
 * the context onto the course's assignment rows that have none (lti.ts and
 * syncCourseAssignments), which is what binds later launches by context
 * after a restart; those rows are never read back as confirmation either.
 * course_memberships also holds Canvas course ids, but not only confirmed
 * ones (an LTI 1.3 launch's claim, the DEPLOY.md backfill), so it is never
 * read as confirmation.
 */
export type CourseCheck =
  | { state: 'confirmed'; courseId: number }
  | { state: 'refuted' }
  | { state: 'unreachable' }
  | { state: 'unchecked' }

const verifiedCourseCache = new Map<string, { check: CourseCheck; at: number }>()
const VERIFY_NEGATIVE_TTL_MS = 5 * 60_000
const VERIFY_CACHE_MAX = 5000

export function clearVerifiedCourseCache(): void {
  verifiedCourseCache.clear()
}

/**
 * Make room in a full cache. Refusals go first, oldest first: launches with
 * made-up contexts (each one a refusal) must not push out the confirmed
 * courses real classes launch from. A confirmed entry goes only when the
 * cache holds nothing else.
 */
function evictForRoom(): void {
  const target = Math.floor(VERIFY_CACHE_MAX * 0.9)
  for (const [key, entry] of verifiedCourseCache) {
    if (verifiedCourseCache.size <= target) return
    if (entry.check.state !== 'confirmed') verifiedCourseCache.delete(key)
  }
  for (const key of verifiedCourseCache.keys()) {
    if (verifiedCourseCache.size < VERIFY_CACHE_MAX) return
    verifiedCourseCache.delete(key)
  }
}

/** Canvas throttles a token with 403 "Rate Limit Exceeded" (and X-Rate-Limit-Remaining near 0), not 429. */
async function isCanvasThrottle(res: Response): Promise<boolean> {
  if (res.status !== 403) return false
  const remaining = Number(res.headers.get('x-rate-limit-remaining'))
  if (res.headers.has('x-rate-limit-remaining') && Number.isFinite(remaining) && remaining <= 0) return true
  try {
    return /rate limit exceeded/i.test((await res.text()).slice(0, 2000))
  } catch {
    return false
  }
}

export async function canvasCourseOfContext(contextId: string): Promise<CourseCheck> {
  if (!contextId || !canvasSyncConfigured()) return { state: 'unchecked' }
  const hit = verifiedCourseCache.get(contextId)
  if (hit && (hit.check.state === 'confirmed' || Date.now() - hit.at < VERIFY_NEGATIVE_TTL_MS)) return hit.check
  const remember = (check: CourseCheck) => {
    verifiedCourseCache.delete(contextId)
    if (verifiedCourseCache.size >= VERIFY_CACHE_MAX) evictForRoom()
    verifiedCourseCache.set(contextId, { check, at: Date.now() })
    return check
  }
  try {
    const res = await fetch(`${BASE}/api/v1/courses/lti_context_id:${encodeURIComponent(contextId)}`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
      signal: AbortSignal.timeout(5000),
    })
    if (!res.ok) {
      // A 4xx is Canvas's answer (not found, not visible to this token);
      // anything else is Canvas failing, and the next launch retries.
      if (res.status === 408 || res.status === 429 || (await isCanvasThrottle(res))) return { state: 'unreachable' }
      if (res.status >= 400 && res.status < 500) {
        // A rejected token refuses every context alike: launches still work
        // (by context only), but nothing can be confirmed until it is fixed.
        // (Canvas also answers 401 for a course the token's user may not
        // read; only "Invalid access token" means the token itself.)
        if (res.status === 401 && /invalid access token/i.test((await res.text().catch(() => '')).slice(0, 2000))) {
          log.error('canvas_token_rejected', { status: res.status })
        }
        return remember({ state: 'refuted' })
      }
      return { state: 'unreachable' }
    }
    const id = Number(((await res.json()) as { id?: unknown }).id)
    if (!Number.isSafeInteger(id) || id <= 0) return { state: 'unreachable' }
    return remember({ state: 'confirmed', courseId: id })
  } catch {
    return { state: 'unreachable' }
  }
}

/**
 * Enrolled-student count for a course (drives the instructor's
 * submitted / in-progress / NOT-STARTED breakdown — "not started" is only
 * knowable from the roster, which LTI 1.1 launches never carry).
 *
 * Canvas pages the roster (at most 100 per page) and names the next page in
 * the Link header, so the count follows rel="next" to the end. The next link
 * is only followed on Canvas's own origin (the token rides along), and the
 * walk stops at ENROLLMENT_MAX_PAGES. A walk that fails part-way, or is cut
 * at that bound, gives null rather than a short count: an undercount reads
 * as "everyone has started".
 *
 * A count is cached for 5 minutes. A failure (null) is cached for a minute,
 * so an outage does not cost every instructor-home load a timeout per
 * course; concurrent loads of the same course share one walk.
 */
const enrollmentCache = new Map<number, { count: number | null; at: number }>()
const enrollmentInFlight = new Map<number, Promise<number | null>>()
const ENROLLMENT_TTL_MS = 5 * 60_000
const ENROLLMENT_FAILURE_TTL_MS = 60_000
/** 50 pages of 100: a 5,000-student course. */
export const ENROLLMENT_MAX_PAGES = 50
/** Whole walk, so a slow Canvas cannot hold the instructor home for minutes. */
const ENROLLMENT_WALK_MS = 15_000

/** The rel="next" URL of a Link header, or null. */
export function nextLink(header: string | null): string | null {
  if (!header) return null
  for (const part of header.split(',')) {
    const m = /^\s*<([^>]*)>(.*)$/.exec(part)
    if (!m) continue
    const rels = m[2].split(';').map((p) => /^\s*rel\s*=\s*"?([^"]*)"?\s*$/i.exec(p)?.[1]).find((v) => v !== undefined)
    if (rels && rels.trim().toLowerCase().split(/\s+/).includes('next')) return m[1]
  }
  return null
}

export function clearEnrollmentCache(): void {
  enrollmentCache.clear()
  enrollmentInFlight.clear()
}

/**
 * At most this many roster walks run at once, across every request. Canvas
 * throttles a token (403 "Rate Limit Exceeded") and charges each request in
 * flight up front, so a burst (the admin's home lists every course on the
 * host) could drain the shared token's budget, and launches that need
 * Canvas to confirm a course would then fail. A queued walk starts its own
 * time limit only when it runs.
 */
export const ROSTER_WALK_CONCURRENCY = 4
let rosterWalksRunning = 0
const rosterWalkQueue: Array<() => void> = []

async function withRosterSlot<T>(run: () => Promise<T>): Promise<T> {
  if (rosterWalksRunning >= ROSTER_WALK_CONCURRENCY) {
    await new Promise<void>((resolve) => rosterWalkQueue.push(resolve))
  } else {
    rosterWalksRunning += 1
  }
  try {
    return await run()
  } finally {
    // Hand the slot straight to the next walk waiting, or free it.
    const next = rosterWalkQueue.shift()
    if (next) next()
    else rosterWalksRunning -= 1
  }
}

async function walkRoster(courseId: number): Promise<number | null> {
  const deadline = AbortSignal.timeout(ENROLLMENT_WALK_MS)
  let url: string | null = `${BASE}/api/v1/courses/${courseId}/users?enrollment_type[]=student&per_page=100`
  const origin = new URL(BASE).origin
  let count = 0
  for (let page = 0; url; page++) {
    if (page >= ENROLLMENT_MAX_PAGES) {
      log.warn('canvas_roster_too_many_pages', { courseId, pages: page })
      return null
    }
    const res: Response = await fetch(url, {
      headers: { Authorization: `Bearer ${TOKEN}` },
      signal: AbortSignal.any([AbortSignal.timeout(5000), deadline]),
    })
    if (!res.ok) return null
    const list = (await res.json()) as unknown
    if (!Array.isArray(list)) return null
    count += list.length
    const next = nextLink(res.headers.get('link'))
    if (next === null) return count
    let target: URL
    try { target = new URL(next, BASE) } catch { return null }
    // The token goes only to the configured Canvas.
    if (target.origin !== origin) {
      log.warn('canvas_roster_foreign_next', { courseId })
      return null
    }
    url = target.toString()
  }
  return count
}

export async function courseStudentCount(courseId: number): Promise<number | null> {
  if (!canvasSyncConfigured() || !Number.isFinite(courseId) || courseId <= 0) return null
  const hit = enrollmentCache.get(courseId)
  if (hit && Date.now() - hit.at < (hit.count === null ? ENROLLMENT_FAILURE_TTL_MS : ENROLLMENT_TTL_MS)) return hit.count
  const running = enrollmentInFlight.get(courseId)
  if (running) return running
  const walk = withRosterSlot(() => walkRoster(courseId))
    .catch(() => null)
    .then((count) => {
      enrollmentCache.set(courseId, { count, at: Date.now() })
      return count
    })
    .finally(() => enrollmentInFlight.delete(courseId))
  enrollmentInFlight.set(courseId, walk)
  return walk
}

/** How long a page waits for roster counts before showing them as unknown. */
export const ROSTER_LOOKUP_BUDGET_MS = 10_000

/**
 * Roster counts for several courses, for a page that lists them. Walks run
 * through the shared pool (ROSTER_WALK_CONCURRENCY), so with many courses
 * and a slow Canvas the queue could hold the page for minutes: the page
 * waits at most `budgetMs`, a course not counted by then is null (shown as
 * unknown), and its walk carries on and fills the cache for the next load.
 */
export async function courseStudentCounts(courseIds: number[], budgetMs = ROSTER_LOOKUP_BUDGET_MS): Promise<Map<number, number | null>> {
  const out = new Map<number, number | null>()
  const ids = [...new Set(courseIds)]
  let timer: ReturnType<typeof setTimeout> | undefined
  const budget = new Promise<void>((resolve) => { timer = setTimeout(resolve, budgetMs) })
  try {
    await Promise.race([
      Promise.all(ids.map(async (id) => { out.set(id, await courseStudentCount(id)) })),
      budget,
    ])
  } finally {
    clearTimeout(timer)
  }
  return new Map(ids.map((id) => [id, out.get(id) ?? null]))
}

/**
 * Canvas returns assignment names HTML-escaped ("AI &amp; Learning"), while
 * LTI launches deliver them decoded ("AI & Learning"). Titles must be decoded
 * before storage or the orphan-adoption title match silently duplicates the
 * assignment (found by the first live sync against a Canvas sandbox course).
 */
function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
}

type CanvasAssignment = {
  id: number
  name: string
  description: string | null
  due_at: string | null
  unlock_at: string | null
  lock_at: string | null
  published: boolean
  is_quiz_assignment?: boolean
}

/** Postgres unique violation (23505), on the error or, as drizzle wraps it, its cause. */
export function isUniqueViolation(err: unknown): boolean {
  let current = err
  for (let depth = 0; depth < 6 && current && typeof current === 'object'; depth++) {
    if (Object.getOwnPropertyDescriptor(current, 'code')?.value === '23505') return true
    current = Object.getOwnPropertyDescriptor(current, 'cause')?.value
  }
  return false
}

/**
 * Pull a course's assignments and upsert them. Returns counts. Dedup order:
 * canvas_assignment_id first, then a launch-materialized row of the SAME
 * course that has no Canvas id yet; otherwise a new row.
 *
 * `triggeredBy` is recorded as the new row's creator for provenance only: a
 * synced row carries the course id, so access to it is decided by course
 * membership (server/lib/courseAccess.ts), never by who happened to trigger
 * the sync (often a student's launch).
 *
 * `contextId` is the LTI context Canvas confirmed IS `courseId`
 * (canvasCourseOfContext), passed only by a confirmed launch. It is recorded
 * on the course's rows that have no context yet, so later launches from the
 * course are bound to them by context alone, even after a restart while
 * Canvas is unreachable. Never pass a context Canvas has not confirmed.
 */
export async function syncCourseAssignments(
  courseId: number,
  triggeredBy: string,
  contextId: string | null = null,
): Promise<{ synced: number; created: number } | { error: string }> {
  if (!canvasSyncConfigured()) {
    return { error: 'Canvas sync not configured (set CANVAS_BASE_URL and CANVAS_API_TOKEN)' }
  }

  let list: CanvasAssignment[]
  try {
    const res = await fetch(
      `${BASE}/api/v1/courses/${courseId}/assignments?per_page=100&order_by=position`,
      { headers: { Authorization: `Bearer ${TOKEN}` }, signal: AbortSignal.timeout(5000) },
    )
    if (!res.ok) return { error: `Canvas API ${res.status}` }
    list = (await res.json()) as CanvasAssignment[]
  } catch (err) {
    return { error: `Canvas API unreachable: ${(err as Error).message}` }
  }
  if (!Array.isArray(list)) return { error: 'Canvas API returned no assignment list' }

  /** Store one Canvas assignment; true when it made a new row. */
  const syncOne = async (a: CanvasAssignment): Promise<boolean> => {
    let existing = await db
      .select({ id: schema.assignments.id, canvasCourseId: schema.assignments.canvasCourseId, ltiContextId: schema.assignments.ltiContextId, mode: schema.assignments.mode })
      .from(schema.assignments)
      .where(eq(schema.assignments.canvasAssignmentId, a.id))
      .limit(1)
    if (existing[0] && existing[0].canvasCourseId != null && Number(existing[0].canvasCourseId) !== courseId) {
      // Canvas says this assignment is in `courseId`, but a row claiming it
      // names another course: a launch asserted an assignment id that is not
      // its own. Canvas is the authority, so that row gives the id up (it
      // keeps its own course and attempts) and the real course gets its row.
      await db.update(schema.assignments).set({ canvasAssignmentId: null }).where(eq(schema.assignments.id, existing[0].id))
      existing = []
    }
    const fields = {
      title: decodeEntities(a.name).slice(0, 300),
      instructions: a.description ? a.description.slice(0, 10_000) : null,
      canvasAssignmentId: a.id,
      canvasCourseId: courseId,
      dueAt: a.due_at ? new Date(a.due_at) : null,
      unlockAt: a.unlock_at ? new Date(a.unlock_at) : null,
      lockAt: a.lock_at ? new Date(a.lock_at) : null,
      published: a.published ? 'true' : 'false',
    }
    // A coding assignment (routes/code.ts) keeps what its instructor set in
    // DraftTrace: its title, its plain-text instructions (Canvas sends HTML),
    // its opening and closing times and whether it is published. Only the
    // Canvas ids and the due date follow Canvas.
    const forRow = (row: { mode?: string | null }) =>
      row.mode === 'code'
        ? { canvasAssignmentId: fields.canvasAssignmentId, canvasCourseId: fields.canvasCourseId, dueAt: fields.dueAt }
        : fields
    // The confirmed context goes only onto a row that has none: a row's
    // context is never overwritten.
    const withContext = (row: { ltiContextId: string | null; mode?: string | null }) =>
      contextId && row.ltiContextId == null ? { ...forRow(row), ltiContextId: contextId } : forRow(row)
    if (existing[0]) {
      await db.update(schema.assignments).set(withContext(existing[0])).where(eq(schema.assignments.id, existing[0].id))
    } else {
      // Adopt a launch-materialized row of THIS course with the same title and
      // no Canvas id yet (launched before the first sync ran), so we don't
      // create a duplicate. Only rows a launch created in this course qualify:
      // matching titles host-wide adopted other instructors' standalone
      // quizzes, handing their students' work to a whole Canvas course.
      //
      // A coding assignment made for a link before Canvas confirmed the course
      // carries only the context, and it is NOT adopted here: its title is the
      // one its instructor chose, so a title match can name another Canvas
      // assignment. Only a launch knows which Canvas assignment a link is; the
      // next launch of its link settles any writing row made here meanwhile
      // (lib/codeDuplicate.ts).
      const orphan = await db
        .select({ id: schema.assignments.id, ltiContextId: schema.assignments.ltiContextId, mode: schema.assignments.mode })
        .from(schema.assignments)
        .where(
          and(
            eq(schema.assignments.title, fields.title),
            isNull(schema.assignments.canvasAssignmentId),
            isNotNull(schema.assignments.ltiResourceLinkId),
            eq(schema.assignments.canvasCourseId, courseId),
          ),
        )
        .limit(1)
      if (orphan[0]) {
        await db
          .update(schema.assignments)
          .set(withContext(orphan[0]))
          .where(eq(schema.assignments.id, orphan[0].id))
      } else {
        const inserted = await db
          .insert(schema.assignments)
          .values({ ...fields, ltiContextId: contextId, createdBy: triggeredBy, ...newAssignmentAskAi() })
          .onConflictDoNothing()
          .returning({ id: schema.assignments.id })
        if (inserted.length > 0) return true
        // Another launch or sync stored this assignment since the lookup
        // above: bring that row up to date instead, if it is this course's
        // (a row claiming it for another course is released by the next sync).
        const holder = (
          await db
            .select({ id: schema.assignments.id, canvasCourseId: schema.assignments.canvasCourseId, ltiContextId: schema.assignments.ltiContextId, mode: schema.assignments.mode })
            .from(schema.assignments)
            .where(eq(schema.assignments.canvasAssignmentId, a.id))
            .limit(1)
        )[0]
        if (holder && (holder.canvasCourseId == null || Number(holder.canvasCourseId) === courseId)) {
          await db.update(schema.assignments).set(withContext(holder)).where(eq(schema.assignments.id, holder.id))
        }
      }
    }
    return false
  }

  // One item at a time, and a collision on one never stops the rest. When a
  // class opens a brand-new assignment at once, every launch misses the row
  // and syncs the course on demand, and a launch may give its own link row
  // the Canvas id at the same moment (lti.ts, adoptCanvasIds). The Canvas
  // assignment id is unique, so whoever writes it second loses. An insert
  // that loses updates the winner's row instead; an update that loses
  // (Postgres 23505) leaves the item to the row that won.
  let synced = 0
  let created = 0
  for (const a of list) {
    if (a.is_quiz_assignment) continue
    try {
      if (await syncOne(a)) created++
      synced++
    } catch (err) {
      if (!isUniqueViolation(err)) throw err
      log.warn('canvas_sync_item_conflict', { courseId, canvasAssignmentId: a.id, err })
    }
  }
  return { synced, created }
}
