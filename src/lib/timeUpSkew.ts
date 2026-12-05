/**
 * A timed attempt handed in this close to its deadline (or later) was handed
 * in because time ran out. One number for both sides: the server's "time"
 * trigger (server/lib/submitTrigger.ts timeUp, which the instructor pages and
 * exports read) and the student's done screen (src/lib/studentUx.ts
 * quizSealedAtTimeUp), so a Submit in the last seconds reads the same to both.
 */
export const TIME_UP_SKEW_MS = 5_000
