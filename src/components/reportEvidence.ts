/**
 * Pure helpers behind the instructor report's wording (no React, no DOM), so
 * the rules that decide what the page says can be tested without rendering
 * the page:
 *
 *  - pasteOutcomes      what became of each paste / drop event, so a student
 *                       moving their own text is not shown as uncited paste
 *  - locateInsert       where an insert's text sits in the final document
 *  - studentParagraphs  the paragraph rows without the quiz's own questions
 *  - replayNotice       the "this record is incomplete" notice
 *  - aiInsertMatches    Ask AI inserts that match no saved answer, or whose
 *                       text also appears in the student's own question
 *  - versusConcern      when the Comparisons tab colours a row amber
 *  - paragraphSummary   the Type Flow hover card's one-line summary
 *  - PROCESS_HELP       the side panel's metric explanations
 */
import type { Schema } from '@tiptap/pm/model'
import type { ServerEvent } from '../lib/api'
import { ProvenancePainter, type CharMeta, type DeletionRecord } from '../lib/provenance'
import type { ReplaySnapshot } from '../lib/replayBase'
import { CATEGORY_ORDER, SOURCE_JOIN_MS, type Category } from '../lib/categories'
import { templatePromptTexts, type TemplateQuestion } from '../lib/quizTemplate'
import type { AssignmentPolicy } from '../lib/verdict'
import { fmtDuration } from '../lib/aggregate'
import { attemptStatus } from '../lib/instructorUi'

// ── Paste outcomes ──────────────────────────────────────────────────────────

/**
 * What became of one paste or drop event, read from the provenance replay.
 *  - kept     some of its text is in the final document as pasted text
 *  - own      it inserted text, and the moment it was applied none of that
 *             text carried this paste's stamp: the engine matched it to text
 *             already in the document (a cut and paste move, or a copy), so
 *             the text kept the origin it already had. That origin can be
 *             typed, or pasted / Ask AI from an earlier insert, which is then
 *             still counted under that earlier insert. This one adds nothing.
 *             Also: it went in as a copy of text already in the document and
 *             some of those very characters are in the final document under
 *             the origin the engine handed them (copy, paste, delete the
 *             original: a move, with or without trimming the copy first).
 *  - deleted  it went in as pasted text, none of its characters is in the
 *             final document under any origin, and a deletion of pasted text
 *             from this very paste is on the record
 *  - gone     it went in as pasted text, none of its characters is in the
 *             final document, without a clean deletion record (for example
 *             deleted together with a longer typed passage)
 * Nothing is claimed when the replay skipped steps: positions after a
 * skipped step are not the student's, so every outcome would be a guess.
 * A paste event with no steps or no inserted text is left unclassified
 * rather than read as "own" from the absence of pasted text.
 */
export type PasteOutcome = 'kept' | 'own' | 'deleted' | 'gone'

const PASTE_ORIGINS = new Set(['paste', 'drop'])

