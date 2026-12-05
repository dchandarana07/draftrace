/**
 * Class-comparison privacy gate, shared by the server routes that compute class
 * medians (server/routes/instructor.ts /cohort and /versus) and the copy that
 * explains why a comparison is missing.
 *
 * With two students, "the class median" plus one student's own figure gives
 * away the other student's figure exactly; with three or four, a median and
 * quartiles still pin individual classmates down closely. Five is the smallest
 * group where the median and middle-50% band describe a class rather than
 * particular people. The report can be opened by more than the course's own
 * instructor (TAs, the public demo), so the gate applies to every viewer.
 */
export const MIN_COHORT = 5

/** Shown where a class comparison would be, when the class is too small. */
export function tooFewForClassComparison(n?: number): string {
  const have = typeof n === 'number' && n > 0
    ? ` So far ${n} ${n === 1 ? 'student has' : 'students have'} submitted.`
    : ''
  return `The class comparison appears once at least ${MIN_COHORT} students have submitted, so that class figures never reveal an individual classmate.${have}`
}
