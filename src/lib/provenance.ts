/**
 * Span-level writing provenance — the DraftTrace engine.
 *
 * Reconstructs, for the FINAL document, where every character came from, plus
 * everything that was deleted along the way (with the origin of the deleted
 * text itself). Substrate for the Type Flow coloring, the deletion ghosts,
 * Time Flow playback painting, and the per-category metrics.
 *
 * KEY PROPERTY: nothing new is persisted. Every `events` row carries an
 * event-level `source` ('input'|'paste'|'drop'|'ai'|'history'|...) and the raw
 * ProseMirror `steps`. We replay the steps forward and maintain a RUNNING
 * PER-CHARACTER ORIGIN ARRAY aligned with the live document:
 *
 *   - INSERT  → splice in new metadata (origin + ts)
 *   - DELETE  → read the removed range's metadata BEFORE splicing it out;
 *               that powers (a) deletion ghosts colored by what-was-deleted
 *               and (b) metadata TRANSPLANT.
 *
 * METADATA TRANSPLANT (replaces the old `paste_own` label): when a student
 * moves or re-pastes their own text, the text's original per-character
 * metadata moves with it — cut blue stays blue, cut red stays red ("those
 * five lines also came from somewhere"). The paths:
 *   1. Undo/redo re-insert → the text removed AT THAT POSITION gets its
 *      metadata back, character for character, whatever its length (a
 *      sentence backspaced one key at a time included, and a burst mixing
 *      Backspace, typing and Forward-Delete). An undo takes back what an
 *      edit removed, a redo what an undo removed: the recorder logs which
 *      it is (historyDir on the steps); for older sessions it is inferred,
 *      and where it cannot be, the writer's own text wins the tie
 *      (OriginEngine.beginEvent).
 *      Falls back to recent deletions with no time window (editor-generated;
 *      can't be forged by external pasting) — but text the undo step itself
 *      replaces comes first: characters that survive in place keep their own
 *      metadata, and otherwise a recent deletion must be about the whole
 *      text's length, never a phrase inside it (else one undo of a paste OVER
 *      a selection, or of a cut whose remembered removal was pushed out,
 *      laundered the pasted passage). Known residuals: when a burst is
 *      undone and then REDONE inside a longer undo / redo chain, a few of its
 *      characters can come back as `history` (residual, never paste; see the
 *      measured residue in test/provenanceFuzz.test.ts); and a restore is
 *      picked by text and recency, not by undo item, so an older removal of
 *      the same letters at the same spot can win (provenanceRestoreUnit).
 *      That cuts both ways: a typed character can come back as Ask AI, and
 *      an Ask AI or pasted word can come back typed when the writer had
 *      typed and removed the same word at that spot before. Bounded: the
 *      typed restore is keystrokes this writer made there, so typed never
 *      exceeds keyed.
 *   2. Cut→paste move → near-equal length (≥0.9 ratio) match of the WHOLE
 *      pasted text against a recently deleted chunk, within the move window.
 *      Each deleted chunk is used once. Under 15 characters (a word or a
 *      phrase) only an exact cut / drag counts: the whole text one step
 *      purely removed, pasted back where the paste removes no text (a
 *      collapsed selection, or one over paragraph breaks only) within two
 *      minutes (findShortMove).
 *   3. Copy→paste of text still present in the doc (15+ characters) → the
 *      copy is labelled paste and joins, character by character, a chain
 *      with its original (and any earlier copies). One member of a chain in
 *      the document — the earliest made — carries the original's metadata;
 *      the others are paste. So copy, paste, delete the original is a move,
 *      as many times over as the student likes, and undoing back hands it to
 *      the original.
 * Survivors: an edit step that re-inserts unchanged text keeps that text's
 * own metadata (alignReplace). Outside text (paste, drop, Ask AI) pasted over
 * a selection keeps survivors only when it is an edit of the selection
 * (coherentSurvivors), so coincidental shared runs between unrelated texts
 * do not stay typed. The share is of the shorter text: a condensation that
 * reuses half of its own characters, in order, from a longer selection keeps
 * them typed (the selection's own characters; typed never grows).
 * Anything unmatched keeps its event origin; unmatched `history` falls to the
 * residual category downstream — never silently to "typed" (no whitewashing).
 *
 * THE INVARIANT all of this preserves: metadata is only ever carried from
 * characters that were in the document to an exact re-insertion of the same
 * text, one-for-one — and never onto a second copy of a character that is
 * still in the document (OriginEngine.notAlreadyInDoc). A character's
 * metadata object is its identity and is never swapped for another. No
 * sequence of copy / cut / paste / undo can make more
 * characters "typed" than were typed, and pasted or assistant text keeps
 * that origin wherever it is moved. A genuine external paste that merely
 * CONTAINS an old snippet inherits nothing (whole-text match + length ratio).
 */
import { Step } from '@tiptap/pm/transform'
import type { StepMap } from '@tiptap/pm/transform'
import type { Node as PMNode, Schema } from '@tiptap/pm/model'
import type { ServerEvent } from './api'
import { EMPTY_DOC, resolveReplayBase, type ReplaySnapshot } from './replayBase'

/**
 * Where a run of characters came from.
 *  - typed:   entered character-by-character
 *  - paste:   pasted from an external source
 *  - drop:    drag-dropped (treated as paste downstream)
 *  - ai:      inserted from the in-app Ask AI assistant (insert button or
 *             copy-from-chat, tagged at capture)
 *  - history: re-inserted by undo/redo and NOT matched to a recent deletion
 *  - prior:   pre-existing text from the base snapshot
 *  - unknown: could not be attributed
 * (`paste_own` no longer exists — moves transplant the original metadata.)
 */
export type OriginType = 'typed' | 'paste' | 'drop' | 'ai' | 'history' | 'prior' | 'unknown'

/** Per-character provenance carried through the live document. */
export type CharMeta = {
  origin: OriginType
  ts: number
  /** Engine-internal: the copy chain this character belongs to and its place
   *  in it (see OriginEngine.pairWithOriginal). Absent on almost every character. */
  pair?: { id: number; idx: number }
}

/** Min trimmed chars for the move ring and copy chains (avoid trivial hits);
 *  shorter text moves only by an exact cut / drag (see findShortMove). */
const OWN_TEXT_MIN = 15
// A legitimate cut→paste MOVE can take a while: a student cuts a paragraph,
// scrolls, re-reads, writes a linking sentence, answers a message, then pastes
// it back. 8 s and then 2 min both mislabelled slower moves as uncited paste,
// inflating the verdict toward "copied" (the exact false accusation DraftTrace
// must avoid). Time is the weakest of the guards here: what stops an outside
// paste from inheriting clean metadata is that its WHOLE text must equal a
// chunk this document recently lost (≥0.9 length ratio, 24-entry ring) and
// that each chunk can be claimed once. The window only bounds how long a
// cut stays claimable.
const MOVE_WINDOW_MS = 30 * 60_000
const MOVE_LEN_RATIO = 0.9 // moved text is near-identical in length to what was cut
const RECENT_DELETION_WINDOW = 24 // ring size for move matching
// Cut / drag moves of a word or phrase under OWN_TEXT_MIN. A short string is
// easy to meet by coincidence, so these match more strictly (findShortMove),
// from a ring of their own, so short edits never push a cut sentence out of
// the main ring. Copies keep the OWN_TEXT_MIN floor (see pairWithOriginal).
const SHORT_MOVE_MIN = 2 // trimmed chars; one edit step removed all of them
const SHORT_RING = 16
// A short cut is pasted back within moments (cut, click, paste); a longer gap
// only adds chances to meet the same few characters by coincidence.
const SHORT_MOVE_WINDOW_MS = 2 * 60_000
const GHOST_LIMIT = 2000 // removed-text pieces remembered for undo/redo
const GHOST_TRIM = 1900 // evict down to this, so the cap does not re-run on every removal
// prosemirror-history starts a new undo group after this long without an
// edit (newGroupDelay; the editor uses the default). See trackUndoItem.
const HISTORY_GROUP_MS = 500
// The log's gap between two keys can differ from the editor's by the
// difference in their logging lag, either way: only a gap this much under the
// delay is sure to be in one undo group, and only one this much over it is
// sure to start a new one. See trackUndoItem.
const HISTORY_GROUP_SLACK_MS = 150
// The cap's pass over short removals leaves the newest of them alone, up to
// this many pieces: recent typo-sized edits the writer may still undo one by
// one, or slow taps undone together. See capGhosts.
const GHOST_RECENT_KEEP = 300
const REPLACED_LIMIT = 32 // replace steps remembered whole, for their undo
const REPLACED_MAX_CHARS = 50_000

/** A contiguous run of final-document text sharing a single origin. */
export type ProvenanceSpan = {
  from: number
  to: number
  origin: OriginType
  text: string
  firstTs: number
  lastTs: number
}

/** A chunk of text that existed during the process but was deleted. */
export type DeletionRecord = {
  ts: number
  eventIdx: number
  /** Readable removed text (block boundaries as \n). */
  text: string
  from: number
  /** Where the deletion scar lands in the FINAL doc (forward-mapped). */
  finalPos: number
  /** Origin of the event that did the deleting (typed edit vs undo etc). */
  by: OriginType
  /** Dominant origin of the DELETED TEXT itself — drives ghost coloring. */
  contentOrigin: OriginType
  /** Representative insertion ts of the deleted text (for attribution joins). */
  contentTs: number
}

/** A coalesced run of deletions (a word backspaced char-by-char → one run). */
export type DeletionRun = {
  finalPos: number
  ts: number
  text: string
  chars: number
  by: OriginType
  contentOrigin: OriginType
  contentTs: number
}

export type ProvenanceResult = {
  finalDoc: PMNode
  spans: ProvenanceSpan[]
  deletions: DeletionRecord[]
  totals: Record<OriginType, number>
  /** Final per-position metadata (null = prior). Time Flow paints from this model. */
  liveMetas: (CharMeta | null)[]
  /** steps the replay had to skip — 0 means the record reproduces exactly */
  stepsSkipped: number
  /** Only with { pasteStamps: true }: for each paste / drop event with steps
   *  (by its index in the event list), the engine's metadata objects that
   *  carried that paste's stamp right after it was applied. The same sets a
   *  ProvenancePainter seeked to that event would give, so the report need
   *  not replay the log again to tell what became of each paste. */
  pasteStamps?: Map<number, Set<CharMeta>>
}

