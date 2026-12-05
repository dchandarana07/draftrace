/**
 * Puts the Ask AI conversation on the writing timeline, and links each Ask AI
 * insert to the saved answer it came from. Derived when the report is read:
 * nothing here is stored, and nothing here changes the recorded events (they
 * drive replay, provenance and every metric, so chat never enters them).
 *
 * Two clocks are involved:
 *  - events.ts is the student's DEVICE clock (when the edit happened there);
 *  - events.receivedAt and chat_messages.createdAt are the SERVER clock
 *    (when a batch of edits arrived; when a question was received or an
 *    answer was saved — answers are saved before they are shown).
 *
 * The recorder sends edits in batches every couple of seconds, and every row
 * of one batch shares one receivedAt. For a batch, receivedAt − (latest ts in
 * it) = (server clock − device clock) + (time the batch waited to be sent and
 * travelled). The wait is never negative, so each batch gives an upper bound
 * on the clock difference, and an honest steady session gives many bounds a
 * second or two apart. We take the lowest bound that at least
 * CLOCK_MIN_BATCHES batches agree with (within CLOCK_AGREE_MS): one odd device
 * timestamp cannot drag it, and batches that arrived late (closed lid, flaky
 * network, recovered after a reload) only add higher bounds, which are
 * ignored. Because the estimate is an upper bound, a chat turn can only move
 * EARLIER by the leftover wait — so an insert never appears before the answer
 * it came from.
 *
 * When there are not enough receipt times (recordings made before receivedAt
 * existed all share the one backfilled value), chat stays on server time and
 * the clock basis says so; the UI must then say placement is approximate.
 *
 * The lowest agreed bound is wrong for turns on the far side of a device
 * clock step (a laptop that resyncs its clock after waking): the batches
 * before and after the step agree on two different bounds, and the lower one
 * wins everywhere. The offset is not switched (delayed uploads can form a
 * second group of bounds in an honest session too); instead, when a turn's
 * batches split into two such groups received one after the other, the turn
 * is marked uncertain by the gap between them (ClockEstimate.uncertainMs).
 *
 * Pure: no React, no DOM, no fetch — the server export imports it.
 */
import { fmtDuration } from './aggregate'
import {
  AI_MATCH_MIN_CHARS, containedInAnswer, EchoAccumulator, ECHO_WINDOW_CHARS, echoFromHits, echoHits, echoProbe, looseAiText,
  normalizeAiText, windowHashes, type EchoHits, type EchoProbe,
} from './aiTextMatch'

export type TimeLike = string | number | Date | null | undefined

export type AlignableEvent = {
  id: number
  ts: number
  source: string
  steps: unknown
  receivedAt?: TimeLike
}

export type AlignableMessage = {
  id: string
  role: string
  content: string
  createdAt: TimeLike
}

/** Batches whose estimates must agree, and how closely. */
export const CLOCK_MIN_BATCHES = 3
export const CLOCK_AGREE_MS = 5_000
/** A chat turn is placed with the batches received around it, so a device
 *  clock that was changed mid-session moves only the turns near the change. */
export const CLOCK_LOCAL_WINDOW_MS = 10 * 60_000
/** Server-side slack for "answer saved before the insert reached the server"
 *  (both are the same database clock; this only absorbs rounding). */
const LINK_SLACK_MS = 1_000

export type ClockBasis = 'device_corrected' | 'server'

export type ClockEstimate = {
  /** device_corrected: chat times were moved onto the device clock.
   *  server: no usable receipt times, chat stays on server time. */
  basis: ClockBasis
  /** Server clock minus device clock, ms (0 on the server basis). */
  offsetMs: number
  /** Distinct receipt batches the estimate could draw on. */
  batches: number
  /** Present only when the batches split into two agreeing groups, one
   *  received entirely before the other (a device clock change, or a long
   *  run of delayed uploads): placement may be off by up to this much. */
  uncertainMs?: number
}

export function toMs(t: TimeLike): number | null {
  if (t == null) return null
  const ms = t instanceof Date ? t.getTime() : typeof t === 'number' ? t : Date.parse(t)
  return Number.isFinite(ms) ? ms : null
}