export function pasteOutcomes(
  schema: Schema,
  snapshots: ReplaySnapshot[],
  events: ServerEvent[],
  provenance: {
    liveMetas: (CharMeta | null)[]
    deletions: DeletionRecord[]
    stepsSkipped: number
    /** computeProvenance(..., { pasteStamps: true }): skips the second replay. */
    pasteStamps?: Map<number, Set<CharMeta>>
  } | null,
): Map<number, PasteOutcome> {
  const out = new Map<number, PasteOutcome>()
  if (!provenance || provenance.stepsSkipped > 0) return out
  const pastes = events
    .map((e, i) => ({ e, i }))
    .filter(({ e }) => e.source === 'paste' || e.source === 'drop')
  if (pastes.length === 0) return out

  const keptTs = new Set<number>()
  for (const m of provenance.liveMetas) if (m && PASTE_ORIGINS.has(m.origin)) keptTs.add(m.ts)
  const deletedTs = new Set<number>()
  for (const d of provenance.deletions) if (PASTE_ORIGINS.has(d.contentOrigin)) deletedTs.add(d.contentTs)

  const notKept = pastes.filter(({ e }) => !keptTs.has(e.ts))
  for (const { e } of pastes) if (keptTs.has(e.ts)) out.set(e.id, 'kept')
  if (notKept.length === 0) return out

  // How each remaining paste looked the moment it was applied: recorded by
  // the provenance pass itself when it was asked to (pasteStamps), or else
  // one forward pass of the same engine Time Flow paints with.
  // The paste-stamped characters of each paste, as the engine's own objects.
  // The engine keeps a character's metadata object for as long as the
  // character exists and re-stamps it in place (a copy handed its original's
  // origin when the original is deleted), so one of these objects still in
  // the final document is this paste's text, under whatever origin it has
  // now.
  const recorded = provenance.pasteStamps
  const needs = notKept.filter(({ e }) => Array.isArray(e.steps) && e.steps.length > 0 && (e.pastedTextLen ?? e.delta) > 0)
  // A paste the pass did not record is read from a replay, never taken as
  // "own" by default; one engine's objects are never compared with
  // another's, so then every paste is read from the replay.
  if (recorded && needs.some(({ i }) => !recorded.has(i))) {
    return pasteOutcomes(schema, snapshots, events, { ...provenance, pasteStamps: undefined })
  }
  const painter = recorded ? null : new ProvenancePainter(schema, snapshots, events)
  const stamped: Array<{ id: number; ts: number; chars: Set<CharMeta> }> = []
  for (const { e, i } of needs) {
    let chars: Set<CharMeta>
    if (recorded) {
      chars = recorded.get(i)!
    } else {
      painter!.seek(i)
      chars = new Set<CharMeta>()
      for (const m of painter!.live) if (m != null && m.ts === e.ts && PASTE_ORIGINS.has(m.origin)) chars.add(m)
    }
    if (chars.size === 0) out.set(e.id, 'own')
    else stamped.push({ id: e.id, ts: e.ts, chars })
  }
  if (stamped.length === 0) return out
  // The same engine's final document: the provenance result's own, or the
  // painter's at the last event.
  let finalLive: (CharMeta | null)[] = provenance.liveMetas
  if (painter) {
    painter.seek(events.length - 1)
    finalLive = painter.live
  }
  const inFinal = new Set<CharMeta>()
  for (const m of finalLive) if (m) inFinal.add(m)
  for (const { id, ts, chars } of stamped) {
    let survives = false
    for (const m of chars) if (inFinal.has(m)) { survives = true; break }
    out.set(id, survives ? 'own' : deletedTs.has(ts) ? 'deleted' : 'gone')
  }
  return out
}

/** The Attribution panel's line for a paste that is not kept as pasted text. */
export const PASTE_OUTCOME_NOTE: Record<Exclude<PasteOutcome, 'kept'>, string> = {
  own: 'Text that was already in this document, moved or pasted again. It keeps the origin it already had (typed stays typed, pasted stays pasted), so this paste adds no new pasted text.',
  deleted: 'Pasted, then deleted. None of it is in the final text.',
  gone: 'None of this paste is counted as pasted text in the final document.',
}

/** Scrubber / chapter wording for a paste event, by outcome. */
export function pasteMarkerLabel(outcome: PasteOutcome | undefined, cited: boolean, chars: number): string {
  if (outcome === 'own') return `Paste of text already in the document · +${chars} chars (keeps its earlier origin)`
  const base = `${cited ? 'Cited' : 'Uncited'} paste · +${chars} chars`
  if (outcome === 'deleted') return `${base} (later deleted)`
  if (outcome === 'gone') return `${base} (none of it counted as pasted in the final text)`
  return base
}