function originForSource(source: string): OriginType {
  switch (source) {
    case 'paste':
      return 'paste'
    case 'drop':
      return 'drop'
    case 'ai':
      return 'ai'
    case 'history':
      return 'history'
    case 'input':
      return 'typed'
    default:
      return 'unknown'
  }
}

export function emptyTotals(): Record<OriginType, number> {
  return { typed: 0, paste: 0, drop: 0, ai: 0, history: 0, prior: 0, unknown: 0 }
}

type RawDeletion = {
  from: number
  mapIdx: number
  text: string
  ts: number
  eventIdx: number
  by: OriginType
  contentOrigin: OriginType
  contentTs: number
}

/**
 * Separator-free text + the doc position of each character, for a range.
 * Unlike textBetween('\n', ...), the string aligns 1:1 with positions, which
 * is what metadata transplant needs.
 */
function collectText(
  doc: PMNode,
  from: number,
  to: number,
): { text: string; positions: number[] } {
  let text = ''
  const positions: number[] = []
  doc.nodesBetween(Math.max(0, from), Math.min(to, doc.content.size), (node, pos) => {
    if (!node.isText || !node.text) return
    const start = Math.max(from, pos)
    const end = Math.min(to, pos + node.text.length)
    for (let p = start; p < end; p++) {
      text += node.text[p - pos]
      positions.push(p)
    }
  })
  return { text, positions }
}

/** Dominant origin + a representative ts over a set of char metas. */
function dominantMeta(metas: (CharMeta | null)[]): { origin: OriginType; ts: number } {
  const counts = new Map<OriginType, number>()
  let ts = 0
  for (const m of metas) {
    const o = m?.origin ?? 'prior'
    counts.set(o, (counts.get(o) ?? 0) + 1)
    if (m && m.ts > 0 && (ts === 0 || m.ts < ts)) ts = m.ts
  }
  let best: OriginType = 'unknown'
  let bestN = -1
  for (const [o, n] of counts) {
    if (n > bestN) {
      best = o
      bestN = n
    }
  }
  return { origin: best, ts }
}

type ReplaceAlignment = {
  /** The text genuinely removed (survivors stripped) — drives deletion ghosts + move transplant. */
  netText: string
  netMetas: (CharMeta | null)[]
  /** Per-character metadata aligned to insText: a CharMeta for SURVIVING chars
   *  (carry their original origin), null for genuinely-new chars. */
  survivors: (CharMeta | null)[]
  /** True if any inserted char is a survivor (unchanged) of the removed range. */
  anySurvivor: boolean
}

/**
 * ProseMirror expresses "edit/delete inside existing text, joining what
 * surrounds it" as ONE replace step that removes a range and re-inserts the
 * survivors merged with any new text. Taken literally this both over-counts
 * deletions AND — the critical bug found in the demo session — re-stamps the
 * SURVIVING text with the editing event's origin: editing near an Ask-AI or
 * pasted passage laundered it into "typed".
 *
 * This aligns the re-inserted text to the removed text by recursive longest
 * common substring anchoring (MIN_ANCHOR characters or more; common prefix +
 * suffix only when the pair is over ALIGN_BUDGET). Surviving chars
 * keep their original per-character metadata regardless of the event's origin;
 * only the genuinely-changed middle is attributed to the event. The net middle
 * removed is the true deletion. An external paste into a collapsed selection
 * is a pure insertion and goes through the guarded transplant path; one OVER a
 * selection keeps survivors only when it is an edit of the selection
 * (coherentSurvivors, applied by the caller; this function stays the plain
 * alignment).
 */
/** Shortest unchanged run worth preserving across an edit (avoids coincidental
 *  tiny matches; the conclusion-survival case is hundreds of chars). */
const MIN_ANCHOR = 4
/** Cap LCS work (removed.len × ins.len) so a giant reformat can't stall replay. */
const ALIGN_BUDGET = 4_000_000

/** Longest common substring of a and b → {ai, bi, len} (start in a, start in b). */
function longestCommonSubstring(a: string, b: string): { ai: number; bi: number; len: number } {
  const n = a.length
  const m = b.length
  let best = 0
  let ai = 0
  let bi = 0
  let prev = new Int32Array(m + 1)
  for (let i = 1; i <= n; i++) {
    const cur = new Int32Array(m + 1)
    const ai1 = a.charCodeAt(i - 1)
    for (let j = 1; j <= m; j++) {
      if (ai1 === b.charCodeAt(j - 1)) {
        const v = prev[j - 1] + 1
        cur[j] = v
        if (v > best) {
          best = v
          ai = i - v
          bi = j - v
        }
      }
    }
    prev = cur
  }
  return { ai, bi, len: best }
}

export function alignReplace(
  removedText: string,
  removedMetas: (CharMeta | null)[],
  insText: string,
): ReplaceAlignment {
  const il = insText.length
  const rl = removedText.length
  const survivors = new Array<CharMeta | null>(il).fill(null)
  const consumed = new Uint8Array(rl)
  if (rl === 0 || il === 0) {
    return { netText: removedText, netMetas: removedMetas, survivors, anySurvivor: false }
  }

  if (rl * il > ALIGN_BUDGET) {
    // Too large for a full diff — fall back to common prefix + suffix (cheap,
    // O(n)), which still preserves the dominant survivor runs.
    let cp = 0
    const maxp = Math.min(rl, il)
    while (cp < maxp && removedText[cp] === insText[cp]) cp++
    let cs = 0
    const maxs = Math.min(rl - cp, il - cp)
    while (cs < maxs && removedText[rl - 1 - cs] === insText[il - 1 - cs]) cs++
    for (let i = 0; i < cp; i++) {
      survivors[i] = removedMetas[i] ?? null
      consumed[i] = 1
    }
    for (let i = 0; i < cs; i++) {
      survivors[il - 1 - i] = removedMetas[rl - 1 - i] ?? null
      consumed[rl - 1 - i] = 1
    }
  } else {
    // Recursively anchor on the longest unchanged block and diff around it, so
    // an unchanged run survives even with edits on BOTH sides (the demo bug:
    // editing before AND after an AI-inserted conclusion). Survivors carry
    // their ORIGINAL per-char origin; only genuinely-new chars get the event's.
    const stack: Array<[number, number, number, number]> = [[0, rl, 0, il]]
    while (stack.length) {
      const [rs, re, is, ie] = stack.pop()!
      if (re - rs < MIN_ANCHOR || ie - is < MIN_ANCHOR) continue
      const sub = longestCommonSubstring(removedText.slice(rs, re), insText.slice(is, ie))
      if (sub.len < MIN_ANCHOR) continue
      const ra = rs + sub.ai
      const ia = is + sub.bi
      for (let k = 0; k < sub.len; k++) {
        survivors[ia + k] = removedMetas[ra + k] ?? null
        consumed[ra + k] = 1
      }
      stack.push([rs, ra, is, ia])
      stack.push([ra + sub.len, re, ia + sub.len, ie])
    }
  }

  let netText = ''
  const netMetas: (CharMeta | null)[] = []
  for (let i = 0; i < rl; i++) {
    if (!consumed[i]) {
      netText += removedText[i]
      netMetas.push(removedMetas[i] ?? null)
    }
  }
  let anySurvivor = false
  for (let i = 0; i < il; i++)
    if (survivors[i]) {
      anySurvivor = true
      break
    }
  return { netText, netMetas, survivors, anySurvivor }
}

/** Share of the shorter text that must survive for an outside insert over a
 *  selection to count as an edit of it, see coherentSurvivors. */
const COHERENT_SHARE = 0.5

/**
 * Survivor alignment exists for edits: text re-inserted by a step that also
 * re-inserts what it did not change (typing next to an Ask AI passage, a
 * mobile keyboard replacing a word). Text pasted, dropped or inserted from
 * the assistant OVER a selection is not an edit, unless it is mostly the
 * selection itself (the selection extended, a clause dropped, a few words
 * corrected elsewhere and pasted back). Between two unrelated sentences the
 * alignment still finds shared runs ("the ", " and the "), and those used to
 * stay typed inside the pasted text: 246 of 2,624 pasted characters over 28
 * sentence pairs, up to 24 in one, and 10-30% of the shorter text in each.
 * Genuine edits keep 82-100% (four corrected phrases in one sentence: 82%),
 * so outside inserts keep survivors only when at least half of the shorter
 * of the two texts survives. Those figures are for sentences of similar
 * length. Because the share is of the SHORTER text, an outside text much
 * shorter than the selection that reuses half of its own characters, in
 * order, from it (an Ask AI condensation of two typed sentences into one)
 * keeps those characters typed: 44 of 80 in provenancePasteOver's pinned
 * case. They are the selection's own characters, one for one, so the typed
 * total cannot grow; only the label inside the inserted block is affected.
 * A copy of the writer's own text over a selection that overlaps its
 * original is handled apart (ownCopyOverOriginal).
 */
function coherentSurvivors(aligned: ReplaceAlignment, removedLen: number, insLen: number): boolean {
  if (!aligned.anySurvivor) return true
  let kept = 0
  for (const m of aligned.survivors) if (m) kept++
  return kept >= COHERENT_SHARE * Math.min(removedLen, insLen)
}

// ── The running-origin engine ────────────────────────────────────────────────

/** A recently removed chunk, kept so a paste that re-inserts it is a MOVE. */
type RecentDeletion = {
  /** Separator-free removed text (1:1 with textMetas). */
  text: string
  ts: number
  textMetas: CharMeta[]
  /** Short ring only: its characters went back into the document (see
   *  forgetShort). Not claimable until one step removes them all again. */
  back?: boolean
}

/**
 * Removed text remembered AT the place it was removed, so undo/redo can put
 * each character's origin back exactly. `pos` is kept in current-document
 * coordinates by mapping it through every later step. Pieces are kept one per
 * removal, in document order: undo puts back the most recent removals first,
 * so a sentence backspaced one key at a time, or a word deleted in the middle
 * of text that was later deleted around it, each come back to the right place.
 */
type Ghost = {
  pos: number
  text: string
  metas: CharMeta[]
  /** Step counter at removal — larger = removed more recently. */
  seq: number
  /** Placed by the step in progress: `pos` is already in new coordinates. */
  fresh?: boolean
  /** Which kind of history event can put it back: text an undo removed comes
   *  back only by a redo; everything else (edits, and text a redo removed)
   *  comes back by an undo. Lets an undo and a redo at the same place, with
   *  the same text, each take the removal they invert. */
  side: HistorySide
  /** Set on a run of single removals joined into one piece (the keys of a
   *  held Backspace or Delete, see extendRun): the end that holds the most
   *  recent key. Undo is last-in-first-out, so a part of the run can only
   *  come back from that end. */
  newest?: 'start' | 'end'
  /** Set on a lone removal (one key): the undo item the editor may have put
   *  it in (see trackUndoItem). The cap keeps or drops such pieces together,
   *  as one undo may need all of them. */
  unit?: number
}

