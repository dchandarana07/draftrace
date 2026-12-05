/**
 * One wording for the submission's replay flag in every export, so the class
 * CSV and the per-session package can never disagree about the same record.
 *
 * submissions.replayMismatch means two different things:
 *  - a submission the student sealed: the server's replay of the recorded
 *    events does not produce the submitted text (null = not compared yet);
 *  - an auto-seal at the deadline: the replay IS the sealed answer, so it is
 *    never compared, and true means the sweeper sealed it from a replay that
 *    skipped recorded steps (it retried first). That record may be missing
 *    edits, and a person should review the event history before grading.
 */
type ReplayFlags = { autoSubmitted: boolean | null | undefined; replayMismatch: boolean | null | undefined }

/** True for an attempt auto-sealed from an incomplete replay. */
export function sealedFromIncompleteReplay(s: ReplayFlags | null | undefined): boolean {
  return !!s?.autoSubmitted && s.replayMismatch === true
}

/** The `replay_mismatch` cell, shared by export.csv and the export package. */
export function replayMismatchCell(s: ReplayFlags | null | undefined): string {
  if (!s) return ''
  if (s.autoSubmitted) return s.replayMismatch ? 'yes (auto-sealed from an incomplete replay)' : 'n/a (auto-sealed)'
  return s.replayMismatch == null ? '' : s.replayMismatch ? 'yes' : 'no'
}
