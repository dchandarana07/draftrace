/**
 * Session-level writing-process metrics (Phase C).
 *
 * Computed in a single pass over the raw event log. Definitions and thresholds
 * are drawn from the keystroke-logging literature:
 *   - 2000ms cognitive-pause threshold (Inputlog default; Chenoweth & Hayes 2001)
 *   - P-bursts = production episodes terminated by a >=2s pause (Crossley EDM 2024)
 *   - Pause LOCATION taxonomy within/before word/sentence/paragraph (Wengelin 2006):
 *       pauses before sentences/paragraphs read as planning; pauses WITHIN words
 *       read as transcription/spelling effort or chunked copying.
 *   - Non-linear edits ~ Inputlog "breaks" / trailing (distant) revisions
 *     (Leijten & Van Waes 2013): jumping back to edit earlier text.
 *   - CPM/WPM = production rate over PROCESS text (Inputlog).
 *
 * Reliability: short sessions can't support stable rate/variance metrics, so we
 * gate "measurable" on a floor (Allen et al. 2016 used 25-min essays). Below the
 * floor we still show raw counts but flag them as low-confidence.
 */
import type { ServerEvent } from './api'

const COGNITIVE_PAUSE_MS = 2000 // planning-pause threshold
const ACTIVE_GAP_CAP_MS = 30_000 // gaps longer than this aren't "active writing"
const SITTING_GAP_MS = 180_000 // >3 min away = a new sitting
const JUMP_THRESHOLD = 12 // cursor move (chars) that counts as a non-linear edit
const FLOOR_TYPED_CHARS = 150
const FLOOR_ACTIVE_MS = 120_000 // 2 min

export type PauseLocation = 'withinWord' | 'beforeWord' | 'beforeSentence' | 'beforeParagraph'
/** The pauseLocations buckets: the four locations, plus pauses right after a
 *  deletion or undo, where the character before the cursor is not known. */
export type PausePlace = PauseLocation | 'afterDeletion'

export type SessionMetrics = {
  /** Passes the reliability floor (enough typing + time for stable rates). */
  measurable: boolean
  typedChars: number
  pasteChars: number
  revisions: number
  /** Characters removed by typing edits and undo/redo, including text replaced
   *  by typing over a selection (see removedChars). `revisions` counts
   *  deleting EVENTS, so one select-and-delete of a paragraph and one
   *  Backspace both count 1 there; this is the amount of text actually
   *  reworked. Formatting (bold, headings, lists,
   *  quotes) removes no text and adds nothing here; a deletion that crosses a
   *  list-item or quote boundary counts at least its text: a few boundary
   *  tokens more per whole block inside the selection and per nesting level
   *  the two ends share (never fewer — see replaceAroundRemoved). */
  deletedChars: number
  activeMs: number
  elapsedMs: number
  /** Typed words per minute of TYPING: typedChars / 5 over the summed gaps
   *  under 30 s that end on a typed edit. Not activeMs, which also counts
   *  gaps ending on a paste, an Ask AI insert or an undo, so
   *  typedChars / 5 / (activeMs in minutes) is lower whenever the student
   *  did anything but type. */
  wpm: number
  pBurstCount: number
  pBurstMeanChars: number
  pBurstMaxChars: number
  planningPauses: number
  /** Planning pauses by the character before the cursor, original stream
   *  rule: only typed input moves that character, and a pause right after a
   *  deletion (character unknown) or after a paste or Ask AI insert (the
   *  character typed before it) is read as within a word. Kept unchanged
   *  because Flag A's ESL guard reads it (typeDetection.ts eslLike) and the
   *  export's pauses_* rows report it. Shown to people: pauseLocations. */
  pauses: Record<PauseLocation, number>
  /** Where planning pauses fell, for display: the character before the
   *  cursor after typing, a paste, a drop, an Ask AI insert or an undo/redo;
   *  a pause right after a deletion (character unknown) is its own bucket.
   *  Sums to planningPauses, as `pauses` does. */
  pauseLocations: Record<PausePlace, number>
  /** Non-linear edits: typed edits that start more than JUMP_THRESHOLD
   *  characters away from where the previous edit left the cursor (the end
   *  of what it inserted), i.e. jumps to edit text elsewhere (trailing
   *  revisions). Typing on at the end of a paste, an Ask AI insert or a
   *  dictated chunk is not a jump; an edit whose range reaches the cursor
   *  (selecting back from it and deleting) is not one either. */
  nonLinearEdits: number
  /** 1 + number of long (>3 min) gaps. */
  sittings: number
  longestGapMs: number
  /** Attention context (from 'blur'/'focus' events): how many times the
   *  writing tab was hidden (switched tab, minimized, screen locked), and
   *  total time away. Counts visibility events (attention: 'visibility',
   *  builds from 2026-11-18) and unmarked events from older builds, which also
   *  counted the window losing focus, so an old session reads as it always
   *  did. Never window-only events (windowFocusLosses). Context, never a
   *  verdict: checking the assignment sheet and opening ChatGPT look
   *  identical here. */
  focusLosses: number
  /** Time away over the departures whose return was recorded. A departure
   *  with no recorded return (the page was reloaded or closed, or the
   *  attempt ended away) adds nothing: its time is unknown, not 0. */
  awayMs: number
  /** Of focusLosses: departures recorded as the page itself being reloaded
   *  or closed (a blur the recorder marked `unload`, kept by the server in
   *  detection_payload.unload) with no recorded return. Their time away is
   *  unknown and is not in awayMs. 0 for builds before the marker. */
  reloads: number
  /** Weaker, secondary context: times the browser window lost focus while
   *  the writing tab stayed visible (attention: 'window', builds from
   *  2026-11-18), and that time minus any time the tab was also hidden. OS
   *  dictation, input tools, screen readers, a password-manager prompt, a
   *  click on the LMS page around the editor and a window placed beside the
   *  browser all cause it. Never evidence of anything. */
  windowFocusLosses: number
  windowAwayMs: number
  /** Which recorder definition the attention events come from (see
   *  attentionDefinition); null when the session has none. */
  attentionDefinition: AttentionDefinition | null
  /** Characters inserted by Ask AI ('ai' events): neither typed nor pasted,
   *  but part of the document total, so paste % (paste / total) is not
   *  inflated for a student who used the assistant. */
  aiChars: number
}