type HistorySide = 'undo' | 'redo'

/** Where an edit step's re-insert sits in the editor's undo history, see
 *  OriginEngine.trackUndoItem. */
type UndoPlace = { id: number | null; joined: boolean; unit: number | null }

/** A replace step's whole removed text. Its undo re-inserts exactly this, and
 *  survivor alignment is not symmetric (the forward and reverse diffs can pick
 *  different anchors), so the undo is matched against the whole instead. */
type Replaced = { pos: number; text: string; metas: CharMeta[]; seq: number; side: HistorySide }

/** Documents remembered for telling an undo from a redo (one per event; they
 *  share structure, so this costs little). Past it, direction is unknown and
 *  restores fall back to "most recent removal". */
const DIRECTION_DEPTH = 2000

/** Every copy of ONE character made by copy and paste of text still in the
 *  document. members[0] is the character first copied; the rest are its
 *  copies in the order they were made (a copy of a copy joins the same chain,
 *  so a sentence moved twice by copy, paste, delete stays linked to the
 *  keystroke it started as). Exactly one member in the document carries the
 *  clean values; see settlePairs. */
type PairChain = {
  members: CharMeta[]
  /** What the paste stamped on each copy (index 0 unused). */
  stamps: { origin: OriginType; ts: number }[]
  /** The first character's values before it was ever copied. */
  clean: { origin: OriginType; ts: number }
}

/** Net-removed text of one changed range (survivors stripped). */
type RemovedChunk = { from: number; text: string; contentOrigin: OriginType; contentTs: number }

/** Stands for "from the base snapshot" wherever metadata is carried around
 *  (in `live` itself that is null). Without it, base text that survived an
 *  edit or was moved looked like brand-new text and took the event's origin. */
const PRIOR: CharMeta = { origin: 'prior', ts: 0 }

const isMovable = (o: OriginType) => o === 'paste' || o === 'drop' || o === 'ai' || o === 'history'
/** Text that came from outside the writer's keyboard in one action. */
const isOutside = (o: OriginType) => o === 'paste' || o === 'drop' || o === 'ai'
const lengthRatio = (a: number, b: number) => Math.min(a, b) / Math.max(a, b)

/**
 * Replays steps and maintains `live`, the per-position origin array aligned
 * with `doc`. computeProvenance (the report) and ProvenancePainter (Time Flow)
 * both run on this one class, so the playback colours cannot drift from the
 * report.
 */
class OriginEngine {
  doc: PMNode
  /** Per-position metadata. null = from the base snapshot. */
  live: (CharMeta | null)[]
  private recent: RecentDeletion[] = []
  /** Removals shorter than OWN_TEXT_MIN, of 2+ characters in one edit step. */
  private recentShort: RecentDeletion[] = []
  private ghosts: Ghost[] = []
  private replaced: Replaced[] = []
  private seq = 0
  /** The piece the previous step left when that step only removed text in
   *  one place (one key of a held Backspace or Delete), and its undo item. */
  private run: { piece: Ghost; seq: number; item: number } | null = null
  /** The undo item the editor's history holds on top, as prosemirror-history
   *  builds it from the edits (see trackUndoItem). null = cannot be told. */
  private undoItem: { step: Step; id: number } | null = null
  /** The same, built with the editor's own delay (no slack): the item a key
   *  may be in. Used only to keep pieces together in the cap. */
  private looseItem: { step: Step; id: number } | null = null
  /** The same, built with the delay plus the slack: a key logged a little
   *  over the delay that the editor may still have put in the previous item.
   *  Used only to refuse a join. */
  private lateItem: { step: Step; id: number } | null = null
  private undoItemIds = 0
  private lastEditTs = -Infinity
  private eventFirst = false
  private chains = new Map<number, PairChain>()
  private nextPairId = 1
  /** Direction of the history event being replayed, when it could be told. */
  private dir: HistorySide | null = null
  /** A legacy history event (no recorded direction) that fits both an undo
   *  and a redo. `dir` then holds only a guess for the stacks; restores pick
   *  the matching removal that is the writer's own text (see cleanScore). */
  private tie = false
  /** Direction of the previous event when it was a history event. */
  private lastDir: HistorySide | null = null
  /** Document before each recent non-undo event / before each recent undo. */
  private done: PMNode[] = []
  private undone: PMNode[] = []

  constructor(doc: PMNode) {
    this.doc = doc
    this.live = new Array(doc.content.size).fill(null)
  }

  /**
   * Call once per event, before its steps. The recorder logs undo and redo
   * alike as source 'history'. Since the historyDir field it also logs which
   * one (`recorded`), and that is used as is.
   *
   * Older sessions carry no direction, so it is worked out here: an undo
   * returns the document to a state it had before an earlier event, a redo to
   * the state it had before an undo. (Same-size check first: Node.eq walks the
   * tree, but most remembered states differ in size.) Both can fit, and then
   * nothing recorded tells them apart: undoing a cut and redoing the undo of
   * a paste of the same text at the same place have identical steps and
   * documents, and so do redoing hand-typed text and undoing the cut of a
   * pasted copy of it (prosemirror-history merges a typing run into one
   * step). Neither stack order nor the previous direction separates them —
   * real sessions show each order with each truth. Such a tie restores the
   * candidate that is most the writer's own text (typed or base snapshot):
   * an honest writer is never relabelled as pasting by a guess, and nothing
   * typed is invented — each candidate is genuine text removed at that exact
   * place, the typed one is keystrokes this writer made there, and
   * notAlreadyInDoc still refuses a character already in the document.
   */
  beginEvent(steps: Step[], origin: OriginType, recorded: HistorySide | null = null): void {
    const before = this.doc
    const push = (stack: PMNode[], d: PMNode) => {
      stack.push(d)
      if (stack.length > DIRECTION_DEPTH) stack.shift()
    }
    this.dir = null
    this.tie = false
    this.eventFirst = true
    // After an undo or redo the editor's top undo item is not one the engine
    // has built, and prosemirror-history starts a new group with the next
    // edit (histTransaction resets prevTime), so nothing joins it.
    if (origin === 'history') {
      this.undoItem = null
      this.looseItem = null
      this.lateItem = null
      this.lastEditTs = -Infinity
    }
    if (origin !== 'history') {
      push(this.done, before)
      this.undone = []
      this.lastDir = null
      return
    }
    let after: PMNode = before
    for (const st of steps) {
      try {
        const r = st.apply(after)
        if (r.doc) after = r.doc
      } catch {
        /* the real application below counts it */
      }
    }
    const size = after.content.size
    const find = (stack: PMNode[]) => {
      for (let i = stack.length - 1; i >= 0; i--) if (stack[i].content.size === size && stack[i].eq(after)) return i
      return -1
    }
    const asUndo = (i: number) => {
      this.dir = this.lastDir = 'undo'
      if (i !== -1) this.done.length = i
      push(this.undone, before)
    }
    const asRedo = (i: number) => {
      this.dir = this.lastDir = 'redo'
      if (i !== -1) this.undone.length = i
      push(this.done, before)
    }
    // The recorder logged the direction (historyDir): nothing to infer. The
    // stacks are still kept, so a later event without the field (a session
    // recorded across the deploy) can still be inferred from them.
    if (recorded === 'undo') return asUndo(find(this.done))
    if (recorded === 'redo') return asRedo(find(this.undone))
    const i = find(this.done)
    const j = find(this.undone)
    if (i !== -1 && j !== -1) {
      // A tie. The stacks follow a guess (a run of undos or of redos goes on);
      // the restores do not rely on it.
      if (this.lastDir === 'redo') asRedo(j)
      else asUndo(i)
      this.tie = true
      return
    }
    if (i !== -1) return asUndo(i)
    if (j !== -1) asRedo(j)
  }

  /** How much of a candidate restore is the writer's own text (typed, or from
   *  the base snapshot). Only consulted on a direction tie. */
  private cleanScore(metas: CharMeta[]): number {
    let n = 0
    for (const m of metas) if (m === PRIOR || m.origin === 'typed' || m.origin === 'prior') n++
    return n
  }

  /** The side a removal made now belongs to (see Ghost.side). */
  private get removalSide(): HistorySide {
    return this.dir === 'undo' ? 'redo' : 'undo'
  }

