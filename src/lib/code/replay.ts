/**
 * Replays coding events over a set of files. Strict: an event that does not
 * fit the files exactly (wrong removed text, missing file, overlapping
 * ranges) is refused, never repaired. The server uses this at ingest and at
 * submit; the report uses it to rebuild any moment of an attempt.
 */
import { LIMITS, changesFiles, storedPath, type Change, type CodeEvent, type FileMap } from './protocol'

export type ReplayProblem = { seq: number; reason: string }

/** Applies one edit's changes to `text`. All offsets refer to `text` as given;
 *  changes must not overlap. Returns the new text or a reason it cannot apply. */
export function applyChanges(text: string, changes: readonly Change[]): string | { reason: string } {
  // Highest offset first, so earlier offsets stay valid while splicing.
  // Stable for equal offsets: two insertions at one point keep their order.
  const order = changes.map((c, i) => ({ c, i })).sort((a, b) => b.c.o - a.c.o || b.i - a.i)
  let out = text
  let floor = Infinity
  for (const { c } of order) {
    const end = c.o + c.r.length
    if (end > text.length) return { reason: 'range past end of file' }
    if (end > floor) return { reason: 'overlapping ranges' }
    if (text.slice(c.o, end) !== c.r) return { reason: 'removed text does not match file' }
    out = out.slice(0, c.o) + c.t + out.slice(end)
    floor = c.o
  }
  if (out.length > LIMITS.fileChars) return { reason: 'file too large' }
  return out
}

/** Applies one event to `files` in place. Returns a reason on refusal, in
 *  which case `files` is unchanged. Events that do not change files pass. */
export function applyEvent(files: FileMap, e: CodeEvent): string | null {
  if (!changesFiles(e)) return null
  const has = (p: string) => Object.prototype.hasOwnProperty.call(files, p)
  switch (e.type) {
    case 'edit': {
      if (!has(e.file)) return 'edit to a file that does not exist'
      const next = applyChanges(files[e.file], e.changes)
      if (typeof next !== 'string') return next.reason
      files[e.file] = next
      return null
    }
    case 'file.create':
      if (has(e.file)) return 'file already exists'
      if (Object.keys(files).length >= LIMITS.files) return 'too many files'
      files[e.file] = e.content
      return null
    case 'file.delete':
      if (!has(e.file)) return 'delete of a file that does not exist'
      if (files[e.file] !== e.content) return 'deleted content does not match file'
      delete files[e.file]
      return null
    case 'file.rename':
      if (!has(e.file)) return 'rename of a file that does not exist'
      // storedPath, not validPath: a rename recorded before names had to suit
      // the runner must still replay (ingest checks new names with validPath).
      if (has(e.to) || !storedPath(e.to)) return 'rename target unavailable'
      files[e.to] = files[e.file]
      delete files[e.file]
      return null
  }
}

/** Replays `events` (already sorted by seq) over a copy of `start`. Stops at
 *  the first event that does not fit and reports it. */
export function replay(
  start: FileMap,
  events: readonly CodeEvent[],
  upToSeq = Infinity,
): { files: FileMap; problem: ReplayProblem | null; applied: number } {
  const files: FileMap = { ...start }
  let applied = 0
  for (const e of events) {
    if (e.seq > upToSeq) break
    const reason = applyEvent(files, e)
    if (reason) return { files, problem: { seq: e.seq, reason }, applied }
    applied++
  }
  return { files, problem: null, applied }
}

export function sameFiles(a: FileMap, b: FileMap): boolean {
  const ka = Object.keys(a)
  if (ka.length !== Object.keys(b).length) return false
  return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && a[k] === b[k])
}

/** Builds the changes that turn `before` into `after` as one replaced range
 *  (common prefix and suffix trimmed). Used for whole-file rewrites such as a
 *  program run writing a file; editor edits carry the editor's own ranges. */
export function diffAsChange(before: string, after: string): Change[] {
  if (before === after) return []
  let start = 0
  const max = Math.min(before.length, after.length)
  while (start < max && before.charCodeAt(start) === after.charCodeAt(start)) start++
  let endB = before.length
  let endA = after.length
  while (endB > start && endA > start && before.charCodeAt(endB - 1) === after.charCodeAt(endA - 1)) {
    endB--
    endA--
  }
  // Do not split a surrogate pair at either boundary.
  const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff
  if (start > 0 && (isLow(before.charCodeAt(start)) || isLow(after.charCodeAt(start)))) start--
  if (endB < before.length && isLow(before.charCodeAt(endB))) {
    endB++
    endA++
  }
  return [{ o: start, r: before.slice(start, endB), t: after.slice(start, endA) }]
}

/**
 * Where `pattern` first occurs in `text` at or after `from`, or -1: String.indexOf's answer, in
 * time linear in both (Knuth-Morris-Pratt), at most 2 × text + pattern character steps. The
 * engine's own indexOf can take text × pattern steps on repetitive text (a run of "a"s and a
 * pattern of "a"s around one "b": seconds for one call), and the server searches text a
 * student's browser sent. Callers charge `searchCost` to their work budget.
 */
export function indexOfText(text: string, pattern: string, from = 0): number {
  const m = pattern.length
  if (m === 0) return from <= text.length ? from : -1
  if (m > text.length - from) return -1
  const fail = new Int32Array(m)
  for (let i = 1, k = 0; i < m; i++) {
    const c = pattern.charCodeAt(i)
    while (k > 0 && c !== pattern.charCodeAt(k)) k = fail[k - 1]
    if (c === pattern.charCodeAt(k)) k++
    fail[i] = k
  }
  for (let i = from, k = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    while (k > 0 && c !== pattern.charCodeAt(k)) k = fail[k - 1]
    if (c === pattern.charCodeAt(k) && ++k === m) return i - m + 1
  }
  return -1
}

/** The most steps indexOfText takes for these lengths. */
export const searchCost = (textLength: number, patternLength: number) => 2 * textLength + 2 * patternLength