type Batch = { receivedMs: number; lagMs: number }

function receiptBatches(events: readonly AlignableEvent[]): Batch[] {
  const latest = new Map<number, number>()
  for (const e of events) {
    const r = toMs(e.receivedAt)
    if (r == null || !Number.isFinite(e.ts)) continue
    const prev = latest.get(r)
    if (prev === undefined || e.ts > prev) latest.set(r, e.ts)
  }
  return [...latest].map(([receivedMs, maxTs]) => ({ receivedMs, lagMs: receivedMs - maxTs }))
}

/** The lowest lag that CLOCK_MIN_BATCHES lags agree with, or null. */
function lowestAgreedLag(lags: number[]): number | null {
  if (lags.length < CLOCK_MIN_BATCHES) return null
  const s = [...lags].sort((a, b) => a - b)
  let j = 0
  for (let i = 0; i < s.length; i++) {
    if (j < i) j = i
    while (j + 1 < s.length && s[j + 1] - s[i] <= CLOCK_AGREE_MS) j++
    if (j - i + 1 >= CLOCK_MIN_BATCHES) return s[i]
  }
  return null
}

/**
 * The gap between the chosen bound `off` and a second agreeing group of
 * bounds above it, when the two groups were received one entirely after the
 * other; null otherwise. Interleaved groups are the usual honest pattern
 * (late uploads among on-time ones) and are not flagged.
 */
function stepGap(batches: readonly Batch[], off: number): number | null {
  const low = batches.filter((b) => b.lagMs >= off && b.lagMs - off <= CLOCK_AGREE_MS)
  const above = batches.filter((b) => b.lagMs - off > CLOCK_AGREE_MS)
  const second = lowestAgreedLag(above.map((b) => b.lagMs))
  if (second == null || low.length === 0) return null
  const high = above.filter((b) => b.lagMs >= second && b.lagMs - second <= CLOCK_AGREE_MS)
  const lo = low.map((b) => b.receivedMs)
  const hi = high.map((b) => b.receivedMs)
  const separated = Math.max(...lo) < Math.min(...hi) || Math.max(...hi) < Math.min(...lo)
  return separated ? second - off : null
}

function corrected(batches: Batch[], off: number): ClockEstimate {
  const est: ClockEstimate = { basis: 'device_corrected', offsetMs: off, batches: batches.length }
  const gap = stepGap(batches, off)
  if (gap != null) est.uncertainMs = gap
  return est
}

function estimateFrom(batches: Batch[], atServerMs?: number): ClockEstimate {
  if (atServerMs != null && Number.isFinite(atServerMs)) {
    const local = batches.filter((b) => Math.abs(b.receivedMs - atServerMs) <= CLOCK_LOCAL_WINDOW_MS)
    const off = lowestAgreedLag(local.map((b) => b.lagMs))
    if (off != null) return corrected(local, off)
  }
  const off = lowestAgreedLag(batches.map((b) => b.lagMs))
  return off == null
    ? { basis: 'server', offsetMs: 0, batches: batches.length }
    : corrected(batches, off)
}

/**
 * Server-minus-device clock difference for this recording. With atServerMs,
 * prefer the batches received within CLOCK_LOCAL_WINDOW_MS of that moment.
 */
export function estimateClockOffset(events: readonly AlignableEvent[], atServerMs?: number): ClockEstimate {
  return estimateFrom(receiptBatches(events), atServerMs)
}

// ── Insert text ─────────────────────────────────────────────────────────────

function nodeText(node: unknown): string {
  if (!node || typeof node !== 'object') return ''
  const n = node as { type?: unknown; text?: unknown; content?: unknown }
  if (typeof n.text === 'string') return n.text
  if (n.type === 'hardBreak') return ' '
  if (!Array.isArray(n.content)) return ''
  return childrenText(n.content)
}

function childrenText(children: unknown[]): string {
  // Blocks (children with their own content) are joined by a space so
  // "item one" + "item two" never glue into "item oneitem two".
  const blocks = children.some((c) => !!c && typeof c === 'object' && Array.isArray((c as { content?: unknown }).content))
  return children.map(nodeText).join(blocks ? ' ' : '')
}