  /**
   * Apply one step. Returns null when the step cannot apply to the current
   * document (the caller counts it and carries on).
   */
  applyStep(step: Step, origin: OriginType, ts: number): { map: StepMap; removed: RemovedChunk[] } | null {
    const before = this.doc
    // A step recorded against a document state the log does not contain
    // (a batch still in flight, a resumed tab whose base lagged) may not
    // merely fail — ProseMirror can THROW a RangeError while building the
    // result. Either way: skip it, keep going. A replay must never die.
    let res: ReturnType<Step['apply']>
    try {
      res = step.apply(before)
    } catch {
      this.undoItem = null
      this.looseItem = null
      this.lateItem = null
      return null
    }
    if (res.failed || !res.doc) {
      this.undoItem = null
      this.looseItem = null
      this.lateItem = null
      return null
    }
    const afterDoc = res.doc
    const map = step.getMap()
    const item = origin === 'history' ? null : this.trackUndoItem(step, before, ts)

    const ranges: { oldStart: number; oldEnd: number; newStart: number; newEnd: number }[] = []
    map.forEach((oldStart, oldEnd, newStart, newEnd) => ranges.push({ oldStart, oldEnd, newStart, newEnd }))

    const live = this.live
    this.seq += 1
    const removedOut: RemovedChunk[] = []
    // The one ghost piece this step made, when all it did was remove text in
    // one place (a key of a held Backspace or Delete, or a cut).
    let lone: Ghost | null = null
    const soleRemoval = origin !== 'history' && ranges.length === 1 && ranges[0].newEnd === ranges[0].newStart
    const touchedPairs = new Set<number>()
    const note = (m: CharMeta | null) => {
      if (m?.pair) touchedPairs.add(m.pair.id)
    }

    // Rebuild the live array through this step's changed ranges (ascending,
    // non-overlapping in old coords), capturing deletions on the way.
    const next: (CharMeta | null)[] = []
    let cursor = 0
    for (const r of ranges) {
      for (let i = cursor; i < r.oldStart && i < live.length; i++) next.push(live[i])

      const insLen = r.newEnd - r.newStart
      const ins = insLen > 0 ? collectText(afterDoc, r.newStart, r.newEnd) : null
      const removed = r.oldEnd > r.oldStart ? collectText(before, r.oldStart, r.oldEnd) : null
      const removedMetas: CharMeta[] = removed ? removed.positions.map((p) => live[p] ?? PRIOR) : []
      removedMetas.forEach(note)

      // What was genuinely removed, and the metadata each inserted text
      // character keeps (null = new text: it gets this event's origin).
      let netText = removed?.text ?? ''
      let netMetas: CharMeta[] = removedMetas
      let netPositions: number[] | null = removed?.positions ?? null
      let kept: (CharMeta | null)[] = []
      let hadSurvivors = false

      if (ins && ins.text.length > 0) {
        // 1. The WHOLE inserted text is something this document already knows:
        //    an undo/redo putting removed text back where it was, a move of a
        //    recently removed chunk, or a copy of text still in the document.
        //    Tried before survivor alignment, because a moved sentence pasted
        //    over a selection always shares a few short runs with what it
        //    replaces ("the ", " and ") and those coincidences used to block
        //    the move and leave the student's own sentence labelled as paste.
        let whole: (CharMeta | null)[] | null = null
        let aligned: ReplaceAlignment | null = null
        if (origin === 'history') {
          // Where an older removal that sat after restored character k-1
          // goes: right behind that character (not at the next one, which
          // may be in the following paragraph).
          const landsAt = (k: number) => (k === 0 ? r.newStart : k < ins.positions.length ? ins.positions[k - 1] + 1 : r.newEnd)
          whole = this.restoreReplaced(r.oldStart, ins.text) ?? this.restoreGhost(r.oldStart, r.oldEnd, ins.text, landsAt)
          // Nothing removed at this place spells the text. Before reaching for
          // the move ring, look at what this very step removes. An undo of a
          // paste that went OVER a selection and kept all of it ("P" pasted
          // over with "P + more") stores no removal, because nothing net was
          // removed, and its undo re-inserts P over P + more: every character
          // of P is still right there, and keeps its own metadata. The move
          // ring used to win here (no time window or length check for
          // history) and handed P's matching characters the origin of any
          // phrase P contains that had been deleted earlier — one undo turned
          // an uncited paste or an Ask AI insert into typed + unknown.
          if (!whole && removed) aligned = alignReplace(removed.text, removedMetas, ins.text)
        }
        // In-place survivors covering the whole text settle it. Otherwise the
        // move ring may still restore the text, but only from a removal of
        // about the same length (as for a paste), never from a phrase that
        // merely occurs inside it (see findTransplant).
        const inPlace = !!aligned && aligned.survivors.every(Boolean)
        // "Pure insert" = the step removes no TEXT. A paste of a line cut with its
        // paragraph break, into an empty paragraph or at a paragraph's start,
        // replaces paragraph tokens only, and is still a pure insert.
        if (!whole && isMovable(origin) && !inPlace) whole = this.findTransplant(ins.text, ts, origin, !removed || removed.text.length === 0)
        if (whole) whole = this.notAlreadyInDoc(whole, r)
        if (!whole && (origin === 'paste' || origin === 'drop') && ranges.length === 1) {
          whole = this.pairWithOriginal(ins.text, before, r, { origin, ts })
        }
        if (whole) {
          kept = whole
        } else if (removed) {
          // 2. Otherwise align against what the step removed: unchanged text
          //    keeps its original origin (no laundering by editing nearby) and
          //    only the net-removed middle is a deletion.
          aligned ??= alignReplace(removed.text, removedMetas, ins.text)
          // Outside text pasted, dropped or inserted over a selection keeps
          // survivors only when it is an edit of the selection (see
          // coherentSurvivors); otherwise every inserted character is the
          // event's and the whole selection is removed.
          if (isOutside(origin) && !coherentSurvivors(aligned, removed.text.length, ins.text.length)) {
            aligned =
              ((origin === 'paste' || origin === 'drop') && this.ownCopyOverOriginal(ins.text, before, removed, removedMetas)) ||
              { netText: removed.text, netMetas: removedMetas, survivors: [], anySurvivor: false }
          }
          netText = aligned.netText
          netMetas = aligned.netMetas as CharMeta[]
          kept = aligned.survivors
          hadSurvivors = aligned.anySurvivor
          if (hadSurvivors) netPositions = null
          if (origin === 'history' && aligned.anySurvivor) {
            // Undo of an edit inside existing text: the characters that are
            // not survivors are the ones being put back.
            const freshIdx: number[] = []
            for (let j = 0; j < ins.text.length; j++) if (!kept[j]) freshIdx.push(j)
            let fresh = ''
            for (const j of freshIdx) fresh += ins.text[j]
            const landsAt = (k: number) => (k === 0 ? r.newStart : k < freshIdx.length ? ins.positions[freshIdx[k - 1]] + 1 : r.newEnd)
            let back: (CharMeta | null)[] | null = fresh ? this.restoreGhost(r.oldStart, r.oldEnd, fresh, landsAt) : null
            if (back) back = this.notAlreadyInDoc(back, r)
            if (back) {
              kept = kept.slice()
              freshIdx.forEach((j, k) => (kept[j] = back![k]))
            }
          }
        }
      }

      if (removed && netText.length > 0) {
        if (netText.trim().length > 0) {
          // Read the removed text's origin now: settling a copy pair below
          // may re-stamp these very characters.
          const dom = dominantMeta(netMetas)
          removedOut.push({
            from: r.oldStart,
            contentOrigin: dom.origin,
            contentTs: dom.ts,
            // Pure deletion → keep block separators for a readable ghost;
            // replace → the net-removed middle.
            text:
              insLen === 0
                ? before.textBetween(Math.max(0, r.oldStart), Math.min(r.oldEnd, before.content.size), '\n', '')
                : netText,
          })
        }
        // The move ring holds sentence-sized chunks only: typo backspaces
        // would otherwise push a real cut out of its 24 entries.
        if (netText.trim().length >= OWN_TEXT_MIN) {
          this.recent.push({ text: netText, ts, textMetas: netMetas })
          if (this.recent.length > RECENT_DELETION_WINDOW) this.recent.shift()
        }
        const revived = insLen === 0 && this.recentShort.length > 0 ? this.reviveShort(netText, netMetas, ts) : false
        if (netText.trim().length < OWN_TEXT_MIN && !revived && insLen === 0 && netText.trim().length >= SHORT_MOVE_MIN) {
          // A cut, a select + Delete, a word deleted at once, the delete half
          // of a drag, or an undo that takes text out (a short move pasted in
          // the wrong place, undone, pasted again where it belongs): a pure
          // removal of 2+ characters in one step. Not a single Backspace /
          // Delete key (one char), and not text typed or pasted over (that
          // removal was a replacement, not a cut). Like the long ring, which
          // has always taken history removals; notAlreadyInDoc and forgetShort
          // keep a removal from being claimed while its text is in the doc,
          // and reviveShort has already renewed this exact removal if it was
          // remembered before.
          this.recentShort.push({ text: netText, ts, textMetas: netMetas })
          if (this.recentShort.length > SHORT_RING) this.recentShort.shift()
        }
        const made = this.addGhost(r, netText, netMetas, netPositions)
        if (soleRemoval && made.length === 1) lone = made[0]
        if (hadSurvivors && removed.text.length <= REPLACED_MAX_CHARS) {
          this.replaced.push({ pos: r.newStart, text: removed.text, metas: removedMetas, seq: this.seq, side: this.removalSide })
          if (this.replaced.length > REPLACED_LIMIT) this.replaced.shift()
        }
      }

      if (insLen > 0 && ins) {
        // Characters a short removal held are back in the document (an undo
        // restored them): that removal can no longer be claimed as a move.
        if (this.recentShort.length > 0) this.forgetShort(kept, ins.text, origin === 'history')
        // One metadata object per character: the object is the character's
        // identity, which is how "this exact character is already in the
        // document" is checked before anything is carried over.
        const insMetas = new Array<CharMeta | null>(insLen).fill(null)
        for (let j = 0; j < ins.positions.length; j++) {
          const m = kept[j]
          if (m) note(m)
          insMetas[ins.positions[j] - r.newStart] = m === PRIOR ? null : (m ?? { origin, ts })
        }
        for (let k = 0; k < insMetas.length; k++) next.push(insMetas[k]) // no spread: a 100k-char paste overflowed the call stack
      }
      cursor = r.oldEnd
    }
    for (let i = cursor; i < live.length; i++) next.push(live[i])

    // Defensive: keep the array exactly doc-sized even if a step surprised us.
    const want = afterDoc.content.size
    if (next.length > want) next.length = want
    while (next.length < want) next.push(null)

    this.live = next
    this.doc = afterDoc
    this.settleGhosts(map, this.seq, lone, item)
    this.settlePairs(touchedPairs)
    return { map, removed: removedOut }
  }

  // ── undo / redo: removed text remembered in place ──────────────────────────

  /**
   * Remember removed text at its position. Earlier removals that sat INSIDE
   * the removed range stay where they were: the new text is split around
   * them, so the pieces read in document order. (`charPos` gives each
   * character's old position; it is null when the removed characters were not
   * contiguous, and the text then goes in as one piece.)
   */
  private addGhost(
    r: { oldStart: number; oldEnd: number; newStart: number },
    text: string,
    metas: CharMeta[],
    charPos: number[] | null,
  ): Ghost[] {
    const made: Ghost[] = []
    const piece = (from: number, to: number): Ghost => {
      const g: Ghost = { pos: r.newStart, text: text.slice(from, to), metas: metas.slice(from, to), seq: this.seq, fresh: true, side: this.removalSide }
      made.push(g)
      return g
    }
    const out: Ghost[] = []
    let placed = false
    let done = 0
    for (const o of this.ghosts) {
      if (!placed && !o.fresh) {
        if (o.pos >= r.oldEnd) {
          if (done < text.length) out.push(piece(done, text.length))
          placed = true
        } else if (charPos && o.pos > r.oldStart) {
          let k = done
          while (k < charPos.length && charPos[k] < o.pos) k++
          if (k > done) out.push(piece(done, k))
          done = k
        }
      }
      out.push(o)
    }
    if (!placed && done < text.length) out.push(piece(done, text.length))
    this.ghosts = out
    return made
  }