/**
 * The final-document range of the insert made at `ts` (paste, drop or Ask AI),
 * found by its characters' own timestamps rather than by span starts: two
 * adjacent uncited pastes share one span, so the second has no span of its
 * own to find. A source's recorded paste time can differ from the event's by
 * a few milliseconds, so the nearest insert time within the join window wins.
 */
export function locateInsert(
  liveMetas: (CharMeta | null)[],
  ts: number,
  origins: ReadonlySet<string> = new Set(['paste', 'drop', 'ai']),
): { from: number; to: number } | null {
  if (!Number.isFinite(ts)) return null
  let bestTs: number | null = null
  let bestDelta = Infinity
  for (const m of liveMetas) {
    if (!m || !origins.has(m.origin)) continue
    const delta = Math.abs(m.ts - ts)
    if (delta < SOURCE_JOIN_MS + 50 && delta < bestDelta) {
      bestDelta = delta
      bestTs = m.ts
    }
  }
  if (bestTs == null) return null
  let from = -1
  let to = -1
  for (let p = 0; p < liveMetas.length; p++) {
    const m = liveMetas[p]
    if (m && m.ts === bestTs && origins.has(m.origin)) {
      if (from < 0) from = p
      to = p + 1
    } else if (from >= 0 && m) {
      // Stop at the first other character after the run (block boundaries
      // carry null metadata and do not end it).
      break
    }
  }
  return from < 0 ? null : { from, to }
}

// ── Quiz prompts in the paragraph rows ──────────────────────────────────────

const collapse = (t: string) => t.replace(/\s+/g, ' ').trim()

/** Indexes (into the paragraph metrics) of blocks that are the quiz's own
 *  question text, which the instructor wrote, not the student. */
export function promptParagraphIdx(
  paragraphs: ReadonlyArray<{ idx: number; text: string }>,
  quizQuestions: TemplateQuestion[] | null | undefined,
): Set<number> {
  const prompts = new Set(templatePromptTexts(quizQuestions).map(collapse))
  const out = new Set<number>()
  if (prompts.size === 0) return out
  for (const p of paragraphs) if (prompts.has(collapse(p.text))) out.add(p.idx)
  return out
}

/** Paragraph rows for the side panel: the student's own text only. */
export function studentParagraphs<T extends { idx: number; text: string; charCount: number }>(
  paragraphs: T[],
  quizQuestions: TemplateQuestion[] | null | undefined,
): T[] {
  const prompts = promptParagraphIdx(paragraphs, quizQuestions)
  return paragraphs.filter((m) => m.charCount >= 3 && !prompts.has(m.idx))
}

// ── Replay integrity ────────────────────────────────────────────────────────

/**
 * The notice shown above the report when the document it is built from may
 * not be the student's: the replay skipped recorded steps, or (for a
 * submission the student pressed Submit on) the replayed text differs from
 * the text they submitted. Auto-sealed attempts already say this in the
 * attempt status, so they are left out here.
 */
export function replayNotice(
  stepsSkipped: number,
  submission: { autoSubmitted?: boolean | null; replayMismatch?: boolean | null } | null | undefined,
  /** Changes the student's device set aside instead of uploading (see setAsideCount). */
  setAside = 0,
): { skipped: string | null; mismatch: string | null; setAside: string | null } | null {
  const skipped = stepsSkipped > 0
    ? `${stepsSkipped.toLocaleString()} recorded edit step${stepsSkipped === 1 ? '' : 's'} could not be replayed, so the document below and its percentages may be incomplete. This is a recording problem, not evidence about the student.`
    : null
  const mismatch = submission?.replayMismatch === true && !submission.autoSubmitted
    ? 'The text rebuilt from the recording differs from the text the student submitted. The colours and percentages describe the rebuilt text. This is a recording problem, not evidence about the student.'
    : null
  const missing = setAside > 0
    ? `${setAside.toLocaleString()} change${setAside === 1 ? '' : 's'} could not be uploaded from the student's device and ${setAside === 1 ? 'is' : 'are'} missing from this history. This is a recording problem, not evidence about the student.`
    : null
  return skipped || mismatch || missing ? { skipped, mismatch, setAside: missing } : null
}