/**
 * Plain text an event inserted, across all its steps and nested blocks (a
 * multi-paragraph paste is a slice of paragraphs, not top-level text). Kept
 * separate from sessionMetrics.insertedText on purpose: that one reads only
 * top-level text and the metrics depend on it staying that way.
 */
export function insertedTextDeep(steps: unknown): string {
  if (!Array.isArray(steps)) return ''
  const parts: string[] = []
  for (const step of steps) {
    if (!step || typeof step !== 'object') continue
    const content = (step as { slice?: { content?: unknown } }).slice?.content
    if (Array.isArray(content)) parts.push(childrenText(content))
  }
  return parts.join(' ')
}

// ── Turns and links ─────────────────────────────────────────────────────────

export type AlignedTurn = {
  id: string
  role: 'user' | 'assistant' | 'other'
  content: string
  /** Server time: when the question was received / the answer was saved. */
  serverMs: number
  /** The same moment on the edit log's (device) clock. Pass it to the replay
   *  seek to land on the document as it was at that moment. */
  alignedMs: number
  basis: ClockBasis
  offsetMs: number
  /** Last edit before this turn (index into events), -1 = before the first. */
  afterIdx: number
  /** Time since the first edit; negative = before it; null without edits. */
  elapsedMs: number | null
  /** Position across the first-to-last edit span, 0..1. */
  fraction: number
  /** user: 1-based question number. assistant: the number of the question it
   *  answers (null when it follows no question). */
  promptNo: number | null
  /** user: the saved answer that followed (null: none was saved). */
  replyId: string | null
  /** user: server time from question to saved answer. */
  replyAfterMs: number | null
  /** assistant: the question it answers. */
  questionId: string | null
  /** assistant: Ask AI insert events whose text matches this answer. */
  insertEventIds: number[]
  /** Present only when this turn's placement is uncertain (ClockEstimate.uncertainMs). */
  clockUncertainMs?: number
}

export type AiInsertLink = {
  eventId: number
  eventIdx: number
  /** The saved answer containing the inserted text; null when none does. */
  messageId: string | null
  promptNo: number | null
  /** How many saved answers contain this text (more than 1: ambiguous). */
  candidates: number
  /** Answers that contain this text but were all saved AFTER the insert
   *  reached the server, so none can be its source (answers are saved before
   *  they are shown). Set only when receipt times are trusted and no matching
   *  answer came earlier; messageId is then null. 0 otherwise. */
  laterMatches: number
  /** Present only when the inserted text appears, in whole or in part, in
   *  the student's own questions asked before that answer
   *  (aiTextMatch.echoOfQuestion), and the questions held it before the
   *  earlier answers did (questionEcho): the number of the question holding
   *  the most of it. Says only where else the text appears, not where it
   *  came from. Context only: the event's category is unchanged. */
  echoesQuestion?: number
  /** With echoesQuestion: share of the text found in those questions, 0..1.
   *  Can be small (one long verbatim run marks a longer text), so the notes
   *  say "part of this text" below 0.9. */
  echoShare?: number
}

export type InteractionAlignment = {
  /** The recording-wide estimate; individual turns may use a local one. */
  clock: ClockEstimate
  /** Chat turns in server order (createdAt, then id). */
  turns: AlignedTurn[]
  turnById: Map<string, AlignedTurn>
  questions: number
  /** One entry per Ask AI ('ai') event, keyed by event id. */
  links: Map<number, AiInsertLink>
}

/** Number of events with ts < t (events are in ts order, as the API sends them). */
function countBefore(events: readonly AlignableEvent[], t: number): number {
  let lo = 0
  let hi = events.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (events[mid].ts < t) lo = mid + 1
    else hi = mid
  }
  return lo
}

type Turn = { role: 'user' | 'assistant'; content: string; loose: string; promptNo: number | null }

type Answer = {
  id: string; serverMs: number; promptNo: number | null; norm: string; loose: string
  /** How many turns (of the shared list, server order) were saved before
   *  this answer: the turns the echo check compares. */
  before: number
}

/** One inserted text compared with the transcript's turns, each turn at most
 *  once (cached), and only turns that share a window with it are scanned. */