  /** After a step: move remembered removals to post-step coordinates (they
   *  stay BEFORE text inserted at their position) and cap the stores. */
  private settleGhosts(map: StepMap, seq: number, lone: Ghost | null, item: UndoPlace | null): void {
    if (this.replaced.length) {
      for (const rec of this.replaced) if (rec.seq !== seq) rec.pos = map.map(rec.pos, -1)
    }
    if (this.ghosts.length === 0) {
      this.run = null
      return
    }
    let sorted = true
    let prev = -1
    for (const g of this.ghosts) {
      if (g.fresh) g.fresh = false
      else g.pos = map.map(g.pos, -1)
      if (g.pos < prev) sorted = false
      prev = g.pos
    }
    // Array order is document order among pieces at one position; a stable
    // sort keeps that while restoring order between positions.
    if (!sorted) this.ghosts.sort((a, b) => a.pos - b.pos)
    // before the cap, which could otherwise evict the previous key's piece
    this.extendRun(lone, item)
    if (this.ghosts.length > GHOST_LIMIT) this.capGhosts(seq)
  }

  /**
   * Follow the undo item prosemirror-history builds from an edit step, the
   * way its Branch.addTransform does: the step's inverse joins the top item
   * when ReplaceStep.merge accepts the pair (a held Backspace or Delete: each
   * key's re-insert is adjacent to the last), unless the edit starts a new
   * undo group (more than newGroupDelay after the previous edit). One item is
   * one step of the undo, so everything in it comes back together.
   *
   * The editor groups by the transaction's own time, the log stamps an event
   * after its transaction ran, so a recorded gap near the delay can be on
   * either side of it. Joining keys the editor kept apart is the costly
   * mistake: one undo then needs whole newer pieces plus part of the joined
   * one, which fails (honest text back as "history"), or takes the joined
   * piece over the newer ones when its text matches (another character's
   * origin). Keeping apart keys the editor joined is cheaper, provided that
   * no later key is then joined across an item the editor closed (below): an
   * undo takes several whole pieces together, and the cap keeps them together
   * through `unit`. It costs only when a boundary the log does not show also
   * cuts that item, so that an undo needs whole pieces plus part of one more,
   * which comes back as "history".
   *
   * So three trackers follow the items: `sure` starts a new item unless the
   * gap is clearly under the delay (delay minus slack), `loose` uses the
   * editor's own delay, and `late` starts one only when the gap is clearly
   * over it (delay plus slack). They can disagree about more than the one key
   * at the boundary: a tap logged 350-500 ms after typing joins the typing's
   * item for `loose` and `late` but starts one of its own for `sure`; if the
   * editor joined it, the next quick tap cannot merge with the editor's top
   * item, which is now a replace step, so the editor starts a new item for
   * it, while `sure` merges it. A tap logged just over 500 ms that the editor
   * saw just under it does the same to `sure` and `loose`, and only `late`
   * follows the editor. A key therefore joins the previous key's piece
   * (`joined`) only when all three trackers put it in the previous key's
   * item: wherever in the slack the editor's gap lies, the editor joined
   * them. `id` is `sure`'s item, and `unit` is `loose`'s: the item the key
   * may be in, which the cap keeps together.
   *
   * `id` and `unit` are null when the top item cannot be told (a step that did
   * not apply), and then nothing joins until the next new group. Not visible
   * here: IME composition grouping, closeHistory, steps kept out of the
   * history, and a logging lag that differs by more than the slack. If one of
   * those splits what was joined, the undo restores part of a run: that comes
   * back as "history", or, where the writer removed the same text right
   * beside it, may take that text's metadata instead.
   */
  private trackUndoItem(step: Step, before: PMNode, ts: number): UndoPlace {
    const gap = ts - this.lastEditTs
    const first = this.eventFirst
    this.eventFirst = false
    this.lastEditTs = ts
    let inv: Step
    try {
      inv = step.invert(before)
    } catch {
      this.undoItem = null
      this.looseItem = null
      this.lateItem = null
      return { id: null, joined: false, unit: null }
    }
    const follow = (top: { step: Step; id: number } | null, newGroup: boolean): { top: { step: Step; id: number } | null; joined: boolean } => {
      if (!newGroup) {
        if (!top) return { top: null, joined: false } // it may have joined an item not seen
        const merged = inv.merge(top.step)
        if (merged) return { top: { step: merged, id: top.id }, joined: true }
      }
      return { top: { step: inv, id: ++this.undoItemIds }, joined: false }
    }
    const sure = follow(this.undoItem, first && !(gap <= HISTORY_GROUP_MS - HISTORY_GROUP_SLACK_MS))
    const loose = follow(this.looseItem, first && !(gap <= HISTORY_GROUP_MS))
    const late = follow(this.lateItem, first && !(gap <= HISTORY_GROUP_MS + HISTORY_GROUP_SLACK_MS))
    this.undoItem = sure.top
    this.looseItem = loose.top
    this.lateItem = late.top
    // Join only where all three trackers agree the editor put this key in
    // the previous key's item (see above).
    return { id: sure.top?.id ?? null, joined: sure.joined && loose.joined && late.joined, unit: loose.top?.id ?? null }
  }

  /**
   * A held Backspace or Delete removes one character per step, and its undo
   * puts the whole run back at once. Kept as one piece per key, a long honest
   * run was cut short by the cap once the session held many other removals,
   * and then the whole run came back as "history". So a removal joins the
   * previous step's piece when that step was also a lone removal whose
   * re-insert is in the same undo item (so the undo always restores the two
   * together), at the same place, on the same side, and the two pieces sit
   * next to each other. The joined piece keeps this step's seq and text in
   * document order (a Backspace run grows at its start, a Delete run at its
   * end), and records that end as `newest`. A key that would grow the run at
   * its other end starts a new piece. The join carries only characters
   * genuinely removed there, with their own metadata.
   */
  private extendRun(lone: Ghost | null, item: UndoPlace | null): void {
    const prev = this.run
    this.run = null
    if (!lone || !item) return
    if (item.unit !== null) lone.unit = item.unit
    if (item.id === null) return
    let cur = lone
    if (prev && item.joined && prev.item === item.id && prev.seq === this.seq - 1) {
      const p = prev.piece
      const i = this.ghosts.indexOf(lone)
      const after = i > 0 && this.ghosts[i - 1] === p // the new key sits at the run's end
      const before = !after && this.ghosts[i + 1] === p // ... or at its start
      const at = after ? 'end' : 'start'
      if ((after || before) && p.pos === lone.pos && p.side === lone.side && (!p.newest || p.newest === at)) {
        cur = after
          ? { pos: p.pos, text: p.text + lone.text, metas: p.metas.concat(lone.metas), seq: lone.seq, side: lone.side, newest: at, unit: lone.unit }
          : { pos: p.pos, text: lone.text + p.text, metas: lone.metas.concat(p.metas), seq: lone.seq, side: lone.side, newest: at, unit: lone.unit }
        this.ghosts.splice(after ? i - 1 : i, 2, cur)
      }
    }
    this.run = { piece: cur, seq: this.seq, item: item.id }
  }

  /**
   * Keep the ghost store at GHOST_LIMIT pieces. Whole removals go, oldest
   * first, and never the one just settled: one removal across many old
   * deletion sites splits into that many pieces, and a strict seq cutoff used
   * to drop every ghost, this step's included. A removal is one seq, or, for
   * the keys of one possible undo item (`unit`, see trackUndoItem), all of
   * its pieces: one undo may need them all, so they go or stay together.
   *
   * Removals shorter than a sentence (a unit counts as short when each of its
   * pieces is) go before longer ones, so typo-sized removals cannot push out
   * the ghost of a cut paragraph; they only compete with each other. That
   * pass leaves the newest of them alone, up to GHOST_RECENT_KEEP pieces in
   * all, so short removals the writer undoes one by one, or slow taps the
   * editor undoes together, are not wiped by every cap once long ones fill
   * the store. A unit bigger than that budget gets no such protection, so
   * many keys in one undo item cannot shield themselves and push out a long
   * ghost instead. Once the old pieces between them are gone, a removal's own
   * pieces at one place are joined back into one. Trims to GHOST_TRIM so the
   * cap runs once per hundred removals, not on each.
   */
  private capGhosts(current: number): void {
    const currentKey = `s${current}`
    const keyOf = (g: Ghost) => (g.seq === current || g.unit === undefined ? `s${g.seq}` : `u${g.unit}`)
    const evict = (shortOnly: boolean): boolean => {
      const groups = new Map<string, { n: number; len: number; newest: number; eachShort: boolean; unit: boolean }>()
      for (const g of this.ghosts) {
        const k = keyOf(g)
        const gr = groups.get(k)
        const short = g.text.length < OWN_TEXT_MIN
        if (gr) {
          gr.n++
          gr.len += g.text.length
          if (g.seq > gr.newest) gr.newest = g.seq
          if (!short) gr.eachShort = false
        } else groups.set(k, { n: 1, len: g.text.length, newest: g.seq, eachShort: short, unit: k[0] === 'u' })
      }
      const isShort = (gr: { len: number; eachShort: boolean; unit: boolean }) => (gr.unit ? gr.eachShort : gr.len < OWN_TEXT_MIN)
      const keep = new Set<string>()
      if (shortOnly) {
        // the newest short removals, while they fit the budget
        let budget = GHOST_RECENT_KEEP
        for (const [k, gr] of [...groups.entries()].sort((a, b) => b[1].newest - a[1].newest)) {
          if (budget <= 0) break
          if (!isShort(gr) || gr.n > budget) continue
          keep.add(k)
          budget -= gr.n
        }
      }
      const order = [...groups.entries()]
        .filter(([k, gr]) => k !== currentKey && (!shortOnly || (isShort(gr) && !keep.has(k))))
        .sort((a, b) => a[1].newest - b[1].newest)
      const drop = new Set<string>()
      let count = this.ghosts.length
      for (const [k, gr] of order) {
        if (count <= GHOST_TRIM) break
        drop.add(k)
        count -= gr.n
      }
      if (drop.size) this.ghosts = this.ghosts.filter((g) => !drop.has(keyOf(g)))
      return drop.size > 0
    }
    const join = () => {
      const out: Ghost[] = []
      for (const g of this.ghosts) {
        const prev = out[out.length - 1]
        if (prev && prev.seq === g.seq && prev.pos === g.pos && prev.side === g.side && !prev.fresh && !g.fresh) {
          out[out.length - 1] = { ...prev, text: prev.text + g.text, metas: prev.metas.concat(g.metas), newest: prev.newest === g.newest ? prev.newest : undefined }
        } else out.push(g)
      }
      this.ghosts = out
    }
    if (evict(true)) join()
    if (this.ghosts.length > GHOST_LIMIT && evict(false)) join()
  }

