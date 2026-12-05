/**
 * The recorder's clock: one non-decreasing time source per session being
 * written in a tab (startSessionClock sets it from that session's own mark
 * when the tab switches to another document).
 *
 * Every reader of a session (the server replay, exports, the cohort view)
 * orders events by `ts` first. Raw Date.now() can step BACKWARDS while a tab
 * is open: a time-sync correction after sleep or wake, a manual clock fix,
 * dual-boot clock confusion. Events stamped after such a step sort before
 * the ones typed earlier, the replay applies them out of order and skips
 * steps, and the student is paused out of their own document on the next
 * open (replay_incomplete). Measured with the app's own replay: typing
 * " one two", stepping the clock back 30 s and typing " three" replayed as
 * "Intro. one two" with six steps skipped.
 *
 * recorderNow() = max(Date.now(), last + real time elapsed since last), where
 * the elapsed time comes from performance.now(), which never steps:
 *  - a forward jump (the laptop slept) takes the wall clock, so the time the
 *    student was away stays visible;
 *  - a backward step keeps advancing by the real time that passed, so the
 *    intervals between keystrokes stay true. Nothing collapses into a 0 ms
 *    burst that the typing analyses would read as scripted input.
 * Trade-off: after a step back, this tab's times run ahead of the corrected
 * wall clock by the size of the step. A reload does not end that by itself:
 * the session's high-water mark below carries the lead into the next tab,
 * and it wears off only once the wall clock passes the last recorded time
 * (enough real time away from the session). Near a deadline that can show
 * as the server's neutral "clock ahead" note.
 *
 * Reloads: a new tab's clock starts at Date.now(). If the device clock
 * stepped back while the tab was closed (or the previous tab ran ahead), new
 * events would sort before the ones already recorded. Each session's latest
 * recorded time is therefore kept in localStorage (one small key holding the
 * newest few sessions; edit events, attention events and snapshots all
 * count) and the recorder starts the clock from it when it starts on that
 * session (startSessionClock). A lead one session carries is never applied
 * to another session opened in the same tab. A different DEVICE with a slower clock is a
 * remaining gap that only the server can close.
 *
 * Every time the recorder writes goes through here: edit events, attention
 * events, snapshots, and the paste/drop stash in PasteCapture (whose time is
 * both the event's ts and the source's paste_ts, so that join still matches).
 */

let last = 0 // may be fractional; recorderNow() returns its floor
let lastPerf = 0

const perfNow = (): number | null =>
  typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : null

/** A non-decreasing integer millisecond timestamp for recorded events. */
export function recorderNow(): number {
  const wall = Date.now()
  const perf = perfNow()
  let next = wall
  if (last > 0) {
    // performance.now() is monotonic; clamp anyway (a test double, a browser
    // bug) so this clock can never go backwards.
    const elapsed = perf === null ? 0 : Math.max(0, perf - lastPerf)
    next = Math.max(wall, last + elapsed)
  }
  last = next
  if (perf !== null) lastPerf = perf
  return Math.floor(last)
}

/** The session the clock was last started on (startSessionClock). */
let clockSession: string | null = null

/**
 * Start the clock on `sessionId`, which the recorder is about to write.
 * Another session's lead must not carry over: a session that ran ahead of a
 * corrected wall clock (its high-water mark is in the future) would otherwise
 * stamp every event of the next document opened in this tab with that lead,
 * and save it into that document's own mark. So on a change of session the
 * clock is set from THIS session's mark (max(Date.now(), its mark)), not just
 * raised; starting again on the same session (a re-render, StrictMode) only
 * raises it, so a step back within the session keeps its order.
 */
export function startSessionClock(sessionId: string): void {
  const mark = Math.max(sessionHighWater(sessionId), written.get(sessionId) ?? 0)
  if (clockSession === sessionId) { raiseRecorderClock(mark); return }
  clockSession = sessionId
  last = mark > 0 ? mark : 0
  const perf = perfNow()
  lastPerf = perf ?? 0
}

/** Never issue a time below `ts` from now on (a session's last recorded time). */
export function raiseRecorderClock(ts: number): void {
  if (!Number.isFinite(ts) || ts <= last) return
  last = ts
  const perf = perfNow()
  if (perf !== null) lastPerf = perf
}

/** Tests only: forget this tab's clock, as a fresh tab would. */
export function resetRecorderClock(): void {
  last = 0
  lastPerf = 0
  clockSession = null
  written.clear()
}

// ── Per-session high-water mark across reloads ──────────────────────────────
const HIGH_WATER_KEY = 'drafttrace-recorder-clock'
/** Sessions remembered. Only the session being written matters; a few are
 *  kept so switching between documents keeps each one's mark. */
const HIGH_WATER_SESSIONS = 20

type Marks = Record<string, number>
function readMarks(): Marks {
  try {
    const raw = localStorage.getItem(HIGH_WATER_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Marks = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isSafeInteger(v) && v > 0) out[k] = v
    }
    return out
  } catch { return {} }
}

/** The last time this browser recorded for this session (0 when unknown). */
export function sessionHighWater(sessionId: string): number {
  return readMarks()[sessionId] ?? 0
}

const written = new Map<string, number>()
/** Remember that this session recorded an event at `ts`. Best effort: storage
 *  that is full, blocked or missing only loses the cross-reload guard. */
export function noteRecordedAt(sessionId: string, ts: number): void {
  if ((written.get(sessionId) ?? 0) >= ts) return
  written.set(sessionId, ts)
  try {
    const marks = readMarks()
    if ((marks[sessionId] ?? 0) >= ts) return
    marks[sessionId] = ts
    const keep = Object.entries(marks).sort((a, b) => b[1] - a[1]).slice(0, HIGH_WATER_SESSIONS)
    localStorage.setItem(HIGH_WATER_KEY, JSON.stringify(Object.fromEntries(keep)))
  } catch { /* best effort */ }
}

// ── Per-tab event sequence ──────────────────────────────────────────────────
// Random 44-bit base per TAB plus a counter. Time-based bases collide when
// two tabs share a resumed session and emit in the same millisecond (the
// dedupe index would silently drop one tab's event). Random bases make a
// cross-tab collision ~2^-44 instead of "same millisecond"; within a tab the
// counter keeps every seq unique, and drained durable-queue events carry the
// seq they were minted with, so retry dedupe still works across reloads.
// Shared by the live recorder and the recovery drain (a set-aside marker
// that needs a fresh seq takes it from here), so the two never collide.
const seqBase = Math.floor(Math.random() * 2 ** 44) * 256
let seqCounter = 0
export function nextClientSeq(): number {
  seqCounter += 1
  return seqBase + seqCounter
}