/** Pull inserted plain text out of a ReplaceStep-style step JSON (no schema needed). */
export function insertedText(stepJson: unknown): string {
  if (!stepJson || typeof stepJson !== 'object') return ''
  const slice = (stepJson as { slice?: { content?: unknown } }).slice
  const content = slice?.content
  if (!Array.isArray(content)) return ''
  let t = ''
  for (const node of content) {
    if (node && typeof node === 'object') {
      const n = node as { type?: string; text?: string }
      if (n.type === 'text' && typeof n.text === 'string') t += n.text
    }
  }
  return t
}

/**
 * All the text a step inserted, including text inside the blocks of a
 * multi-paragraph slice (insertedText reads top-level text nodes only, which
 * is what typed input produces and what the typing metrics and both
 * advisories count). Block boundaries add nothing. Used for the export's
 * per-edit chars_added and for the character a paste or insert ends with.
 */
export function sliceText(stepJson: unknown): string {
  if (!stepJson || typeof stepJson !== 'object') return ''
  const content = (stepJson as { slice?: { content?: unknown } }).slice?.content
  return Array.isArray(content) ? nodesText(content, 0) : ''
}
function nodesText(nodes: unknown[], depth: number): string {
  if (depth > 64) return ''
  let t = ''
  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue
    const n = node as { type?: unknown; text?: unknown; content?: unknown }
    if (n.type === 'text' && typeof n.text === 'string') t += n.text
    else if (Array.isArray(n.content)) t += nodesText(n.content, depth + 1)
  }
  return t
}

function firstFrom(stepJson: unknown): number | null {
  if (!stepJson || typeof stepJson !== 'object') return null
  const from = (stepJson as { from?: unknown }).from
  return typeof from === 'number' ? from : null
}

/** The document range a step touches: from..to, or from..from when the
 *  record has no `to`. */
function editRange(stepJson: unknown): { from: number; to: number } | null {
  const from = firstFrom(stepJson)
  if (from == null) return null
  const to = (stepJson as { to?: unknown }).to
  return { from, to: typeof to === 'number' && to >= from ? to : from }
}

type Span = { from: number; to: number }
/** How far apart two ranges are (0 when they touch or overlap). */
function gapBetween(a: Span, b: Span): number {
  return Math.max(0, a.from - b.to, b.from - a.to)
}

/**
 * Where an edit leaves the cursor, from the step JSON, as a range the cursor
 * lies in (a point when the steps say exactly).
 *  - Typing, a paste, a drop or an Ask AI insert ends after what it
 *    inserted. A single replace step ends at to + delta (its from plus the
 *    inserted slice's size, block tokens included). With several steps (an
 *    input rule, a drag that deletes and re-inserts), the last
 *    text-replacing step's from plus the text it inserted, which can be off
 *    by a few block tokens, well inside JUMP_THRESHOLD.
 *  - Undo / redo restores a selection inside the region it changed, not
 *    necessarily at its end: that region.
 *  - Formatting, a wrap or a lift does not move the cursor, which sits in
 *    the range it restyled: that range.
 * Null when there are no positioned steps: the cursor stays where it was.
 */