  /**
   * An undo/redo is re-inserting `text` at `pos` (replacing [pos, end)). If
   * exactly that text was removed at exactly that place, hand back the
   * metadata it had and forget the pieces. The match is on position AND text:
   * two deleted "e"s in different places are never confused, so a pasted
   * character cannot pick up a typed character's origin. No length floor —
   * the position makes even a single character unambiguous.
   *
   * Undo is last-in-first-out, so the text coming back is the most recently
   * removed pieces at this position, read in document order. When two runs
   * spell the text (the same sentence removed at the same place once by an
   * edit and once by an undo), the one on this event's side wins: an undo
   * takes back what an edit removed, a redo what an undo removed.
   * `landsAt(k)` is where character k of the restored text ends up; older
   * pieces that sit between or after the restored ones are moved there.
   *
   * Last, a burst that mixed Backspace, typing and Forward-Delete leaves its
   * pieces at both ends of the typed text the undo replaces, so if nothing
   * at `pos` matches, the pieces anywhere in [pos, end] are tried together.
   */
  private restoreGhost(pos: number, end: number, text: string, landsAt: (k: number) => number): CharMeta[] | null {
    const here: number[] = []
    const span: number[] = []
    this.ghosts.forEach((g, i) => {
      if (g.fresh) return
      if (g.pos === pos) here.push(i)
      if (g.pos >= pos && g.pos <= end) span.push(i)
    })
    if (here.length > 0) {
      const run = this.pickRun(here, text)
      if (run) return this.takeRun(here, run, pos, text, landsAt)
      const part = this.restorePart(here, pos, text, landsAt)
      if (part) return part
    }
    if (end > pos && span.length > here.length) {
      const run = this.pickRun(span, text)
      if (run) return this.takeRun(span, run, pos, text, landsAt)
    }
    return null
  }


  /** Runs of the most recent removals among `cands` (array = document order)
   *  that spell `text`; the newest one on this event's side, else the newest.
   *  A run may pass over newer pieces (removals this undo does not put back
   *  here, or whose text came back another way), with one exception: a newer
   *  piece of the same possible undo item (`unit`) as a piece the run takes,
   *  when the newest end of that newer piece spells `text`. An item split by
   *  a boundary the log does not show comes back newest keys first, so that
   *  end is what this undo puts back; restorePart takes it. */
  private pickRun(cands: number[], text: string): { chosen: Set<number>; inOrder: number[] } | null {
    const byRecency = [...cands].sort((a, b) => this.ghosts[b].seq - this.ghosts[a].seq)
    let fallback: { chosen: Set<number>; inOrder: number[] } | null = null
    let bestScore = -1
    const skippedUnits = new Set<number>()
    const newestEndSpells = (g: Ghost) => g.text.length > text.length && ((g.newest !== 'end' && g.text.startsWith(text)) || (g.newest !== 'start' && g.text.endsWith(text)))
    for (let skip = 0; skip < byRecency.length; skip++) {
      if (skip > 0) {
        const g = this.ghosts[byRecency[skip - 1]]
        if (g.unit !== undefined && newestEndSpells(g)) skippedUnits.add(g.unit)
      }
      const chosen = new Set<number>()
      let len = 0
      let passesOver = false
      for (let k = skip; k < byRecency.length && len < text.length; k++) {
        chosen.add(byRecency[k])
        len += this.ghosts[byRecency[k]].text.length
        const u = this.ghosts[byRecency[k]].unit
        if (u !== undefined && skippedUnits.has(u)) passesOver = true
      }
      if (len !== text.length || passesOver) continue
      const inOrder = cands.filter((i) => chosen.has(i))
      if (inOrder.map((i) => this.ghosts[i].text).join('') !== text) continue
      const run = { chosen, inOrder }
      if (this.tie) {
        const score = this.cleanScore(inOrder.flatMap((i) => this.ghosts[i].metas))
        if (!fallback || score > bestScore) { fallback = run; bestScore = score }
        continue
      }
      if (!this.dir || inOrder.every((i) => this.ghosts[i].side === this.dir)) return run
      fallback ??= run
    }
    return fallback
  }

  private takeRun(
    cands: number[],
    run: { chosen: Set<number>; inOrder: number[] },
    pos: number,
    text: string,
    landsAt: (k: number) => number,
  ): CharMeta[] {
    const { chosen, inOrder } = run
    const metas: CharMeta[] = []
    const first = inOrder[0]
    const last = inOrder[inOrder.length - 1]
    let off = 0
    for (const i of cands) {
      const g = this.ghosts[i]
      if (chosen.has(i)) {
        for (const m of g.metas) metas.push(m)
        off += g.text.length
      } else if (i > first || g.pos > pos) {
        // after the start of the restored text, or anchored inside the range
        // this step replaces: re-anchor behind the restored character before it
        g.pos = landsAt(i > last ? text.length : off)
        g.fresh = true
      }
    }
    this.ghosts = this.ghosts.filter((_, i) => !chosen.has(i))
    this.forgetRecent(text)
    return metas
  }

  /** Part of one piece at `pos` (a removal made in one step, restored in several). */
  private restorePart(here: number[], pos: number, text: string, landsAt: (k: number) => number): CharMeta[] | null {
    const byRecency = [...here].sort((a, b) => this.ghosts[b].seq - this.ghosts[a].seq)
    // A joined run comes back only from the end its latest key is at.
    const fromStart = (g: Ghost) => g.newest !== 'end' && g.text.startsWith(text)
    const fromEnd = (g: Ghost) => g.newest !== 'start' && g.text.endsWith(text)
    const partScore = (i: number) => {
      const g = this.ghosts[i]
      if (fromStart(g)) return this.cleanScore(g.metas.slice(0, text.length))
      if (fromEnd(g)) return this.cleanScore(g.metas.slice(g.text.length - text.length))
      return -1
    }
    const order = this.tie ? [...byRecency].sort((a, b) => partScore(b) - partScore(a)) : this.dir ? [...byRecency.filter((i) => this.ghosts[i].side === this.dir), ...byRecency.filter((i) => this.ghosts[i].side !== this.dir)] : byRecency
    for (const i of order) {
      const g = this.ghosts[i]
      const atStart = fromStart(g)
      if (!atStart && !fromEnd(g)) continue
      const cutAt = atStart ? text.length : g.text.length - text.length
      const metas = atStart ? g.metas.slice(0, cutAt) : g.metas.slice(cutAt)
      const rest: Ghost = atStart
        ? { pos: landsAt(text.length), text: g.text.slice(cutAt), metas: g.metas.slice(cutAt), seq: g.seq, fresh: true, side: g.side, newest: g.newest, unit: g.unit }
        : { pos, text: g.text.slice(0, cutAt), metas: g.metas.slice(0, cutAt), seq: g.seq, side: g.side, newest: g.newest, unit: g.unit }
      for (const j of here) {
        if (j > i) {
          this.ghosts[j].pos = landsAt(text.length)
          this.ghosts[j].fresh = true
        }
      }
      this.ghosts[i] = rest
      if (rest.text.length === 0) this.ghosts.splice(i, 1)
      return metas
    }
    return null
  }

  /** The undo of a replace step: the whole removed text goes back in (the
   *  newest such record on this event's side first). */
  private restoreReplaced(pos: number, text: string): CharMeta[] | null {
    let pick = -1
    let bestScore = -1
    for (let i = this.replaced.length - 1; i >= 0; i--) {
      const rec = this.replaced[i]
      if (rec.pos !== pos || rec.text !== text) continue
      if (this.tie) {
        const score = this.cleanScore(rec.metas)
        if (score > bestScore) { pick = i; bestScore = score }
        continue
      }
      if (pick === -1) pick = i
      if (!this.dir || rec.side === this.dir) {
        pick = i
        break
      }
    }
    if (pick === -1) return null
    const rec = this.replaced[pick]
    this.replaced.splice(pick, 1)
    // its net-removed pieces are covered by this restore
    this.ghosts = this.ghosts.filter((g) => !(g.seq === rec.seq && g.pos === pos))
    this.forgetRecent(text)
    return rec.metas
  }

  /**
   * The backstop behind every carry-over: a character that is already in the
   * document (outside the range this step removes) cannot be put there a
   * second time. Whatever a stale record claims, such characters fall back to
   * the event's own origin — so no sequence of cut / paste / undo / redo can
   * make two typed copies out of one.
   */
  private notAlreadyInDoc(
    metas: (CharMeta | null)[],
    r: { oldStart: number; oldEnd: number },
  ): (CharMeta | null)[] | null {
    const wanted = new Set<CharMeta>()
    for (const m of metas) if (m && m !== PRIOR) wanted.add(m)
    if (wanted.size === 0) return metas
    const present = new Set<CharMeta>()
    const live = this.live
    for (let i = 0; i < live.length; i++) {
      if (i >= r.oldStart && i < r.oldEnd) continue
      const m = live[i]
      if (m && wanted.has(m)) present.add(m)
    }
    if (present.size === 0) return metas
    if (present.size === wanted.size) return null
    return metas.map((m) => (m && present.has(m) ? null : m))
  }

  /**
   * Set aside every short removal whose characters this step puts back. Without
   * it a restored word stayed claimable: cut "grandmother ", undo, Backspace
   * it key by key (single keys are never candidates), then paste the word
   * from outside, and the paste took the cut's typed metadata, because by
   * then none of those characters was in the document for notAlreadyInDoc
   * to see. Matched by metadata identity; base-snapshot text has no identity
   * (PRIOR is shared), so a restore of it sets aside an all-PRIOR removal of
   * the same text. A set-aside removal is claimable again only once one step
   * purely removes all of it again (reviveShort).
   */
  private forgetShort(kept: (CharMeta | null)[], insText: string, restore: boolean): void {
    let back: Set<CharMeta> | null = null
    let prior = false
    for (const m of kept) {
      if (!m) continue
      if (m === PRIOR) prior = true
      else (back ??= new Set()).add(m)
    }
    if (!back && !prior) return
    for (const d of this.recentShort) {
      let own = false
      let hit = false
      for (const m of d.textMetas) {
        if (m === PRIOR) continue
        own = true
        if (back?.has(m)) { hit = true; break }
      }
      if (hit || (!own && restore && prior && insText.includes(d.text.trim()))) d.back = true
    }
  }

