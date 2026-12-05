import type { ServerEvent } from './api'
import { attentionChannel, attentionCounts, textBetweenOf, type AttentionChannel } from './sessionMetrics'

/**
 * A "burst" is a contiguous run of events that should be presented as a single
 * row to the instructor. Typing events within ~2s of each other get folded
 * into a single typing burst. Pastes always stand alone — they're the signal.
 */
export type EventBurst = {
  /** Matches the recorded event source values (runtime emits 'input' for typing). */
  type: 'input' | 'paste' | 'drop' | 'ai' | 'history' | 'format' | 'blur' | 'focus' | 'unknown'
  /** Index of the first event this burst contains (into the original events[]) */
  startIdx: number
  /** Index of the last event (inclusive) */
  endIdx: number
  startTs: number
  endTs: number
  /** Number of underlying events folded in */
  count: number
  /** Sum of deltas (chars added minus chars removed) */
  totalDelta: number
  /** On an attention ('blur'/'focus') row: which channel recorded it
   *  (sessionMetrics attentionChannel). 'window' rows are the weaker signal
   *  and must not read as leaving the tab. */
  attention?: AttentionChannel
}

const GROUPING_GAP_MS = 2_000
/** Sources that never group — every occurrence is its own row. Attention
 *  events ('blur'/'focus') included: each departure and return is its own
 *  moment, and folding them would hide how many there were. */
const STANDALONE = new Set(['paste', 'drop', 'ai', 'blur', 'focus'])

export function aggregateEvents(events: ServerEvent[]): EventBurst[] {
  if (events.length === 0) return []
  const bursts: EventBurst[] = []
  let cur: EventBurst | null = null
  // A window-focus episode that is part of a tab departure (the tab hid while
  // the window was unfocused, nothing typed between) is that departure's
  // row, not a second one (sessionMetrics attentionCounts).
  const merged = events.some((e) => attentionChannel(e) === 'window')
    ? attentionCounts(events, textBetweenOf(events)).mergedWindowEvents
    : null

  for (let i = 0; i < events.length; i++) {
    const e = events[i]
    if (merged?.has(e)) continue
    const standalone = STANDALONE.has(e.source)
    const sameKind = cur && cur.type === e.source
    const closeInTime = cur && e.ts - cur.endTs <= GROUPING_GAP_MS
    if (!standalone && sameKind && closeInTime) {
      // Extend current burst
      cur!.endIdx = i
      cur!.endTs = e.ts
      cur!.count += 1
      cur!.totalDelta += e.delta
    } else {
      if (cur) bursts.push(cur)
      cur = {
        type: (e.source as EventBurst['type']) ?? 'unknown',
        startIdx: i,
        endIdx: i,
        startTs: e.ts,
        endTs: e.ts,
        count: 1,
        totalDelta: e.delta,
      }
      const channel = attentionChannel(e)
      if (channel) cur.attention = channel
    }
  }
  if (cur) bursts.push(cur)
  return bursts
}

export function fmtDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) {
    const rem = s % 60
    return rem === 0 ? `${m}m` : `${m}m ${rem}s`
  }
  const h = Math.floor(m / 60)
  if (h < 24) {
    const remM = m % 60
    return remM === 0 ? `${h}h` : `${h}h ${remM}m`
  }
  const d = Math.floor(h / 24)
  const remH = h % 24
  return remH === 0 ? `${d}d` : `${d}d ${remH}h`
}