function caretAfter(steps: unknown[], delta: number, history: boolean): Span | null {
  const isReplace = (st: unknown): st is { from: number; to?: unknown; stepType?: unknown } => {
    if (!st || typeof st !== 'object') return false
    const { stepType, from } = st as { stepType?: unknown; from?: unknown }
    return typeof from === 'number' && (stepType === undefined || stepType === 'replace')
  }
  const at = (from: number, end: number): Span => (history ? { from: Math.min(from, end), to: Math.max(from, end) } : { from: end, to: end })
  if (steps.length === 1) {
    const st = steps[0]
    if (isReplace(st)) return at(st.from, typeof st.to === 'number' ? st.to + delta : st.from + Math.max(0, delta))
    const r = st as { stepType?: unknown; structure?: unknown }
    const range = editRange(st)
    if (range && r?.stepType === 'replaceAround' && r.structure !== true) return at(range.from, range.from + sliceText(st).length)
    return range
  }
  for (let i = steps.length - 1; i >= 0; i--) {
    const st = steps[i]
    if (isReplace(st)) return at(st.from, st.from + sliceText(st).length)
  }
  return steps.length > 0 ? editRange(steps[0]) : null
}

/**
 * Characters an edit removed. Read from the step ranges when the record has
 * them (a selection typed over removes text even when the node-size delta is
 * zero or positive); older records without step positions fall back to the
 * size delta.
 *
 * The removed range counts in full, not net of the text the same edit put
 * back. Selecting a wrong letter and typing the right one, accepting a
 * spellcheck or autocorrect suggestion and an IME conversion each arrive as
 * one replace step; netting them made those corrections remove 0, so the
 * same writer read as "deleted little" (Flag A's A2 vote) when fixing typos
 * that way and not when using Backspace. ProseMirror trims the common prefix
 * and suffix when it reads a DOM change, so a composition growing letter by
 * letter arrives as pure inserts and is not over-counted. Undo / redo
 * ('history') is read the same way. Where this over-counts (an edit that
 * puts back part of what it removed, such as Typography turning "--" into a
 * dash, or an undo of a type-over), it errs in the safe direction: a higher
 * count can only make the "little deletion" vote less likely.
 *
 * A ReplaceStep ('replace', or a legacy step with no stepType) removes the
 * content between its from and to. The recorder logs every doc-changing
 * transaction as 'input', so formatting reaches here too: addMark/removeMark
 * restyle a range and remove nothing. Counting their from..to made one
 * Ctrl+B over a paragraph look like the paragraph was deleted.
 *
 * A ReplaceAroundStep removes what lies outside its gap (from..gapFrom and
 * gapTo..to) and keeps the gap. See replaceAroundRemoved. Wraps, lifts and
 * heading changes add ~0 that way; a selection deleted or typed over across a
 * list-item or blockquote boundary (which ProseMirror also emits as a
 * replaceAround) counts the text it removed.
 *
 * A record whose steps are typed but remove nothing returns 0 rather than the
 * size delta, because a lift shrinks the node size without deleting a
 * character.
 */
export function removedChars(steps: unknown[], delta: number): number {
  const r = stepRemoval(steps)
  if (!r.positioned) return r.typed ? 0 : Math.max(0, -delta)
  return r.span
}

/** The step reading behind removedChars: the removed span, whether any step
 *  carried positions to read it from, and whether the steps are typed
 *  (recorded with a stepType). */
function stepRemoval(steps: unknown[]): { span: number; positioned: boolean; typed: boolean } {
  let span = 0
  let positioned = false
  let typed = false
  for (const st of steps) {
    if (!st || typeof st !== 'object') continue
    const { stepType, from, to } = st as { stepType?: unknown; from?: unknown; to?: unknown }
    if (typeof stepType === 'string') typed = true
    if (stepType === 'replaceAround') {
      const removed = replaceAroundRemoved(st as Record<string, unknown>)
      if (removed != null) {
        positioned = true
        span += removed
      }
      continue
    }
    if (stepType !== undefined && stepType !== 'replace') continue
    if (typeof from === 'number' && typeof to === 'number' && to >= from) {
      positioned = true
      span += to - from
    }
  }
  return { span, positioned, typed }
}

