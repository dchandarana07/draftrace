/**
 * Time for the workspace: the server's clock (the deadline is the server's),
 * and how the time left is written. DOM-free.
 */

/** Offset to add to Date.now() to get the server's time, from one reply.
 *  The reply was made somewhere between sending and receiving; the middle is
 *  the best guess. */
export function serverOffset(serverNow: number, sentAt: number, receivedAt: number): number {
  return serverNow - Math.round((sentAt + receivedAt) / 2)
}

/** When the attempt's time is over: the timed deadline or the assignment's
 *  closing time, whichever is first. Milliseconds on the server's clock. */
export function endsAt(deadlineAt: string | null, lockAt: string | null): number | null {
  const times = [deadlineAt, lockAt].map((t) => (t ? new Date(t).getTime() : NaN)).filter((t) => Number.isFinite(t))
  return times.length ? Math.min(...times) : null
}

export type TimeLeft = {
  text: string
  /** Wording for assistive technology ("12 minutes left"). */
  spoken: string
  tone: 'plain' | 'soon' | 'urgent'
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

/** How the time left is shown. More than three hours left is not shown. */
export function timeLeft(ms: number): TimeLeft | null {
  if (ms > 3 * 3600_000) return null
  const s = Math.max(0, Math.ceil(ms / 1000))
  if (s === 0) return { text: 'Time is up', spoken: 'Time is up', tone: 'urgent' }
  const tone = s <= 60 ? 'urgent' : s <= 5 * 60 ? 'soon' : 'plain'
  if (s < 10 * 60) {
    const m = Math.floor(s / 60)
    const r = s % 60
    return { text: `${m}:${String(r).padStart(2, '0')} left`, spoken: m ? `${plural(m, 'minute')} left` : `${plural(r, 'second')} left`, tone }
  }
  const min = Math.ceil(s / 60)
  if (min < 60) return { text: `${min} min left`, spoken: `${plural(min, 'minute')} left`, tone }
  const h = Math.floor(min / 60)
  const m = min % 60
  return { text: m ? `${h} h ${m} min left` : `${h} h left`, spoken: `${plural(h, 'hour')}${m ? ` ${plural(m, 'minute')}` : ''} left`, tone }
}

/** Minute marks at which the time left is announced to screen readers. */
export const ANNOUNCE_AT_MIN = [30, 10, 5, 1]

/**
 * The announcement due when the time left drops from `beforeMs` to `nowMs`,
 * if any: when it passes one of the marks, the time actually left (so a jump
 * past several marks at once, after the computer slept or the clock was
 * corrected, says where the clock is, not the first mark it passed). On the
 * first reading (`beforeMs` not a number of milliseconds, as when the page
 * opens), the time actually left when it is within the first mark (a 1-minute
 * attempt hears "58 seconds left.", never "30 minutes left."), else nothing.
 */
export function announcement(beforeMs: number, nowMs: number): string | null {
  if (nowMs <= 0) return null
  const first = !Number.isFinite(beforeMs)
  if (first && nowMs > ANNOUNCE_AT_MIN[0] * 60_000) return null
  if (!first && !ANNOUNCE_AT_MIN.some((m) => beforeMs > m * 60_000 && nowMs <= m * 60_000)) return null
  const t = timeLeft(nowMs)
  return t ? `${t.spoken}.` : null
}