  /**
   * A pure removal that takes ALL of a set-aside short removal's characters
   * out of the document at once makes it claimable again, from now: the word
   * left in one step, as by a cut. Typing fast, cutting a word within the
   * editor's grouping delay, pressing undo (which takes out the cut's restore
   * and the typing together) and pasting the word stays a move. Backspacing
   * the restored word key by key never does this. Returns whether a removal
   * of exactly this text was renewed (so it is not remembered twice).
   */
  private reviveShort(netText: string, netMetas: CharMeta[], ts: number): boolean {
    let gone: Set<CharMeta> | null = null
    let same = false
    for (const d of this.recentShort) {
      if (!d.back) continue
      let own = false
      let all = true
      for (const m of d.textMetas) {
        if (m === PRIOR) continue
        own = true
        gone ??= new Set(netMetas)
        if (!gone.has(m)) { all = false; break }
      }
      if (own ? !all : !netText.includes(d.text.trim())) continue
      d.back = false
      d.ts = ts
      if (d.text === netText) same = true
    }
    return same
  }

  private forgetRecent(text: string): void {
    if (text.trim().length < OWN_TEXT_MIN) return
    for (let i = this.recent.length - 1; i >= 0; i--) {
      const d = this.recent[i]
      if (lengthRatio(d.text.length, text.length) < MOVE_LEN_RATIO) continue
      if (d.text.includes(text) || text.includes(d.text)) {
        this.recent.splice(i, 1)
        return
      }
    }
  }

  // ── moves: paste of a recently removed chunk ───────────────────────────────

  /**
   * Find a transplant source for an inserted chunk of text among recently
   * removed chunks. Returns per-text-char metas aligned to `insText`, or null.
   * A chunk is used ONCE: one cut is one move, however many times the
   * clipboard is pasted afterwards.
   *
   * Every match needs a removed chunk of about the inserted text's own length,
   * history included. An undo/redo whose ghost is gone (the store is capped)
   * used to take any ring phrase it merely CONTAINS: a 22-character typed
   * phrase handed its origin to part of a 184-character uncited paste, and
   * the rest fell to "history", so the paste label vanished.
   */
  private findTransplant(insText: string, ts: number, origin: OriginType, pureInsert: boolean): (CharMeta | null)[] | null {
    if (insText.trim().length < OWN_TEXT_MIN) return pureInsert ? this.findShortMove(insText, ts, origin) : null
    const isHistory = origin === 'history'

    // Pastes/drops also require the move window; history matches without one
    // (an undo may restore a cut made long ago).
    for (let i = this.recent.length - 1; i >= 0; i--) {
      const d = this.recent[i]
      if (!isHistory && ts - d.ts > MOVE_WINDOW_MS) continue
      if (lengthRatio(d.text.length, insText.length) < MOVE_LEN_RATIO) continue
      const inDeleted = d.text.indexOf(insText)
      if (inDeleted !== -1) {
        this.recent.splice(i, 1)
        return d.textMetas.slice(inDeleted, inDeleted + insText.length)
      }
      const inInserted = insText.indexOf(d.text)
      if (inInserted !== -1) {
        this.recent.splice(i, 1)
        const out = new Array<CharMeta | null>(insText.length).fill(null)
        for (let j = 0; j < d.text.length; j++) out[inInserted + j] = d.textMetas[j]
        return out
      }
    }
    return null
  }

  /**
   * A paste or drop of a word or phrase under OWN_TEXT_MIN: a move when its
   * whole text equals, up to spaces at either end, text one edit step purely
   * removed in the last two minutes (a cut, the delete half of a drag, or an
   * undo that took the text out, e.g. of a paste made in the wrong place).
   * Exact, not the 0.9 ratio; claimed once; never an Ask AI insert (moves are
   * clipboard and drag actions) and never a history event (undo has the
   * positional ghosts); and only where the paste removes no text (a collapsed
   * selection, or one over paragraph breaks only, as when a line cut with its
   * break is pasted into an empty paragraph), so a short coincidence never
   * overrides what a paste over a selected text keeps in place.
   * Before this, every such move was uncited paste.
   */
  private findShortMove(insText: string, ts: number, origin: OriginType): (CharMeta | null)[] | null {
    if (origin !== 'paste' && origin !== 'drop') return null
    const core = insText.trim()
    if (core.length < SHORT_MOVE_MIN) return null
    for (let i = this.recentShort.length - 1; i >= 0; i--) {
      const d = this.recentShort[i]
      if (d.back || ts - d.ts > SHORT_MOVE_WINDOW_MS) continue
      if (d.text.trim() !== core) continue
      this.recentShort.splice(i, 1)
      const out = new Array<CharMeta | null>(insText.length).fill(null)
      const at = insText.indexOf(core)
      const from = d.text.indexOf(core)
      for (let j = 0; j < core.length; j++) out[at + j] = d.textMetas[from + j]
      // spaces that were removed with it come along too
      for (let j = 0; j < at && from - at + j >= 0; j++) if (insText[j] === d.text[from - at + j]) out[j] = d.textMetas[from - at + j]
      for (let j = at + core.length; j < insText.length; j++) {
        const k = from + (j - at)
        if (k < d.text.length && insText[j] === d.text[k]) out[j] = d.textMetas[k]
      }
      return out
    }
    return null
  }

  // ── copies: paste of text that is still in the document ────────────────────

  /**
   * A paste whose whole text already exists in the document is a copy of the
   * student's own text. The copy is labelled PASTE and stays paste for as long
   * as the original is there — duplicating typed text must not grow the typed
   * share (the whitewash guard). But copy → paste → delete the original is
   * how many people move a sentence, so each pasted character joins the chain
   * of the character it copies; settlePairs gives the clean values to one
   * member of the chain that is in the document, the earliest made. So the
   * typed total never exceeds what was typed, a sentence can be moved this way
   * any number of times, undoing back to the start hands the clean values back
   * to the first character, and an original that was itself pasted or
   * assistant text hands over exactly that origin.
   *
   * Returns the copy's metadata. The original's metadata object is tagged in
   * place, never replaced: that object is the character's identity, which
   * ghosts, the move ring and undo all hold on to, and the identity checks
   * (notAlreadyInDoc, settlePairs) depend on it.
   */
  private pairWithOriginal(
    insText: string,
    beforeDoc: PMNode,
    r: { oldStart: number; oldEnd: number },
    stamp: { origin: OriginType; ts: number },
  ): (CharMeta | null)[] | null {
    // Not for a word or short phrase: one that occurs once in the document is
    // still easy to meet by coincidence (an outside paste of it would turn
    // typed when the writer later deletes their own), and in review fuzzing
    // such pairings broke undo / redo consistency. So copy, paste, delete
    // the original of fewer than 15 characters stays paste (a cut or drag of
    // one is a move, see findShortMove).
    if (insText.trim().length < OWN_TEXT_MIN) return null
    const docText = collectText(beforeDoc, 0, beforeDoc.content.size)
    let at = -1
    for (let from = 0; ; from = at + 1) {
      at = docText.text.indexOf(insText, from)
      if (at === -1) return null
      const first = docText.positions[at]
      const last = docText.positions[at + insText.length - 1]
      // The original must lie wholly outside what this step replaces or splits.
      if (last < r.oldStart || first >= r.oldEnd) break
    }
    const out = new Array<CharMeta | null>(insText.length).fill(null)
    let paired = 0
    for (let j = 0; j < insText.length; j++) {
      const p = docText.positions[at + j]
      const m = this.live[p]
      // Text from the base snapshot has no recorded origin to hand over.
      if (!m) continue
      let id = m.pair?.id
      let chain = id !== undefined ? this.chains.get(id) : undefined
      if (!chain || id === undefined) {
        id = this.nextPairId++
        chain = { members: [m], stamps: [stamp], clean: { origin: m.origin, ts: m.ts } }
        m.pair = { id, idx: 0 } // in place: see above
        this.chains.set(id, chain)
      }
      const copy: CharMeta = { origin: stamp.origin, ts: stamp.ts, pair: { id, idx: chain.members.length } }
      chain.members.push(copy)
      chain.stamps.push(stamp)
      out[j] = copy
      paired++
    }
    return paired === 0 ? null : out
  }

  /**
   * A copy of the writer's own text (15+ characters, verbatim in the document)
   * pasted over a selection that overlaps the original. pairWithOriginal
   * needs the original wholly outside the replaced range, and survivor
   * alignment refuses an incoherent pair, so the original's characters inside
   * the selection used to leave the document while their copy went in as
   * paste: copy a sentence, select from the start of the text into it, paste,
   * and 30 of the writer's typed characters had no typed instance left. Here
   * each copied character whose original is destroyed by this very step
   * carries that original's metadata (copy, paste, delete the original is a
   * move, done in one step); the characters whose original stays in the
   * document are the copy's and stay paste. Positional and one-for-one, so
   * nothing typed is invented.
   */
  private ownCopyOverOriginal(
    insText: string,
    beforeDoc: PMNode,
    removed: { text: string; positions: number[] },
    removedMetas: CharMeta[],
  ): ReplaceAlignment | null {
    if (insText.trim().length < OWN_TEXT_MIN) return null
    const docText = collectText(beforeDoc, 0, beforeDoc.content.size)
    const index = new Map<number, number>()
    removed.positions.forEach((p, k) => index.set(p, k))
    for (let at = docText.text.indexOf(insText); at !== -1; at = docText.text.indexOf(insText, at + 1)) {
      const survivors = new Array<CharMeta | null>(insText.length).fill(null)
      const consumed = new Uint8Array(removed.text.length)
      let any = false
      for (let j = 0; j < insText.length; j++) {
        const k = index.get(docText.positions[at + j])
        if (k === undefined) continue
        survivors[j] = removedMetas[k]
        consumed[k] = 1
        any = true
      }
      if (!any) continue
      let netText = ''
      const netMetas: CharMeta[] = []
      for (let k = 0; k < removed.text.length; k++) {
        if (consumed[k]) continue
        netText += removed.text[k]
        netMetas.push(removedMetas[k])
      }
      return { netText, netMetas, survivors, anySurvivor: true }
    }
    return null
  }