/**
 * The change in TEXT length an edit made: the text it inserted minus the
 * characters it removed (removedChars). Flag A's product/process ratio (A3)
 * divides the session's net change by the characters inserted, so both must
 * be in the same unit. The node-size delta is not: every Enter adds 2
 * boundary tokens and a list item more, so a writer who used many paragraph
 * breaks looked like one who had reworked less. Structure adds 0 here; a
 * deletion that joins two blocks counts its boundary tokens as removed (an
 * over-count of rework, the safe direction, as in removedChars).
 * `insertedLen` is the text the edit inserted (typed text, or the pasted /
 * Ask AI length). Records without step positions or step types (older
 * recorders, the timing-only adapters in scripts/eval) keep the size delta,
 * the only reading they have.
 */
export function textNetChange(steps: unknown[], insertedLen: number, delta: number): number {
  const r = stepRemoval(steps)
  if (!r.positioned && !r.typed) return delta
  return insertedLen - r.span
}

/**
 * Text characters a ReplaceAroundStep removed, estimated from the step JSON
 * alone (there is no document here to read the removed range from).
 *
 * - `structure: true` steps (wrap, lift, setBlockType/heading, sink, the
 *   Backspace that lifts a block out of a quote) are refused by ProseMirror
 *   if the range outside the gap holds any content, so they remove only node
 *   boundary tokens: 0.
 * - Other replaceArounds are either liftListItem's lift-out-of-list (boundary
 *   tokens only) or the Fitter's cross-block delete/type-over. In the latter,
 *   from..gapFrom is the selected range: its text, the c closings out of
 *   $from's textblock up to the deepest node $from and $to share, any whole
 *   blocks in between, and the o openings down into $to's textblock. The gap
 *   is the rest of $to's textblock; gapTo..to is the T closings after it, up
 *   to the depth the step's `to` sits at; the slice re-closes $from's side
 *   with openStart = S tokens. If the shared node is k levels below `to`'s
 *   depth, then c = S - k and o = T - k. The JSON does not say what k is. A
 *   textblock is never another's ancestor, so c ≥ 1 and o ≥ 1, which caps k
 *   at min(S, T) - 1 and puts c + o at no less than |S - T| + 2. Subtracting
 *   exactly that can only over-count: exact when one end is a top-level
 *   block or sits directly in the list or quote that holds the other; 2 more
 *   per further level the two ends share; plus the boundary tokens of any
 *   whole block inside the selection. Over is the safe direction: a low count feeds the copy-typing
 *   "low deletion" vote (A2) against an honest student. (Subtracting S + T,
 *   as this did before, assumed k = 0 and under-counted by 2k whenever both
 *   ends sat inside the same list or quote: a list item into its own
 *   sub-item lost 4 of 45 characters.) Lift-out-of-list still comes to 0.
 */
function replaceAroundRemoved(st: Record<string, unknown>): number | null {
  const { from, to, gapFrom, gapTo } = st
  if (typeof from !== 'number' || typeof to !== 'number' || typeof gapFrom !== 'number' || typeof gapTo !== 'number') return null
  if (!(from <= gapFrom && gapFrom <= gapTo && gapTo <= to)) return null
  if (st.structure === true) return 0
  const slice = st.slice as { openStart?: unknown } | undefined
  const openStart = typeof slice?.openStart === 'number' ? slice.openStart : 0
  return Math.max(0, gapFrom - from - Math.abs(openStart - (to - gapTo)) - 2)
}

function emptyPauses(): Record<PauseLocation, number> {
  return { withinWord: 0, beforeWord: 0, beforeSentence: 0, beforeParagraph: 0 }
}

function classifyPause(lastChar: string): PauseLocation {
  if (lastChar === '\n') return 'beforeParagraph'
  if (lastChar === '.' || lastChar === '!' || lastChar === '?') return 'beforeSentence'
  if (lastChar === ' ' || lastChar === '\t') return 'beforeWord'
  return 'withinWord'
}