type EchoCompare = { probe: EchoProbe; at: (turn: number) => EchoHits }

/**
 * The question an Ask AI insert's text also appears in, or null. The text
 * must be mostly in the questions asked before its answer (echoOfQuestion),
 * and the student's questions must have held it before the answers did.
 * Walking the turns before the answer in order, the questions so far and the
 * answers so far are each compared with the text (together, so text split
 * over several turns counts); whichever side holds it first decides. When
 * earlier ANSWERS held it first, a question only quoted them (answer 1
 * defines X, question 2 quotes it, answer 2 repeats it; or three answers
 * each give part of X and a question recombines them) and nothing is noted.
 * The question named is the one, of those so far, that holds the most text.
 */
function questionEcho(cmp: EchoCompare, turns: readonly Turn[], before: number): { promptNo: number; share: number } | null {
  const asked: number[] = []
  for (let i = 0; i < before; i++) if (turns[i].role === 'user') asked.push(i)
  if (asked.length === 0) return null
  const echo = echoFromHits(cmp.probe, asked.map(cmp.at))
  if (!echo) return null
  // Each side's turns so far, added once each (EchoAccumulator).
  const users = new EchoAccumulator(cmp.probe)
  const userIdx: number[] = []
  const answers = new EchoAccumulator(cmp.probe)
  for (let i = 0; i < before; i++) {
    const h = cmp.at(i)
    if (!h.whole && !h.hit) continue // holds none of it: changes nothing
    if (turns[i].role === 'assistant') {
      answers.add(h)
      if (answers.result()) return null
    } else {
      users.add(h)
      userIdx.push(i)
      const e = users.result()
      if (!e) continue
      const promptNo = turns[userIdx[e.index]].promptNo
      return promptNo != null ? { promptNo, share: echo.share } : null
    }
  }
  return null
}

// One pass over the transcript finds, for every insert at once, the turns
// that share a window with it (windowHashes). Only those turns are compared
// exactly (echoHits), so a long transcript is read once rather than once per
// insert. A hash collision only costs an exact comparison that finds nothing.
/** Per insert (by index into `probes`), the turns sharing a window with it. */
function turnsSharingWindows(texts: readonly string[], turns: readonly Turn[], upTo: number): Array<Set<number>> {
  const out = texts.map(() => new Set<number>())
  const byHash = new Map<number, number[]>()
  texts.forEach((t, k) => {
    windowHashes(t, (h) => {
      const list = byHash.get(h)
      if (!list) byHash.set(h, [k])
      else if (list[list.length - 1] !== k) list.push(k)
    })
  })
  if (byHash.size === 0) return out
  for (let i = 0; i < upTo; i++) {
    windowHashes(turns[i].loose, (h) => {
      const list = byHash.get(h)
      if (list) for (const k of list) out[k].add(i)
    })
  }
  return out
}

function matches(insNorm: string, insLoose: string, a: Answer): boolean {
  if (!insNorm) return false
  if (a.norm === insNorm || containedInAnswer(insNorm, a.norm)) return true
  // Formatting lost in a paste (bullets, quotes, line breaks): compare letters
  // and digits only. Only ever MORE permissive than the recorder's rule.
  if (!insLoose) return false
  return a.loose === insLoose || (insLoose.length >= AI_MATCH_MIN_CHARS && a.loose.includes(insLoose))
}

/**
 * Link every Ask AI insert to the saved answer whose text contains it. The
 * match is by text; timing breaks ties between answers with the same text
 * (the latest answer saved before the insert reached the server). Timing
 * unlinks a text match in one case only: receipt times are trusted and every
 * matching answer was saved after the insert reached the server. Such an
 * answer cannot be the source, so the link stays empty (laterMatches counts
 * them) and the answer keeps its own place on the timeline.
 *
 * trustReceipts: false when the recording's receipt times are not usable
 * (recordings from before receivedAt existed carry one backfilled value,
 * later than every answer). Ties then go to the EARLIEST matching answer, the
 * one that can only have been saved before the insert.
 */
