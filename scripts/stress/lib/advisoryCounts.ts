/**
 * Typing-advisory counts for scripts/stress/run.ts. An abstention (the
 * advisory was withheld: too short, too little typing, chunked input) is not
 * a successful classification, so fires are reported over assessed recipes
 * with the abstentions stated.
 */
export type AdvisoryRow = { flaggedCopy: boolean; flaggedScript: boolean; assessedCopy: boolean; assessedScript: boolean }
export type AdvisoryCount = { n: number; assessed: number; fired: number }

export function advisoryCount(rows: AdvisoryRow[], kind: 'copy' | 'script'): AdvisoryCount {
  const assessed = rows.filter((r) => (kind === 'copy' ? r.assessedCopy : r.assessedScript))
  return { n: rows.length, assessed: assessed.length, fired: assessed.filter((r) => (kind === 'copy' ? r.flaggedCopy : r.flaggedScript)).length }
}

export function formatAdvisoryCount(c: AdvisoryCount): string {
  const abstained = c.n - c.assessed
  return `**${c.fired}/${c.assessed}** assessed (${c.n} recipes; ${abstained ? `${abstained} abstained` : 'none abstained'})`
}