export function computeSessionMetrics(events: readonly MetricsEvent[]): SessionMetrics {
  const base: SessionMetrics = {
    measurable: false,
    typedChars: 0,
    pasteChars: 0,
    revisions: 0,
    deletedChars: 0,
    activeMs: 0,
    elapsedMs: 0,
    wpm: 0,
    pBurstCount: 0,
    pBurstMeanChars: 0,
    pBurstMaxChars: 0,
    planningPauses: 0,
    pauses: emptyPauses(),
    pauseLocations: { ...emptyPauses(), afterDeletion: 0 },
    nonLinearEdits: 0,
    sittings: 1,
    longestGapMs: 0,
    focusLosses: 0,
    awayMs: 0,
    reloads: 0,
    windowFocusLosses: 0,
    windowAwayMs: 0,
    attentionDefinition: null,
    aiChars: 0,
  }
  if (events.length === 0) return base

  // Attention events live in the same stream but describe the WINDOW, not the
  // writing — folding them into the typing loop would split inter-keystroke
  // intervals (an input→blur→input sandwich would count the blur gap as
  // active typing time). Summarize them separately, then analyze typing on
  // the text events only.
  Object.assign(base, attentionSummary(events))
  // Set-aside markers (isSetAsideMarker) stand for a change the student's
  // browser could not upload: no steps, no text, and their time is not
  // always the change's own. They are not writing and are left out.
  const textEvents = events.filter((e) => e.source !== 'blur' && e.source !== 'focus' && !isSetAsideMarker(e))
  if (textEvents.length === 0) return base

  const sorted = [...textEvents].sort((a, b) => a.ts - b.ts)

  let prevTs: number | null = null
  // Where the previous edit left the cursor (caretAfter); null before the
  // first edit that says.
  let caret: Span | null = null
  // The character before the cursor, two readings. lastChar is the original
  // stream rule behind `pauses` (Flag A's ESL guard): only typed input moves
  // it, and a deletion makes it unknown (''), which counts as within a word.
  // placeChar is the reading behind `pauseLocations`: pastes, drops, Ask AI
  // inserts and undo/redo move it too, and '' is its own bucket.
  let lastChar = '\n' // doc starts at a fresh paragraph
  let placeChar = '\n'
  const burstLengths: number[] = []
  let curBurstChars = 0
  let sittings = 1
  let longestGap = 0
  // Time spent typing (gaps that end on a keystroke) — the wpm denominator, so
  // "Typing speed" is typed chars over typing time, not diluted by paste/read
  // gaps. base.activeMs stays the whole-session active time for the "Active
  // time" tile.
  let typedActiveMs = 0

  for (const e of sorted) {
    const steps = Array.isArray(e.steps) ? (e.steps as unknown[]) : []
    const ins = e.source === 'input' ? steps.map(insertedText).join('') : ''
    const range = steps.length > 0 ? editRange(steps[0]) : null
    const iki = prevTs != null ? e.ts - prevTs : null

    if (iki != null) {
      if (iki >= SITTING_GAP_MS) {
        sittings += 1
        if (iki > longestGap) longestGap = iki
        // A multi-minute gap ends the current burst but isn't a planning pause.
        if (curBurstChars > 0) {
          burstLengths.push(curBurstChars)
          curBurstChars = 0
        }
      } else {
        if (iki < ACTIVE_GAP_CAP_MS) {
          base.activeMs += iki
          if (e.source === 'input') typedActiveMs += iki
        }
        if (iki >= COGNITIVE_PAUSE_MS) {
          // A >=2s pause closes the production burst (P-burst definition)...
          if (curBurstChars > 0) {
            burstLengths.push(curBurstChars)
            curBurstChars = 0
          }
          // ...and, if the writer then keeps typing, is a planning pause we locate.
          if (e.source === 'input') {
            base.planningPauses += 1
            base.pauses[classifyPause(lastChar)] += 1
            base.pauseLocations[placeChar === '' ? 'afterDeletion' : classifyPause(placeChar)] += 1
          }
        }
      }
    }

    if (e.source === 'input') {
      // Count actual typed characters from the inserted text, decoupled from the
      // nodeSize delta: typing over a selection has delta<=0 but still produces
      // text, and a structural insert (Enter) has delta>0 but inserts no text.
      if (ins) {
        base.typedChars += ins.length
        curBurstChars += ins.length
      }
      if (e.delta < 0) base.revisions += 1
      base.deletedChars += removedChars(steps, e.delta)
      // Non-linear edit: the edit starts away from where the previous edit
      // left the cursor (an edit whose range reaches the cursor, such as
      // selecting back from it and deleting, is at the cursor).
      if (caret != null && range != null && gapBetween(caret, range) > JUMP_THRESHOLD) {
        base.nonLinearEdits += 1
      }
      // Track the char before the cursor for pause-location classification.
      const typedChar = ins ? ins[ins.length - 1]
        : e.delta > 0 ? '\n' // structural insert (Enter / new block)
        : e.delta < 0 ? '' // deletion — char before cursor now unknown
        : null // formatting: unchanged
      if (typedChar !== null) lastChar = placeChar = typedChar
    } else if (e.source === 'paste' || e.source === 'drop') {
      // Prefer the real pasted-text length; e.delta is a nodeSize delta inflated
      // by block tokens on multi-paragraph pastes.
      base.pasteChars += e.pastedTextLen ?? Math.max(0, e.delta)
      if (curBurstChars > 0) {
        burstLengths.push(curBurstChars)
        curBurstChars = 0
      }
    } else if (e.source === 'ai') {
      // Tallied, and it does not end a typing burst. Like a paste, it moves
      // the cursor to the end of the inserted text (below), so typing on
      // from there is not a jump, and a pause after it is located by the
      // text it ended with (pauseLocations).
      base.aiChars += e.pastedTextLen ?? Math.max(0, e.delta)
    } else if (e.source === 'history') {
      base.revisions += 1
      base.deletedChars += removedChars(steps, e.delta)
    }

    // Where the next pause is located (pauseLocations): paste, drop, Ask AI
    // and undo/redo also leave a character before the cursor.
    if (e.source === 'paste' || e.source === 'drop' || e.source === 'ai' || e.source === 'history') {
      const text = steps.map(sliceText).join('')
      if (text) placeChar = text[text.length - 1]
      else if (e.source === 'history' && removedChars(steps, e.delta) > 0) placeChar = ''
    }
    const next = caretAfter(steps, e.delta, e.source === 'history')
    if (next != null) caret = next
    prevTs = e.ts
  }
  if (curBurstChars > 0) burstLengths.push(curBurstChars)

  base.elapsedMs = sorted[sorted.length - 1].ts - sorted[0].ts
  base.sittings = sittings
  base.longestGapMs = longestGap
  base.pBurstCount = burstLengths.length
  base.pBurstMeanChars =
    burstLengths.length > 0
      ? Math.round(burstLengths.reduce((s, v) => s + v, 0) / burstLengths.length)
      : 0
  base.pBurstMaxChars = burstLengths.length > 0 ? Math.max(...burstLengths) : 0
  const typedActiveMin = typedActiveMs / 60_000
  base.wpm = typedActiveMin > 0 ? Math.round(base.typedChars / 5 / typedActiveMin) : 0
  base.measurable = base.typedChars >= FLOOR_TYPED_CHARS && base.activeMs >= FLOOR_ACTIVE_MS

  return base
}