  /**
   * For every chain this step touched: the clean values sit on the earliest
   * made member that is in the document (the original while it is there);
   * every other member carries its paste stamp. Deleting the original
   * therefore releases one copy, deleting that one releases the next, and
   * undoing a deletion takes the clean values back. When no member is in the
   * document nothing changes, until one comes back.
   */
  private settlePairs(touched: Set<number>): void {
    if (touched.size === 0) return
    const inDoc = new Set<CharMeta>()
    for (const m of this.live) if (m?.pair && touched.has(m.pair.id)) inDoc.add(m)
    const set = (m: CharMeta, v: { origin: OriginType; ts: number }) => {
      m.origin = v.origin
      m.ts = v.ts
    }
    for (const id of touched) {
      const chain = this.chains.get(id)
      if (!chain) continue
      const { members, stamps } = chain
      let holder = -1
      for (let i = 0; i < members.length; i++) {
        if (inDoc.has(members[i])) {
          holder = i
          break
        }
      }
      if (holder === -1) continue
      for (let i = 0; i < members.length; i++) {
        if (i === holder) set(members[i], chain.clean)
        else set(members[i], stamps[i === 0 ? holder : i])
      }
    }
  }
}

/** An event's steps, parsed; null where a step does not parse (counted as skipped). */
/**
 * The direction the recorder logged on a history event's steps (`historyDir`,
 * read from prosemirror-history's own transaction meta), or null for events
 * recorded before the field existed. Step.fromJSON ignores the extra key.
 */
function recordedDirection(steps: unknown[]): HistorySide | null {
  for (const st of steps) {
    const d = st && typeof st === 'object' ? (st as { historyDir?: unknown }).historyDir : undefined
    if (d === 'undo' || d === 'redo') return d
  }
  return null
}

function parseSteps(schema: Schema, steps: unknown[]): (Step | null)[] {
  return steps.map((json) => {
    try {
      return Step.fromJSON(schema, json as Record<string, unknown>)
    } catch {
      return null
    }
  })
}

/** The replay base shared with playback and paragraph metrics (replayBase.ts). */
function baseDoc(schema: Schema, snapshots: ReplaySnapshot[], events: ServerEvent[]): PMNode {
  return resolveReplayBase(schema, snapshots, events).doc
}

/** Split a document's text nodes into runs of constant origin. */
function spansOf(doc: PMNode, live: (CharMeta | null)[]): ProvenanceSpan[] {
  const spans: ProvenanceSpan[] = []
  doc.descendants((node, pos) => {
    if (!node.isText || !node.text) return
    const text = node.text
    let runStart = 0
    let runOrigin: OriginType = live[pos]?.origin ?? 'prior'
    for (let j = 1; j <= text.length; j++) {
      const hereOrigin: OriginType | null = j < text.length ? (live[pos + j]?.origin ?? 'prior') : null
      if (hereOrigin !== runOrigin) {
        const from = pos + runStart
        const to = pos + j
        let firstTs = Infinity
        let lastTs = 0
        for (let p = from; p < to; p++) {
          const t = live[p]?.ts ?? 0
          if (t > 0) {
            if (t < firstTs) firstTs = t
            if (t > lastTs) lastTs = t
          }
        }
        spans.push({
          from,
          to,
          origin: runOrigin,
          text: text.slice(runStart, j),
          firstTs: firstTs === Infinity ? 0 : firstTs,
          lastTs,
        })
        runStart = j
        if (hereOrigin !== null) runOrigin = hereOrigin
      }
    }
  })
  return spans
}

export function computeProvenance(
  schema: Schema,
  snapshots: ReplaySnapshot[],
  events: ServerEvent[],
  opts: { pasteStamps?: boolean } = {},
): ProvenanceResult {
  if (events.length === 0) {
    const doc = schema.nodeFromJSON(EMPTY_DOC)
    return { finalDoc: doc, spans: [], deletions: [], totals: emptyTotals(), liveMetas: [], stepsSkipped: 0, ...(opts.pasteStamps ? { pasteStamps: new Map() } : {}) }
  }
  // Steps the replay could not apply (malformed, or recorded against a
  // document state the log does not contain). Each one is skipped so the
  // replay never dies — but a skipped step shifts every later position, so
  // this count is THE integrity signal for the whole record: nonzero means
  // the replayed document is not the student's, whatever the flags say.
  let stepsSkipped = 0

  const engine = new OriginEngine(baseDoc(schema, snapshots, events))
  const allMaps: StepMap[] = []
  const rawDeletions: RawDeletion[] = []
  const pasteStamps = opts.pasteStamps ? new Map<number, Set<CharMeta>>() : null

  for (let ei = 0; ei < events.length; ei++) {
    const e = events[ei]
    if (!Array.isArray(e.steps)) continue
    const origin = originForSource(e.source)
    const steps = parseSteps(schema, e.steps)
    if (steps.length > 0) engine.beginEvent(steps.filter((st): st is Step => st !== null), origin, recordedDirection(e.steps))

    for (const step of steps) {
      if (!step) {
        stepsSkipped++
        continue
      }
      const applied = engine.applyStep(step, origin, e.ts)
      if (!applied) {
        stepsSkipped++ // bad/stale step — skip without recording
        continue
      }
      const mapIdx = allMaps.length
      for (const chunk of applied.removed) {
        rawDeletions.push({
          from: chunk.from,
          mapIdx,
          text: chunk.text,
          ts: e.ts,
          eventIdx: ei,
          by: origin,
          contentOrigin: chunk.contentOrigin,
          contentTs: chunk.contentTs,
        })
      }
      allMaps.push(applied.map)
    }
    if (pasteStamps && (e.source === 'paste' || e.source === 'drop') && steps.length > 0) {
      const chars = new Set<CharMeta>()
      for (const m of engine.live) if (m != null && m.ts === e.ts && (m.origin === 'paste' || m.origin === 'drop')) chars.add(m)
      pasteStamps.set(ei, chars)
    }
  }

  const doc = engine.doc
  const live = engine.live
  const finalSize = doc.content.size

  // Forward-map deletion scars to final-doc positions.
  const deletions: DeletionRecord[] = rawDeletions.map((d) => {
    let p = d.from
    for (let m = d.mapIdx + 1; m < allMaps.length; m++) p = allMaps[m].map(p, -1)
    return {
      ts: d.ts,
      eventIdx: d.eventIdx,
      text: d.text,
      from: d.from,
      finalPos: Math.max(0, Math.min(finalSize, p)),
      by: d.by,
      contentOrigin: d.contentOrigin,
      contentTs: d.contentTs,
    }
  })

  const spans = spansOf(doc, live)
  const totals = emptyTotals()
  for (const s of spans) totals[s.origin] += s.to - s.from

  return { finalDoc: doc, spans, deletions, totals, liveMetas: live, stepsSkipped, ...(pasteStamps ? { pasteStamps } : {}) }
}

/**
 * Incremental painter for Time Flow playback: the same running-origin engine,
 * advanced event by event so the replayed document can be colored live at any
 * playhead position. Forward advances are cheap (apply only the new events);
 * backward seeks reset to the base and re-run (still fast at essay scale).
 */
export class ProvenancePainter {
  private schema: Schema
  private snapshots: ReplaySnapshot[]
  private events: ServerEvent[]
  private engine: OriginEngine
  /** Index of the last applied event (-1 = before any). */
  idx = -1

  constructor(schema: Schema, snapshots: ReplaySnapshot[], events: ServerEvent[]) {
    this.schema = schema
    this.snapshots = snapshots
    this.events = events
    this.engine = new OriginEngine(baseDoc(schema, snapshots, events))
  }

  get doc(): PMNode {
    return this.engine.doc
  }
  get live(): (CharMeta | null)[] {
    return this.engine.live
  }

  reset(): void {
    this.engine = new OriginEngine(baseDoc(this.schema, this.snapshots, this.events))
    this.idx = -1
  }

  /** Advance (or rewind via reset+replay) to the given event index. */
  seek(target: number): void {
    const t = Math.max(-1, Math.min(target, this.events.length - 1))
    if (t < this.idx) this.reset()
    while (this.idx < t) {
      this.idx += 1
      this.applyEvent(this.events[this.idx])
    }
  }

  /** Spans over the CURRENT doc (same run-splitting as the final result). */
  spans(): ProvenanceSpan[] {
    return spansOf(this.engine.doc, this.engine.live)
  }

  private applyEvent(e: ServerEvent): void {
    if (!Array.isArray(e.steps)) return
    const origin = originForSource(e.source)
    const steps = parseSteps(this.schema, e.steps)
    if (steps.length > 0) this.engine.beginEvent(steps.filter((st): st is Step => st !== null), origin, recordedDirection(e.steps))
    for (const step of steps) if (step) this.engine.applyStep(step, origin, e.ts)
  }
}

const COALESCE_GAP_MS = 2500
const COALESCE_POS_SLOP = 2

/**
 * Merge fine-grained deletions into readable runs (a word backspaced
 * char-by-char becomes one "deleted word"). The run's contentOrigin is the
 * char-weighted dominant origin of what was removed — that's what colors the
 * ghost.
 */
export function coalesceDeletions(dels: DeletionRecord[]): DeletionRun[] {
  if (dels.length === 0) return []
  const sorted = [...dels].sort((a, b) => a.ts - b.ts)
  const runs: DeletionRun[] = []
  let group: DeletionRecord[] = [sorted[0]]

  const flush = () => {
    const ordered = [...group].sort((a, b) => a.finalPos - b.finalPos || a.from - b.from)
    const text = ordered.map((d) => d.text).join('')
    if (text.trim().length > 0) {
      const counts = new Map<OriginType, number>()
      let contentTs = 0
      for (const d of group) {
        counts.set(d.contentOrigin, (counts.get(d.contentOrigin) ?? 0) + d.text.length)
        if (d.contentTs > 0 && (contentTs === 0 || d.contentTs < contentTs)) contentTs = d.contentTs
      }
      let contentOrigin: OriginType = 'unknown'
      let bestN = -1
      for (const [o, n] of counts) {
        if (n > bestN) {
          contentOrigin = o
          bestN = n
        }
      }
      runs.push({
        finalPos: Math.min(...group.map((d) => d.finalPos)),
        ts: group[0].ts,
        text,
        chars: text.length,
        by: group[0].by,
        contentOrigin,
        contentTs,
      })
    }
    group = []
  }

  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1]
    const cur = sorted[i]
    const closeInTime = cur.ts - prev.ts <= COALESCE_GAP_MS
    const adjacent = Math.abs(cur.finalPos - prev.finalPos) <= COALESCE_POS_SLOP
    if (closeInTime && adjacent) {
      group.push(cur)
    } else {
      flush()
      group = [cur]
    }
  }
  flush()
  return runs
}