export function linkAiInserts(
  events: readonly AlignableEvent[],
  turns: ReadonlyArray<Pick<AlignedTurn, 'id' | 'role' | 'content' | 'serverMs' | 'promptNo'>>,
  { trustReceipts = true }: { trustReceipts?: boolean } = {},
): Map<number, AiInsertLink> {
  const answers: Answer[] = []
  const seen: Turn[] = []
  for (const t of turns) {
    if (t.role === 'assistant') {
      answers.push({ id: t.id, serverMs: t.serverMs, promptNo: t.promptNo, norm: normalizeAiText(t.content), loose: looseAiText(t.content), before: seen.length })
    }
    if (t.role === 'user' || t.role === 'assistant') seen.push({ role: t.role, content: t.content, loose: looseAiText(t.content), promptNo: t.promptNo })
  }
  const links = new Map<number, AiInsertLink>()
  const linked: Array<{ link: AiInsertLink; text: string; before: number }> = []
  events.forEach((e, idx) => {
    if (e.source !== 'ai') return
    let text = ''
    try {
      text = insertedTextDeep(e.steps)
    } catch {
      text = ''
    }
    const insNorm = normalizeAiText(text)
    const insLoose = looseAiText(text)
    const cands = answers.filter((a) => matches(insNorm, insLoose, a))
    let chosen: Answer | undefined
    let laterMatches = 0
    if (cands.length > 0) {
      const recv = trustReceipts ? toMs(e.receivedAt) : null
      if (recv == null) {
        chosen = cands[0]
      } else {
        const before = cands.filter((a) => a.serverMs <= recv + LINK_SLACK_MS)
        chosen = before[before.length - 1]
        if (!chosen) laterMatches = cands.length
      }
    }
    const link: AiInsertLink = {
      eventId: e.id,
      eventIdx: idx,
      messageId: chosen?.id ?? null,
      promptNo: chosen?.promptNo ?? null,
      candidates: cands.length,
      laterMatches,
    }
    if (chosen) linked.push({ link, text, before: chosen.before })
    links.set(e.id, link)
  })
  // The echo note (questionEcho), for inserts linked to an answer.
  const texts = linked.map((l) => looseAiText(l.text))
  const upTo = linked.reduce((m, l) => Math.max(m, l.before), 0)
  const sharing = turnsSharingWindows(texts, seen, upTo)
  linked.forEach(({ link, text, before }, k) => {
    // A text of a window or more can only be in a turn it shares a window
    // with: none shared, no echo, nothing more to compare.
    if (texts[k].length >= ECHO_WINDOW_CHARS && sharing[k].size === 0) return
    const probe = echoProbe(text)
    if (!probe) return
    const cache = new Map<number, EchoHits>()
    const none = (i: number): EchoHits => ({ q: seen[i].loose, whole: false, hit: null })
    const at = (i: number): EchoHits => {
      let h = cache.get(i)
      if (!h) {
        // A text of a window or more is inside a turn only if they share a
        // window; a shorter one is checked whole.
        h = probe.windows && !sharing[k].has(i) ? none(i) : echoHits(probe, seen[i].loose)
        cache.set(i, h)
      }
      return h
    }
    const echo = questionEcho({ probe, at }, seen, before)
    if (echo) {
      link.echoesQuestion = echo.promptNo
      link.echoShare = echo.share
    }
  })
  return links
}

/**
 * Place every chat turn on the edit log and link the Ask AI inserts.
 * `events` must be in ts order (the instructor API sends them that way).
 */
