/**
 * Pure pieces of scripts/eval/detectors.ts, kept apart so they can be tested
 * without running the evaluation (importing detectors.ts runs it).
 *
 * Adoption bar for an alternative Flag A pause vote. Protocol: select on the
 * KUPA development split, confirm on the evaluation split. Group kinds:
 *   - select:  must gain recall over the shipped vote (KUPA copying, dev)
 *   - guard:   honest groups that must not fire more often than the shipped vote
 *   - confirm: evaluation-split groups, reported only; never part of the bar,
 *              so their numbers stay a measurement and are not selected on
 *   - report:  shown for context, not part of the bar (synthetic copy recipes)
 */
export type AdoptionRow = { cohort: string; role: 'copy' | 'honest' | 'script'; split?: string }
export type GroupKind = 'select' | 'guard' | 'confirm' | 'report'

export const ADOPTION_GROUPS: Array<{ name: string; kind: GroupKind; sel: (r: AdoptionRow) => boolean }> = [
  { name: 'KUPA copy, dev', kind: 'select', sel: (r) => r.cohort.startsWith('KUPA copying') && r.split === 'development' },
  { name: 'KUPA copy, eval', kind: 'confirm', sel: (r) => r.cohort.startsWith('KUPA copying') && r.split === 'evaluation' },
  { name: 'stress copy', kind: 'report', sel: (r) => r.cohort === 'stress: copy-typing recipes' },
  { name: 'KUPA essays, dev', kind: 'guard', sel: (r) => r.cohort.startsWith('KUPA essay') && r.split === 'development' },
  { name: 'KUPA essays, eval', kind: 'confirm', sel: (r) => r.cohort.startsWith('KUPA essay') && r.split === 'evaluation' },
  // the 151 replayed essays are the original participants, always in the development split (scripts/audit/extract-kupa-timing.py)
  { name: 'KUPA replay', kind: 'guard', sel: (r) => r.cohort.startsWith('KUPA essays, ProseMirror') },
  { name: 'classroom', kind: 'guard', sel: (r) => r.cohort === 'classroom pilot' },
  { name: 'stress honest', kind: 'guard', sel: (r) => r.cohort.startsWith('stress:') && r.role === 'honest' },
  { name: 'dwell, no sentence pauses', kind: 'guard', sel: (r) => r.cohort.startsWith('dwell input, no sentence') },
  { name: 'other synthetic honest', kind: 'guard', sel: (r) => !r.cohort.startsWith('KUPA') && !r.cohort.startsWith('stress') && r.cohort !== 'classroom pilot' && !r.cohort.startsWith('dwell input, no sentence') && r.role === 'honest' },
]

/** More recall on every `select` group and no `guard` group firing more often. */
export function meetsAdoptionBar(counts: Array<{ kind: GroupKind; candidate: number; shipped: number }>): boolean {
  const select = counts.filter((c) => c.kind === 'select')
  return select.length > 0 && select.every((c) => c.candidate > c.shipped)
    && counts.filter((c) => c.kind === 'guard').every((c) => c.candidate <= c.shipped)
}

/** One header line of sha256 digests, first 12 hex characters each. */
export function digestLine(label: string, hashes: Record<string, string>): string {
  const entries = Object.entries(hashes)
  return `${label} (sha256, first 12): ${entries.length ? entries.map(([k, v]) => `${k} ${v.slice(0, 12)}`).join('; ') : 'none found'}.`
}
