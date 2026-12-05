/**
 * Accepting a batch of coding events: shape, order and replay checks. No
 * database access, so tests can exercise every refusal directly.
 */
import { createHash } from 'node:crypto'
import { LIMITS, changesFiles, eventProblem, utf8Length, workspaceBytes, type CodeEvent, type FileMap } from '../../src/lib/code/protocol'
import { applyEvent } from '../../src/lib/code/replay'

/** Events one attempt may hold. Reaching it stops recording, so it is set far
 *  above real use (a long project is tens of thousands of events). */
export const MAX_ATTEMPT_EVENTS = 400_000

export type BatchResult =
  | { ok: true; accepted: CodeEvent[]; files: FileMap; lastSeq: number; chain: string }
  | { ok: false; code: 'invalid' | 'gap' | 'diverged' | 'full'; detail: string; seq?: number }

const chainStep = (prev: string, e: CodeEvent) =>
  createHash('sha256').update(prev).update('\n').update(JSON.stringify(e)).digest('hex')

/**
 * Checks a batch against the attempt's current state and, if every event
 * fits, returns the new state. Nothing is partially accepted.
 *
 *  - Events at or below `lastSeq` are retries of something already stored and
 *    are skipped.
 *  - The first new event must be `lastSeq + 1` and the rest contiguous.
 *  - Each file-changing event must replay exactly against `files`.
 *  - A file-changing event that grows the workspace may not take it past the
 *    runner's LIMITS.workspaceBytes. One that does not grow it always passes,
 *    so an attempt already over (recorded before the limit) can shrink back.
 */
export function checkBatch(
  state: { files: FileMap; lastSeq: number; chain: string },
  raw: unknown,
): BatchResult {
  // An empty batch is allowed: a request may carry only the output of a run.
  if (!Array.isArray(raw) || raw.length > LIMITS.batchEvents) {
    return { ok: false, code: 'invalid', detail: 'events must be an array within the batch limit' }
  }
  // No prototype: a file name such as `__proto__` or `constructor` (refused
  // for new files, but possible in older records) is an ordinary key here.
  const files: FileMap = Object.assign(Object.create(null) as FileMap, state.files)
  const accepted: CodeEvent[] = []
  // Exact UTF-8 total, computed only when a batch could come near the limit:
  // three bytes per UTF-16 unit is the most any text takes.
  let bytes: number | null = null
  let mayReach: boolean | null = null
  const nearLimit = () => (mayReach ??= (Object.keys(files).reduce((n, k) => n + files[k].length, 0) + growthBound(raw)) * 3 > LIMITS.workspaceBytes)
  let lastSeq = state.lastSeq
  let chain = state.chain
  for (const item of raw) {
    const problem = eventProblem(item)
    if (problem) return { ok: false, code: 'invalid', detail: problem }
    const e = item as CodeEvent
    if (e.seq <= state.lastSeq) continue
    if (e.seq !== lastSeq + 1) return { ok: false, code: 'gap', detail: `expected seq ${lastSeq + 1}`, seq: e.seq }
    if (lastSeq + 1 > MAX_ATTEMPT_EVENTS) return { ok: false, code: 'full', detail: 'attempt event limit reached' }
    if (JSON.stringify(e).length > LIMITS.eventBytes) return { ok: false, code: 'invalid', detail: 'event too large', seq: e.seq }
    const reason = applyEvent(files, e)
    if (reason) return { ok: false, code: 'diverged', detail: reason, seq: e.seq }
    // Sizes are only tracked once the batch could reach the limit at all, and
    // then from the event's own text, never by rescanning the files.
    if (changesFiles(e) && nearLimit()) {
      const delta = growth(e)
      bytes = bytes === null ? workspaceBytes(files) : bytes + delta // the first count includes `e`
      if (delta > 0 && bytes > LIMITS.workspaceBytes) {
        return { ok: false, code: 'invalid', detail: 'workspace too large for the runner', seq: e.seq }
      }
    }
    accepted.push(e)
    lastSeq = e.seq
    chain = chainStep(chain, e)
  }
  // A plain object again for the caller (the database layer expects one); spread defines own keys only.
  return { ok: true, accepted, files: { ...files }, lastSeq, chain }
}

/** UTF-8 bytes a file-changing event adds to the workspace (negative when it removes). */
function growth(e: CodeEvent): number {
  switch (e.type) {
    case 'edit': return e.changes.reduce((n, c) => n + utf8Length(c.t) - utf8Length(c.r), 0)
    case 'file.create': return utf8Length(e.content)
    case 'file.delete': return -utf8Length(e.content)
    default: return 0
  }
}

/** Most UTF-16 units a batch could add to the workspace. */
function growthBound(raw: unknown[]): number {
  // Later items are not validated yet: read them defensively.
  let n = 0
  for (const item of raw) {
    const e = (item ?? {}) as Record<string, unknown>
    if (e.type === 'edit' && Array.isArray(e.changes)) {
      for (const c of e.changes) n += typeof (c as { t?: unknown } | null)?.t === 'string' ? (c as { t: string }).t.length : 0
    } else if (e.type === 'file.create' && typeof e.content === 'string') n += e.content.length
  }
  return n
}

/** Stored row → wire event. */
export function rowToEvent(row: { seq: number; ts: number; type: string; data: unknown }): CodeEvent {
  return { ...(row.data as object), seq: row.seq, ts: row.ts, type: row.type } as CodeEvent
}

/** Wire event → the `data` column (everything except seq/ts/type). */
export function eventData(e: CodeEvent): Record<string, unknown> {
  const { seq: _seq, ts: _ts, type: _type, ...rest } = e as CodeEvent & Record<string, unknown>
  return rest
}