/** Markers the recorder uploads in place of a change it had to set aside
 *  (too large, or not valid): source 'set_aside:too_large' / 'set_aside:invalid'. */
export function setAsideCount(events: ReadonlyArray<{ source?: unknown }>): number {
  let n = 0
  for (const e of events) if (typeof e.source === 'string' && e.source.startsWith('set_aside')) n++
  return n
}

/**
 * The side panel's "Left the tab" value: how many times, how many of those
 * were the page being reloaded or closed, and the time away only when some
 * was measured. A departure with no recorded return (a reload, a closed tab)
 * has no known time away, so a total of 0 is not printed as "0ms away".
 * `reloads` and a null awayMs come from newer metrics; both are optional.
 */
export function leftTabValue(s: { focusLosses: number; awayMs?: number | null; reloads?: number | null }): string {
  if (!(s.focusLosses > 0)) return 'never'
  const reloads = typeof s.reloads === 'number' && s.reloads > 0 ? s.reloads : 0
  const parts = [`${s.focusLosses}×`]
  if (reloads > 0) parts[0] += ` (${reloads} page reload${reloads === 1 ? '' : 's'})`
  const away = typeof s.awayMs === 'number' && Number.isFinite(s.awayMs) ? s.awayMs : 0
  if (away >= 1000) parts.push(`${fmtDuration(away)} away`)
  else if (away > 0) parts.push('under 1s away')
  return parts.join(' · ')
}

// ── A report of an attempt that is not final ───────────────────────────────

/** The parts of a report's detail response the live-refresh rules read. */
export type LiveDetail = {
  session: { submittedAt: string | null; deadlineAt?: string | null; assignmentLockAt?: string | null; timeUp?: boolean | null }
  submission: { autoSubmitted?: boolean | null; replayMismatch?: boolean | null } | null
  events: ReadonlyArray<{ id: number; ts: number }>
  snapshots: ReadonlyArray<unknown>
  sources: ReadonlyArray<unknown>
  chatMessages: ReadonlyArray<unknown>
  /** The assignment's close time and the quiz time-up flag sit beside the
   *  session in the response (older servers omit them). */
  assignmentLockAt?: string | null
  timeUp?: boolean | null
}

/** What attemptStatus reads, from a detail response. */
export function statusInput(d: LiveDetail): Parameters<typeof attemptStatus>[0] {
  return {
    ...d.session,
    assignmentLockAt: d.assignmentLockAt ?? d.session.assignmentLockAt ?? null,
    timeUp: d.timeUp ?? d.session.timeUp ?? null,
  }
}

/** Changes to a detail response that the report shows. */
export function detailFingerprint(d: LiveDetail): string {
  const last = d.events[d.events.length - 1]
  return JSON.stringify([
    d.events.length, last?.id ?? null, last?.ts ?? null, d.snapshots.length,
    d.sources.length, d.chatMessages.length, d.session.submittedAt,
    d.submission ? [d.submission.autoSubmitted ?? null, d.submission.replayMismatch ?? null] : null,
    d.assignmentLockAt ?? d.session.assignmentLockAt ?? null, d.timeUp ?? d.session.timeUp ?? null,
  ])
}

/**
 * The record counts in the report's "this record" note. The report loads
 * only the snapshots that differ (identical idle copies are left out; the
 * raw export keeps every row), so it says how many are stored and how many
 * are loaded when the two differ. `stored` is absent from older servers.
 */