export function alignInteraction(
  events: readonly AlignableEvent[],
  messages: readonly AlignableMessage[],
): InteractionAlignment {
  const batches = receiptBatches(events)
  const clock = estimateFrom(batches)

  // Server order. The API already sorts by (createdAt, id); a stable sort
  // keeps that and tolerates unsorted input. A row without a usable time
  // keeps the time of the row before it rather than being dropped.
  let prevMs = events[0]?.ts ?? 0
  const ordered = messages
    .map((m, i) => {
      const ms = toMs(m.createdAt) ?? prevMs
      prevMs = ms
      return { m, i, ms }
    })
    .sort((a, b) => a.ms - b.ms || a.i - b.i)

  const turns: AlignedTurn[] = []
  let questions = 0
  let question: AlignedTurn | null = null
  for (const { m, ms } of ordered) {
    const est = clock.basis === 'server' ? clock : estimateFrom(batches, ms)
    const role: AlignedTurn['role'] = m.role === 'user' ? 'user' : m.role === 'assistant' ? 'assistant' : 'other'
    const turn: AlignedTurn = {
      id: m.id,
      role,
      content: m.content,
      serverMs: ms,
      alignedMs: ms - est.offsetMs,
      basis: est.basis,
      offsetMs: est.offsetMs,
      afterIdx: -1,
      elapsedMs: null,
      fraction: 0,
      promptNo: null,
      replyId: null,
      replyAfterMs: null,
      questionId: null,
      insertEventIds: [],
    }
    if (est.uncertainMs != null) turn.clockUncertainMs = est.uncertainMs
    if (role === 'user') {
      questions += 1
      turn.promptNo = questions
      question = turn
    } else if (role === 'assistant' && question) {
      turn.promptNo = question.promptNo
      turn.questionId = question.id
      if (question.replyId == null) {
        question.replyId = turn.id
        question.replyAfterMs = Math.max(0, ms - question.serverMs)
      }
    }
    turns.push(turn)
  }

  // Local offsets can differ between turns; keep the turns in server order
  // on the timeline (a later turn is never placed before an earlier one).
  for (let i = 1; i < turns.length; i++) {
    if (turns[i].alignedMs < turns[i - 1].alignedMs) turns[i].alignedMs = turns[i - 1].alignedMs
  }

  const turnById = new Map(turns.map((t) => [t.id, t]))
  const links = linkAiInserts(events, turns, { trustReceipts: clock.basis !== 'server' })

  // An answer is always placed before an insert taken from it. The estimate
  // already guarantees this on a corrected clock; on the server basis (no
  // receipt times) it is enforced here. Earlier turns follow so the order holds.
  for (const link of links.values()) {
    if (!link.messageId) continue
    const t = turnById.get(link.messageId)
    if (!t) continue
    t.insertEventIds.push(link.eventId)
    const insTs = events[link.eventIdx].ts
    if (t.alignedMs > insTs) t.alignedMs = insTs
  }
  for (let i = turns.length - 2; i >= 0; i--) {
    if (turns[i].alignedMs > turns[i + 1].alignedMs) turns[i].alignedMs = turns[i + 1].alignedMs
  }

  const first = events[0]?.ts
  const last = events[events.length - 1]?.ts
  const span = first != null && last != null ? last - first : 0
  for (const t of turns) {
    t.afterIdx = countBefore(events, t.alignedMs) - 1
    t.elapsedMs = first == null ? null : t.alignedMs - first
    t.fraction = first == null || span <= 0 ? 0 : Math.max(0, Math.min(1, (t.alignedMs - first) / span))
  }

  return { clock, turns, turnById, questions, links }
}

// ── Display helpers ─────────────────────────────────────────────────────────

/** "12m 4s in", "at the start", "before the first edit". */
export function fmtElapsed(ms: number | null): string {
  if (ms == null) return '—'
  if (ms < 0) return 'before the first edit'
  if (ms < 1000) return 'at the start'
  return `${fmtDuration(ms)} in`
}

/** First line of a message, cut to about n characters. */
export function preview(text: string, n = 60): string {
  const t = text.replace(/\s+/g, ' ').trim()
  return t.length <= n ? t : `${t.slice(0, n - 1).trimEnd()}…`
}

/** A plain description of the clock offset, e.g. "3 min behind". */
export function describeOffset(offsetMs: number): string {
  // offset = server − device: positive means the device clock was behind.
  const dir = offsetMs > 0 ? 'behind' : 'ahead of'
  return `${fmtDuration(Math.abs(Math.round(offsetMs / 1000) * 1000))} ${dir}`
}

/** Questions placed at or before replay index `idx`, in order. */
export function questionsUpTo(turns: readonly AlignedTurn[], idx: number): AlignedTurn[] {
  return turns.filter((t) => t.role === 'user' && t.afterIdx <= idx)
}
