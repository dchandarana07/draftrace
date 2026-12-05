/**
 * Server-side per-category aggregates — the same provenance engine the
 * instructor UI runs, executed authoritatively at submit time (the numbers in
 * the Versus cohort can't be gamed by a tampered client). The engine and the
 * TipTap schema are isomorphic; `getSchema` builds the schema without a DOM.
 */
import { getSchema } from '@tiptap/core'
import { eq, sql } from 'drizzle-orm'
import { extensions } from '../../src/editor/extensions'
import { computeProvenance, coalesceDeletions } from '../../src/lib/provenance'
import {
  CATEGORY_ORDER,
  computeCategoryTotals,
  categorizeDeletion,
  refineSpans,
  type Category,
} from '../../src/lib/categories'
import type { Source } from '../../src/lib/api'
import { templatePromptTexts } from '../../src/lib/quizTemplate'
import { CATEGORY_METRICS_VERSION } from '../../src/lib/categoryEngine'
import { db, schema as dbs } from '../db/client'

const pmSchema = getSchema(extensions)

/**
 * Version of the pipeline that produces session_category_metrics. Defined (and
 * bumped) in src/lib/categoryEngine.ts so the instructor UI can read it too;
 * see the history of versions there.
 */
export { CATEGORY_METRICS_VERSION }

export async function upsertCategoryMetrics(opts: {
  sessionId: string
  assignmentId: string | null
  userId: string | null
  /** an already-computed replay (the heavy worker replays once per job and
   *  shares it) — otherwise the events are fetched and replayed here */
  prov?: ReturnType<typeof computeProvenance> | null
}): Promise<void> {
  const { sessionId, assignmentId, userId } = opts
  let prov = opts.prov ?? null
  if (!prov) {
    const { buildSessionDoc } = await import('./exportDoc')
    const replay = await buildSessionDoc(sessionId)
    if (replay.stepsSkipped !== 0) throw new Error('Cannot persist categories from an incomplete replay')
    // Preserve the existing empty category set for zero-event sessions without
    // performing a second, unguarded database replay.
    prov = replay.prov ?? computeProvenance(pmSchema, [], [])
  }
  // Enforce this at the shared persistence boundary, including callers that
  // supply a precomputed result. Refusal leaves any prior cached rows intact.
  if (prov.stepsSkipped !== 0) throw new Error('Cannot persist categories from an incomplete replay')
  const sources = await db.select().from(dbs.sources).where(eq(dbs.sources.sessionId, sessionId))
  const srcList = sources as unknown as Source[]
  const refined = refineSpans(prov.spans, prov.liveMetas, srcList)
  // A timed quiz's question prompts are the tool's text, not the student's.
  let excludeTexts: string[] = []
  if (assignmentId) {
    const [a] = await db
      .select({ mode: dbs.assignments.mode, questions: dbs.assignments.questions })
      .from(dbs.assignments)
      .where(eq(dbs.assignments.id, assignmentId))
      .limit(1)
    if (a?.mode === 'quiz') excludeTexts = templatePromptTexts(a.questions as Array<{ prompt: string }> | null)
  }
  const totals = computeCategoryTotals(refined, srcList, { excludeTexts })
  const totalChars = CATEGORY_ORDER.reduce((n, c) => n + totals[c].chars, 0)

  const deletedByCat = {} as Record<Category, number>
  for (const c of CATEGORY_ORDER) deletedByCat[c] = 0
  for (const run of coalesceDeletions(prov.deletions)) {
    deletedByCat[categorizeDeletion(run, srcList)] += run.chars
  }

  await db.transaction(async (tx) => {
    for (const category of CATEGORY_ORDER) {
      const t = totals[category]
      const row = {
        sessionId,
        assignmentId,
        userId,
        category,
        chars: t.chars,
        words: t.words,
        sentences: t.sentences,
        deletedChars: deletedByCat[category],
        pct: totalChars > 0 ? t.chars / totalChars : 0,
        engineVersion: CATEGORY_METRICS_VERSION,
        updatedAt: new Date(),
      }
      await tx
        .insert(dbs.sessionCategoryMetrics)
        .values(row)
        .onConflictDoUpdate({
          target: [dbs.sessionCategoryMetrics.sessionId, dbs.sessionCategoryMetrics.category],
          set: row,
        })
    }
  })
}

/** Class percentiles per category over an assignment (median + IQR of words & share),
 *  with how many of the rows behind them came from an older engine. */
export async function categoryCohort(assignmentId: string) {
  // One voice per student: only each student's LATEST submitted attempt counts
  // toward the class distribution (resubmissions replace, never double-count).
  const result = await db.execute(sql`
    with latest as (
      select distinct on (user_id) id
      from sessions
      where assignment_id = ${assignmentId} and submitted_at is not null
      order by user_id, started_at desc
    )
    select category,
      count(*)::int as n,
      percentile_cont(0.25) within group (order by words)::float as words_p25,
      percentile_cont(0.5)  within group (order by words)::float as words_p50,
      percentile_cont(0.75) within group (order by words)::float as words_p75,
      percentile_cont(0.25) within group (order by pct)::float as pct_p25,
      percentile_cont(0.5)  within group (order by pct)::float as pct_p50,
      percentile_cont(0.75) within group (order by pct)::float as pct_p75,
      percentile_cont(0.25) within group (order by deleted_chars)::float as del_p25,
      percentile_cont(0.5)  within group (order by deleted_chars)::float as del_p50,
      percentile_cont(0.75) within group (order by deleted_chars)::float as del_p75,
      count(*) filter (where m.engine_version < ${CATEGORY_METRICS_VERSION})::int as older_engine
    from session_category_metrics m
    where m.assignment_id = ${assignmentId}
      and m.session_id in (select id from latest)
    group by category
  `)
  const rows =
    (result as unknown as { rows?: Record<string, unknown>[] }).rows ??
    (result as unknown as Record<string, unknown>[])
  return rows as Array<{
    category: Category
    n: number
    words_p25: number
    words_p50: number
    words_p75: number
    pct_p25: number
    pct_p50: number
    pct_p75: number
    del_p25: number
    del_p50: number
    del_p75: number
    /** How many of the n rows were computed by an older engine
     *  (engine_version < CATEGORY_METRICS_VERSION) and not yet recomputed. */
    older_engine: number
  }>
}