export function snapshotCountText(events: number, loaded: number, stored?: number | null): string {
  const n = (x: number) => x.toLocaleString()
  const head = `Recorded: ${n(events)} edit events and `
  if (typeof stored !== 'number' || !Number.isFinite(stored) || stored <= loaded) {
    return typeof stored === 'number' && Number.isFinite(stored) && stored === loaded
      ? `${head}${n(loaded)} document snapshots.`
      : `${head}${n(loaded)} document snapshots loaded.`
  }
  const left = stored - loaded
  return `${head}${n(stored)} document snapshots stored; ${n(loaded)} loaded here (${n(left)} identical ${left === 1 ? 'copy' : 'copies'} left out).`
}

/** How often a report of an attempt that is not final first checks for new
 *  writing, and the longest it waits between checks. */
export const LIVE_REFRESH_MS = 60_000
export const LIVE_REFRESH_MAX_MS = 15 * 60_000
/** Checks that may find nothing new before the report starts waiting longer. */
const QUIET_TICKS_BEFORE_BACKOFF = 3

/**
 * The wait before the next check, after `quiet` checks in a row found
 * nothing new. Each check downloads the whole report, and an attempt that is
 * never submitted (a draft left on an assignment with no close) stays "not
 * final" for good: a report left open on a second screen would otherwise
 * pull it every minute indefinitely. A check that finds new writing, or the
 * tab becoming visible again, starts over at once a minute.
 */
export function liveRefreshDelay(quiet: number, timed?: { now: number; deadlineAt: number | null | undefined }): number {
  const over = Math.max(0, Math.floor(quiet) - QUIET_TICKS_BEFORE_BACKOFF + 1)
  const wait = Math.min(LIVE_REFRESH_MAX_MS, LIVE_REFRESH_MS * 2 ** Math.min(over, 10))
  // A timed attempt is handed in at its deadline (by the page or the
  // server's sweeper): the check after the deadline is never put off.
  const deadline = timed?.deadlineAt
  if (timed && typeof deadline === 'number' && Number.isFinite(deadline)) {
    if (timed.now >= deadline - LIVE_REFRESH_MS) return LIVE_REFRESH_MS
    return Math.min(wait, deadline - timed.now)
  }
  return wait
}

/** Wait before retrying the report's last fetch (the attempt became final by
 *  the clock and the newest draft is fetched once): 5 s, 15 s, then the live
 *  poll's backoff from a minute up to its cap. */
export function finalFetchRetryDelay(failures: number): number {
  if (failures <= 0) return 5_000
  if (failures === 1) return 15_000
  return Math.min(LIVE_REFRESH_MAX_MS, LIVE_REFRESH_MS * 2 ** Math.min(failures - 2, 10))
}

/** Runs `attempt` until it gets an answer: a result of null is a failed
 *  fetch, retried after finalFetchRetryDelay; anything else ends it.
 *  Returns a cancel function (the page unmounted, or a newer copy arrived). */
export function retryFailedFetch(
  attempt: () => Promise<unknown>,
  wait: (failures: number) => number = finalFetchRetryDelay,
): () => void {
  let stopped = false
  let failures = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  const run = () => {
    if (stopped) return
    void attempt().then((r) => {
      if (stopped || r !== null) return
      timer = setTimeout(run, wait(failures++))
    })
  }
  run()
  return () => { stopped = true; clearTimeout(timer) }
}

/**
 * What the report does with a newer copy of its detail, fetched while the
 * attempt was not final: nothing when nothing it shows changed; replace the
 * report when the attempt is now final (submitted, sealed, or closed); else
 * hold it behind a Refresh button, so the page does not re-render under the
 * instructor's eyes. `closing`: the loaded report just became final by the
 * clock alone (the assignment closed), so this copy is the last draft and
 * replaces the report.
 */
export function liveRefreshAction(
  current: LiveDetail,
  fetched: LiveDetail,
  now: number = Date.now(),
  closing = false,
): 'ignore' | 'hold' | 'apply' {
  if (detailFingerprint(fetched) === detailFingerprint(current)) return 'ignore'
  if (closing || attemptStatus(statusInput(fetched), fetched.submission, now).final) return 'apply'
  return 'hold'
}

