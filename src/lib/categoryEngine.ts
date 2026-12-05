/**
 * Version of the pipeline that produces session_category_metrics: the
 * provenance replay (src/lib/provenance.ts), the replay-base choice
 * (src/lib/replayBase.ts) and the categorization (src/lib/categories.ts).
 * The instructor report runs that pipeline live, while history, Versus and the
 * CSV exports read these stored rows, so the two disagree whenever the engine
 * changes and old rows stay as they were. BUMP THIS whenever a change to any of
 * those files can change a stored character or word count; repairMissingMetrics
 * (server/lib/metricsQueue.ts) then recomputes older rows of submitted
 * attempts in the background.
 *   1: rows written before the version was recorded (the column's default).
 *   2: undo of a paste over a selection keeps paste/AI origin; the replay base
 *      is chosen by evidence between the empty document and the snapshots.
 *   3: provenance (src/lib/provenance.ts) follows short cut / drag moves
 *      (findShortMove), keeps survivors of an outside paste over a selection
 *      only when it is an edit of that selection (coherentSurvivors), and
 *      hands a chain of the student's own copies the original's origin
 *      (pairWithOriginal); each can change stored character counts.
 *
 * It lives here, free of server imports, so the instructor UI can tell when a
 * stored row is older; server/lib/categoryMetrics.ts re-exports it.
 */
export const CATEGORY_METRICS_VERSION = 3

const older = (v: number | undefined) => v !== undefined && v < CATEGORY_METRICS_VERSION

/**
 * The Versus tab's note when any number it shows comes from a stored row
 * computed by an older engine. `older_engine` is per category (one row per
 * attempt per category), so the count of affected submissions is the largest
 * per-category count, not the sum. Fields an older server omits claim nothing.
 */
export function versusOlderEngineNote(data: {
  mine: ReadonlyArray<{ engineVersion?: number }>
  class: ReadonlyArray<{ n: number; older_engine?: number }> | null
}): string | null {
  const parts: string[] = []
  if (data.mine.some((r) => older(r.engineVersion))) {
    parts.push('This submission’s numbers here were measured by an older version of the analysis, so they may differ from the report.')
  }
  let worst: { n: number; older: number } | null = null
  for (const c of data.class ?? []) {
    const o = c.older_engine ?? 0
    if (o > 0 && (!worst || o > worst.older)) worst = { n: c.n, older: o }
  }
  if (worst) {
    parts.push(
      `${worst.older} of the ${worst.n} class submissions ${worst.older === 1 ? 'was' : 'were'} measured by an older version of the analysis, so their numbers may differ from their reports.`,
    )
  }
  if (!parts.length) return null
  parts.push('Submitted attempts are recomputed in the background.')
  return parts.join(' ')
}