/** The event fields the metrics read. A server row (no id or session id
 *  needed) and the report's ServerEvent both satisfy it. Events must arrive in
 *  recording order (ts, clientSeq, id): the sort below is by ts and stable, so
 *  the input order decides which of two same-millisecond events takes the gap
 *  before them. */
export type MetricsEvent = Pick<ServerEvent, 'ts' | 'source' | 'delta' | 'steps' | 'pastedTextLen' | 'detectionPayload'>

/**
 * Which channel produced an attention ('blur'/'focus') event, from the marker
 * the server keeps in detection_payload.attention (server/routes/sessions.ts
 * storedEventMeta):
 *  - 'visibility': the writing tab hidden / visible again (builds from
 *    2026-11-18).
 *  - 'window': the browser window losing / regaining OS focus while the tab
 *    stayed visible (builds from 2026-11-18). Weaker: dictation, input tools,
 *    screen readers and a window beside the browser all cause it.
 *  - 'legacy': no marker. Older builds recorded either signal, whichever came
 *    first, as one stream.
 * Null for every other event.
 */
export type AttentionChannel = 'visibility' | 'window' | 'legacy'
export function attentionChannel(e: Pick<MetricsEvent, 'source'> & { detectionPayload?: unknown }): AttentionChannel | null {
  if (e.source !== 'blur' && e.source !== 'focus') return null
  const p = e.detectionPayload
  const a = p && typeof p === 'object' ? (p as { attention?: unknown }).attention : undefined
  return a === 'visibility' ? 'visibility' : a === 'window' ? 'window' : 'legacy'
}

/** Which definition a session's attention events were recorded under:
 *  'visibility' when every one carries a marker from a build that separates
 *  the tab being hidden from window focus (2026-11-18 on), so focusLosses /
 *  awayMs count the tab being hidden only; 'window_or_visibility' when none
 *  does (older builds, whose single count also included the window losing
 *  focus); 'mixed' when the attempt spans both (a tab opened before a deploy
 *  and one after); null when there are no attention events. */
export type AttentionDefinition = 'visibility' | 'window_or_visibility' | 'mixed'
export function attentionDefinition(events: readonly MetricsEvent[]): AttentionDefinition | null {
  let marked = 0
  let legacy = 0
  for (const e of events) {
    const c = attentionChannel(e)
    if (c === 'legacy') legacy++
    else if (c) marked++
  }
  return attentionDefinitionFromCounts(marked, marked + legacy)
}
/** The same from counts (the summary CSV counts in SQL): `marked` attention
 *  events carry a channel marker, out of `total` attention events. */
export function attentionDefinitionFromCounts(marked: number, total: number): AttentionDefinition | null {
  if (total <= 0) return null
  return marked >= total ? 'visibility' : marked <= 0 ? 'window_or_visibility' : 'mixed'
}