// ── Ask AI inserts without a saved answer ───────────────────────────────────

/** Ask AI ('ai') inserts; those whose text no saved answer contains; and
 *  those whose text also appears, in whole or in part, in the student's own
 *  earlier question (interactionAlign's echoesQuestion). Neither changes a
 *  category. `echoChars` is the inserts' whole length, not the part the
 *  questions hold, so no note prints it as that.
 *
 *  `keptAiTs`: the timestamps of Ask AI inserts that the final text's Ask AI
 *  characters still come from (provenance liveMetas with origin 'ai'). With
 *  it, `insertsKept` / `unmatchedKept` / `echoesKept` count only those
 *  inserts, so an insert the student later deleted does not cast doubt on the
 *  Ask AI share. An insert over identical text the student typed keeps the
 *  typed stamps, so it is not "kept" either: it adds nothing to the share.
 *  Without it (no usable replay) every insert counts as kept. */
export function aiInsertMatches(
  events: ReadonlyArray<Pick<ServerEvent, 'id' | 'ts' | 'source' | 'delta' | 'pastedTextLen'>>,
  links: ReadonlyMap<number, { messageId: string | null; echoesQuestion?: number }>,
  keptAiTs?: ReadonlySet<number> | null,
): AiInsertMatchCounts {
  const out: AiInsertMatchCounts = { inserts: 0, insertsKept: 0, unmatched: 0, unmatchedChars: 0, unmatchedKept: 0, echoes: 0, echoChars: 0, echoesKept: 0 }
  for (const e of events) {
    if (e.source !== 'ai') continue
    out.inserts += 1
    const link = links.get(e.id)
    const chars = e.pastedTextLen ?? Math.max(0, e.delta)
    const kept = !keptAiTs || keptAiTs.has(e.ts)
    if (kept) out.insertsKept += 1
    if (!link?.messageId) {
      out.unmatched += 1
      out.unmatchedChars += chars
      if (kept) out.unmatchedKept += 1
    } else if (link.echoesQuestion != null) {
      out.echoes += 1
      out.echoChars += chars
      if (kept) out.echoesKept += 1
    }
  }
  return out
}

export type AiInsertMatchCounts = {
  inserts: number
  /** Of `inserts`: those the final document's Ask AI text comes from. */
  insertsKept: number
  unmatched: number
  unmatchedChars: number
  /** Of `unmatched`: those the final document's Ask AI text comes from. */
  unmatchedKept: number
  echoes: number
  echoChars: number
  /** Of `echoes`: those the final document's Ask AI text comes from. */
  echoesKept: number
}

/** Timestamps of Ask AI inserts that characters of the final text are still
 *  stamped with (origin 'ai'), or null when the replay is not usable (then
 *  nothing is claimed about survival). */
export function keptAiInsertTs(
  provenance: { liveMetas: ReadonlyArray<CharMeta | null>; stepsSkipped: number } | null | undefined,
): Set<number> | null {
  if (!provenance || provenance.stepsSkipped > 0) return null
  const out = new Set<number>()
  for (const m of provenance.liveMetas) if (m && m.origin === 'ai') out.add(m.ts)
  return out
}

// ── Comparisons tab ─────────────────────────────────────────────────────────

/**
 * Whether a Comparisons-tab row is coloured amber. Only uncited paste can be:
 * above the class's middle half AND at or above the assignment's first review
 * band, so this tab never marks a share the header calls low. Typed share is
 * never amber: a shortfall is either sanctioned (Ask AI, cited paste), already
 * its own uncited-paste row, or earlier-session text.
 */
export function versusConcern(
  category: Category,
  rule: 'deleted' | undefined,
  v: { you: number; p75: number },
  policy: Pick<AssignmentPolicy, 'borderlineAt'>,
): boolean {
  if (category !== 'external_unattributed') return false
  if (rule === 'deleted') return v.you > v.p75
  return v.you > v.p75 && v.you >= policy.borderlineAt
}

// ── Type Flow hover card ────────────────────────────────────────────────────

/** One plain sentence for the paragraph hover card, from the paragraph's
 *  category composition (the same characters the donut and the per-paragraph
 *  table count), never from raw paste events. */
export function paragraphSummary(comp: Record<Category, number> | undefined): string {
  const total = comp ? CATEGORY_ORDER.reduce((n, c) => n + comp[c], 0) : 0
  if (!comp || total === 0) return 'No recorded text in this paragraph.'
  const share = (c: Category) => comp[c] / total
  const uncited = share('external_unattributed')
  if (uncited >= 0.6) return 'Most of this paragraph is pasted text with no source given. Worth asking the student about it.'
  if (uncited >= 0.1) return 'Part of this paragraph is pasted text with no source given. Consider it in context.'
  if (uncited > 0) return 'A small amount of pasted text with no source given.'
  if (share('residual') === 1) return 'This text is from an earlier session or could not be attributed, so there is no edit record for it here.'
  const parts: string[] = []
  if (comp.internal_ai > 0) parts.push('Ask AI text')
  if (comp.external_attributed > 0) parts.push('pasted text with a source given')
  if (comp.residual > 0) parts.push('text from an earlier session or of unknown origin')
  if (parts.length > 0) return `No uncited paste. Includes ${parts.join(', ')}.`
  return 'Typed in this recording. No pasted text.'
}

// ── Side panel help ─────────────────────────────────────────────────────────

/**
 * The side panel's metric explanations. Each says what is counted and what
 * else moves the number; none reads a number as a sign of copying or
 * transcription, which the record cannot establish (Writing process panel,
 * Flag A chip). Pinned by test/reportEvidence.test.ts.
 */
export const PROCESS_HELP = {
  typingSpeed:
    'Typed characters ÷ 5, per minute of typing time (gaps under 30 seconds that end in a typed edit). Includes text later deleted; pastes and Ask AI inserts are not counted. The Typed row under Process details divides only the typed words left in the final text, so it reads lower when text was deleted.',
  activeTime: 'Sum of gaps between edits under 30 seconds: time actually spent writing, not elapsed time.',
  sittings: 'A gap over 3 minutes starts a new sitting. Several sittings means the work was spread over time.',
  bursts:
    'Stretches of typing between pauses of 2 seconds or more, and their average length in characters (research term: P-bursts, Chenoweth & Hayes 2001). Burst length varies a lot between writers; fluent typing, dictation and word prediction all lengthen bursts. Context only.',
  pauses:
    'Gaps of 2 seconds to 3 minutes before the next typed edit (Wengelin 2006). Writers often pause like this to plan, but the same gap can be reading, looking something up or a short break. Context only.',
  nonLinear:
    'Typed edits that started more than 12 characters away from where the previous edit left the cursor (Leijten & Van Waes 2013). Writers who draft in order, and short answers, have few. Going back to fix an earlier sentence adds one; typing on after a paste or Ask AI insert does not. Context only.',
  deletingEdits:
    'Each typed edit that left the text shorter (most Backspace and Delete presses) counts once, and so does each undo or redo; the rate is per 100 typed characters. Typing over a selection with text at least as long is not counted. Revision detail groups nearby deletions into revisions, so its count is smaller. Context only.',
  activeElapsed: "Share of the attempt's elapsed time spent actively writing (gaps under 30 seconds).",
  pauseLocations:
    'Where pauses of 2 seconds or more fell, by the character just before the cursor (Wengelin 2006). Pauses before sentences and paragraphs often go with planning; stopping to spell a word adds a pause within a word. Pauses right after deleting or undoing text are counted apart, because where the cursor sat in a word is not known then. Context only.',
} as const