/**
 * A marker the recorder uploads in place of a change it had to set aside
 * (too large for any request, or malformed; src/lib/recorderQuarantine.ts
 * setAsideMarker): source 'set_aside:<reason>', no steps, delta 0. It says
 * the history has a gap at that point. It is not writing: every measure of
 * the writing leaves it out (computeSessionMetrics, typingCadence,
 * computeAutomationPatterns, computeTypeDetection, computeCategoryProcess,
 * computeWritingProcess, paragraph metrics, the late-stamped counts, and the
 * event count of the submissions list, the class CSV and the report's
 * "Recorded:" line). The report's "could not be uploaded" note
 * (reportEvidence.ts setAsideCount) and the timelines, which show the gap
 * (their chapters included), count it, and so does the late-arrival count
 * (eventCountSql.ts lateArrivedFilter: events of any kind that reached the
 * server late, an upload fact, not writing).
 */
export const SET_ASIDE_SOURCE_PREFIX = 'set_aside'
export function isSetAsideMarker(e: { source?: unknown } | null | undefined): boolean {
  return typeof e?.source === 'string' && e.source.startsWith(SET_ASIDE_SOURCE_PREFIX)
}

/** A tab departure the recorder marked as the page being reloaded or closed
 *  (it happened during pagehide / beforeunload). The server keeps the flag in
 *  detection_payload.unload. */
export function isUnloadDeparture(e: { source?: unknown; detectionPayload?: unknown }): boolean {
  if (e.source !== 'blur') return false
  const p = e.detectionPayload
  return !!p && typeof p === 'object' && (p as { unload?: unknown }).unload === true
}

type AttentionInput = Pick<MetricsEvent, 'ts' | 'source'> & { detectionPayload?: unknown }
/** `end`: the recorded return (null: none recorded). `bound`: the latest
 *  moment the departure can still be going on, for overlap checks. It is
 *  `end` when there is one; for a page that was reloaded or closed it is the
 *  unload itself (the next page was open after it, so the departure is not
 *  open-ended); otherwise Infinity, as before. `unload`: it began with the
 *  page being reloaded or closed. */
type Episode<E> = { start: number; end: number | null; bound: number; open: E; close: E | null; unload: boolean }

/**
 * Pair departures with returns. Without unload markers this is exactly the
 * old pairing: a blur opens, the next focus closes, a blur while open is a
 * duplicate. A blur marked `unload` (the page reloaded or closed) is a
 * departure whose return the next page never records, so:
 *  - a focus right after it (the page came back from the browser's
 *    back/forward cache) still closes it, with a measured time;
 *  - a later blur is a NEW departure from the next page, not a duplicate:
 *    before, one reload swallowed the next real departure, and that
 *    departure's return then closed the reload with a made-up time away.
 * `resets` (window stream only): unload times. A window departure still open
 * at an unload ends there, time unknown, for the same reason.
 */
function pairEpisodes<E extends AttentionInput>(stream: E[], resets: readonly number[] = []): Episode<E>[] {
  const out: Episode<E>[] = []
  let open: Episode<E> | null = null
  let r = 0
  for (const e of [...stream].sort((a, b) => a.ts - b.ts)) {
    while (r < resets.length && resets[r] < e.ts) {
      if (open && resets[r] >= open.start) { open.bound = resets[r]; open = null }
      r++
    }
    if (e.source === 'blur') {
      const unload = isUnloadDeparture(e)
      if (open === null || open.unload) {
        open = { start: e.ts, end: null, bound: unload ? e.ts : Infinity, open: e, close: null, unload }
        out.push(open)
      }
    } else if (e.source === 'focus' && open !== null) {
      open.end = Math.max(open.start, e.ts)
      open.bound = open.end
      open.close = e
      open = null
    }
  }
  return out
}

/**
 * The attention rule, shared by the report, the per-student exports and the
 * class summary CSV (server/lib/windowDepartures.ts), so they cannot count
 * differently. `textBetween(a, b)`: whether the session has an edit (any
 * non-attention event) with a < ts < b.
 *
 * Two channels, each paired on its own (a window 'focus' never closes a
 * tab-hidden interval):
 *  - tab hidden: visibility events plus unmarked (legacy) events, paired
 *    exactly as before the channels existed, so an old session's count and
 *    time away are unchanged.
 *  - window only: window events. A window episode is the SAME departure as a
 *    tab-hidden interval, and is not counted, when it starts while the tab is
 *    hidden, or when the tab hides during it with nothing typed in between.
 *    The second is the common case: the recorder holds a window blur back for
 *    2 s (WINDOW_BLUR_SETTLE_MS) and drops it if the tab hides within that,
 *    but a window that loses focus and is then covered, or a laptop lid
 *    closed a few seconds after switching apps, hides the tab later, so the
 *    stream does carry a window blur followed by a tab blur for one
 *    departure. Text typed while the window is unfocused (dictation into the
 *    page) means the student was writing, so a later tab hiding is a new
 *    departure; the window episode then counts once, and its time excludes
 *    any stretch during which the tab was also hidden.
 * A departure with no return counts as a loss with no time away (as before):
 * its time is unknown. `reloads` counts those that were the page being
 * reloaded or closed (see pairEpisodes).
 */
export function attentionCounts<E extends AttentionInput>(
  events: readonly E[],
  textBetween: (a: number, b: number) => boolean,
): Pick<SessionMetrics, 'focusLosses' | 'awayMs' | 'reloads' | 'windowFocusLosses' | 'windowAwayMs'> & { mergedWindowEvents: Set<E> } {
  const out = { focusLosses: 0, awayMs: 0, reloads: 0, windowFocusLosses: 0, windowAwayMs: 0, mergedWindowEvents: new Set<E>() }
  const tabStream: E[] = []
  const windowStream: E[] = []
  for (const e of events) {
    const c = attentionChannel(e)
    if (c === 'window') windowStream.push(e)
    else if (c) tabStream.push(e)
  }
  const hidden = pairEpisodes(tabStream)
  for (const h of hidden) {
    out.focusLosses += 1
    if (h.end !== null) out.awayMs += h.end - h.start
    else if (h.unload) out.reloads += 1
  }
  const unloads = hidden.filter((h) => h.unload).map((h) => h.start)
  for (const w of pairEpisodes(windowStream, unloads)) {
    const startsHidden = hidden.some((h) => h.start <= w.start && w.start <= h.bound)
    const tabHidesDuring = hidden.some((h) =>
      h.start >= w.start && h.start <= w.bound && !textBetween(w.start, h.start))
    if (startsHidden || tabHidesDuring) {
      out.mergedWindowEvents.add(w.open)
      if (w.close) out.mergedWindowEvents.add(w.close)
      continue
    }
    out.windowFocusLosses += 1
    if (w.end === null) continue
    let ms = w.end - w.start
    for (const h of hidden) {
      const overlap = Math.min(w.end, h.bound) - Math.max(w.start, h.start)
      if (overlap > 0) ms -= overlap
    }
    out.windowAwayMs += Math.max(0, ms)
  }
  return out
}

/** `textBetween` for attentionCounts over a full event list. Set-aside
 *  markers are not edits. */
export function textBetweenOf(events: readonly Pick<MetricsEvent, 'ts' | 'source'>[]): (a: number, b: number) => boolean {
  const ts = events.filter((e) => e.source !== 'blur' && e.source !== 'focus' && !isSetAsideMarker(e)).map((e) => e.ts).sort((x, y) => x - y)
  return (a, b) => {
    // first text ts > a
    let lo = 0, hi = ts.length
    while (lo < hi) { const mid = (lo + hi) >> 1; if (ts[mid] <= a) lo = mid + 1; else hi = mid }
    return lo < ts.length && ts[lo] < b
  }
}

/** The attention part of SessionMetrics (see attentionCounts). */
export function attentionSummary(events: readonly MetricsEvent[]): Pick<SessionMetrics,
  'focusLosses' | 'awayMs' | 'reloads' | 'windowFocusLosses' | 'windowAwayMs' | 'attentionDefinition'> {
  const { mergedWindowEvents: _merged, ...counts } = attentionCounts(events, textBetweenOf(events))
  return { ...counts, attentionDefinition: attentionDefinition(events) }
}

/**
 * The per-session aggregate the server stores in session_metrics (instructor
 * list columns, class-comparison percentiles). It is a projection of
 * computeSessionMetrics, the same function the instructor report runs in the
 * browser, so the stored numbers and the report's numbers cannot drift.
 */
export type SessionAggregate = {
  activeMs: number
  elapsedMs: number
  typedChars: number
  pasteChars: number
  /** typed + pasted/dropped + Ask AI characters. */
  totalChars: number
  /** typedChars / 5, rounded (the standard 5-character word). */
  typedWords: number
  /** Share of totalChars that was pasted or dropped (0..1). */
  pastePct: number
  revisions: number
  sittings: number
  wpm: number
}

export function toSessionAggregate(m: SessionMetrics): SessionAggregate {
  const totalChars = m.typedChars + m.pasteChars + m.aiChars
  return {
    activeMs: m.activeMs,
    elapsedMs: m.elapsedMs,
    typedChars: m.typedChars,
    pasteChars: m.pasteChars,
    totalChars,
    typedWords: Math.round(m.typedChars / 5),
    pastePct: totalChars > 0 ? m.pasteChars / totalChars : 0,
    revisions: m.revisions,
    sittings: m.sittings,
    wpm: m.wpm,
  }
}
