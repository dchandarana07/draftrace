/**
 * Instructor data export.
 *
 * Two categories:
 *  - INSTRUCTOR package (.zip): summary.csv at the top ("I just open the
 *    summary and see the class"), then one folder per student with four
 *    CSVs mirroring the report tabs — typeflow.csv (broad stats, no text),
 *    timeflow.csv (the processed writing timeline), comparison.csv (student
 *    vs class), askai.csv (the full assistant transcript, with a used-in-
 *    submission marker). Everything here is data already visible in the UI.
 *  - RAW/analysis dump (.json): the complete reproducible record — events,
 *    snapshots, chat, sources, submission — "show me how it looks and I'll
 *    tell you which data matters" (the professor, 2026-08-31).
 */
import { asc, eq, sql } from 'drizzle-orm'
import { ExportLimitError, MAX_EXPORT_SESSIONS, MAX_SESSION_EXPORT_BYTES, SessionTooLargeError, checkExportBytes } from './exportLimits'
import { attentionChannel, attentionDefinitionFromCounts, computeSessionMetrics } from '../../src/lib/sessionMetrics'
import { sliceText } from '../../src/lib/sessionMetrics'
import { alignInteraction } from '../../src/lib/interactionAlign'
import type { ServerEvent } from '../../src/lib/api'
import { db, schema } from '../db/client'
import { buildZip, type ZipEntry } from './zip'
import { replayMismatchCell } from './replayFlags'
import { CATEGORY_METRICS_VERSION } from './categoryMetrics'
import { submitTrigger } from './submitTrigger'
import { CATEGORY_ORDER } from '../../src/lib/categories'
import { rowVerdict } from '../../src/lib/submissionsList'
import { DEFAULT_POLICY, type AssignmentPolicy } from '../../src/lib/verdict'

const BOM = '\ufeff'
const PLAIN_NUMBER = /^[-+]?\d+(\.\d+)?([eE][-+]?\d+)?$/
const esc = (v: unknown): string => {
  let s = v === null || v === undefined ? '' : String(v)
  // Formula injection: Excel runs a cell beginning = + - @. Student names and
  // Ask-AI message bodies both land in these files verbatim. A plain number
  // (-1, -40.0, 2e-3) cannot be a formula, so it stays a number: size_delta
  // and t_plus_s are negative on ordinary rows (see README).
  if (/^[=+\-@\t\r]/.test(s) && !PLAIN_NUMBER.test(s)) s = `'${s}`
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}
const csv = (rows: unknown[][]): string => rows.map((r) => r.map(esc).join(',')).join('\r\n') + '\r\n'
const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase()
const iso = (v: Date | string | number | null | undefined) => (v ? new Date(v).toISOString() : '')
const min1 = (ms: number | null | undefined) => (ms == null ? '' : (ms / 60_000).toFixed(1))

const CATEGORY_LABELS: Record<string, string> = {
  typed: 'typed',
  internal_ai: 'internal AI (Ask AI)',
  external_attributed: 'external paste (cited)',
  external_unattributed: 'external paste (uncited)',
  residual: 'residual',
}

type SessionBundle = {
  session: typeof schema.sessions.$inferSelect
  user: { name: string | null; handle: string }
  submission: typeof schema.submissions.$inferSelect | null
  events: Array<typeof schema.events.$inferSelect>
  cats: Array<typeof schema.sessionCategoryMetrics.$inferSelect>
  chat: Array<typeof schema.chatMessages.$inferSelect>
  snapshots: Array<typeof schema.snapshots.$inferSelect>
  sources: Array<typeof schema.sources.$inferSelect>
}

/** Let the event loop breathe. These exports run on the same 2-vCPU box that
 *  is ingesting a live class's keystrokes: a long synchronous stretch here
 *  stalls every student's event POST (the 2026-08-30 lesson, in JS form). */
const yieldToLoop = () => new Promise<void>((r) => setImmediate(r))

/** The session rows for an assignment, without their (large) event logs. */
async function loadSessionHeads(assignmentId: string) {
  return db.transaction(async tx => {
    await tx.execute(sql`set local statement_timeout = '10000'`)
  const heads = await tx
    .select({ session: schema.sessions, name: schema.users.name, handle: schema.users.handle })
    .from(schema.sessions)
    .innerJoin(schema.users, eq(schema.users.id, schema.sessions.userId))
    .where(eq(schema.sessions.assignmentId, assignmentId))
    .orderBy(asc(schema.sessions.startedAt))
    .limit(MAX_EXPORT_SESSIONS + 1)
  if (heads.length > MAX_EXPORT_SESSIONS) throw new ExportLimitError(`Export exceeds ${MAX_EXPORT_SESSIONS} attempts; no partial export was produced.`)
  return heads
  }, { accessMode: 'read only' })
}

/** Before loading a session, bound decoded data, including TOASTed
 * JSON, without transferring it to the API process. Every query is session-scoped. */
async function preflight(heads: Awaited<ReturnType<typeof loadSessionHeads>>, signal: AbortSignal | undefined, dbx: Pick<typeof db, 'select'>) {
  let total = 0
  for (const head of heads) {
    signal?.throwIfAborted()
    let sessionBytes = 0
    for (const table of [schema.events, schema.snapshots, schema.chatMessages, schema.sources, schema.submissions]) {
      const [size] = await dbx.select({ n: sql<number>`count(*)::int`, bytes: sql<number>`coalesce(sum(octet_length(row_to_json(${table})::text)), 0)::bigint` })
        .from(table).where(eq(table.sessionId, head.session.id))
      if (Number(size.n) > 100_000) throw new SessionTooLargeError('exceeds the per-attempt row limit')
      sessionBytes += Number(size.bytes)
    }
    if (sessionBytes > MAX_SESSION_EXPORT_BYTES) throw new SessionTooLargeError('exceeds the per-attempt size limit')
    total += sessionBytes
    checkExportBytes(total)
  }
}


/** One session's full bundle. Loaded, used, and released before the next —
 *  peak memory is one student's log, not the class's. */
async function loadBundle(row: Awaited<ReturnType<typeof loadSessionHeads>>[number], signal?: AbortSignal): Promise<SessionBundle> {
  return db.transaction(async tx => {
    await tx.execute(sql`set local statement_timeout = '10000'`)
    // Size checks and materialization share a snapshot: concurrent ingestion
    // cannot grow this bundle between preflight and loading.
    await preflight([row], signal, tx)
    const sid = row.session.id
    const [submission] = await tx.select().from(schema.submissions).where(eq(schema.submissions.sessionId, sid))
    const events = await tx
      .select()
      .from(schema.events)
      .where(eq(schema.events.sessionId, sid))
      .orderBy(asc(schema.events.ts), asc(schema.events.clientSeq), asc(schema.events.id))
    const cats = await tx
      .select()
      .from(schema.sessionCategoryMetrics)
      .where(eq(schema.sessionCategoryMetrics.sessionId, sid))
    const chat = await tx
      .select()
      .from(schema.chatMessages)
      .where(eq(schema.chatMessages.sessionId, sid))
      .orderBy(asc(schema.chatMessages.createdAt), asc(schema.chatMessages.id))
    const snapshots = await tx.select().from(schema.snapshots).where(eq(schema.snapshots.sessionId, sid)).orderBy(asc(schema.snapshots.ts))
    const sources = await tx.select().from(schema.sources).where(eq(schema.sources.sessionId, sid))
    signal?.throwIfAborted()
    return { session: row.session, user: { name: row.name, handle: row.handle }, submission: submission ?? null, events, cats, chat, snapshots, sources }
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' })
}

type Skipped = { sessionId: string; studentName: string | null; reason: string }

/** Load one attempt, or record it as skipped when it alone is over the bound. */
async function loadOrSkip(head: Awaited<ReturnType<typeof loadSessionHeads>>[number], skipped: Skipped[], signal?: AbortSignal) {
  try {
    return await loadBundle(head, signal)
  } catch (err) {
    if (!(err instanceof SessionTooLargeError)) throw err
    skipped.push({ sessionId: head.session.id, studentName: head.name, reason: err.message })
    return null
  }
}

const skippedNote = (skipped: Skipped[]) =>
  'These attempts were too large to include in a class export and were left out.\r\n' +
  'Everything else in this export is complete. Contact the operator for a single-attempt export.\r\n\r\n' +
  skipped.map((k) => `${k.studentName ?? 'student'} (attempt ${k.sessionId}): ${k.reason}`).join('\r\n') + '\r\n'

const asServerEvents = (events: SessionBundle['events']): ServerEvent[] =>
  events.map((e) => ({
    id: Number(e.id),
    ts: Number(e.ts),
    source: e.source,
    delta: e.delta,
    steps: e.steps as unknown[],
    pastedTextLen: e.pastedTextLen ?? undefined,
    // Carries the attention channel marker (detection_payload.attention):
    // without it a window-only event would read as an old-build "left the tab".
    detectionPayload: e.detectionPayload ?? undefined,
  })) as unknown as ServerEvent[]

/** summary.csv columns. The first 24 are the original layout; the condition
 *  columns, then the attention columns, then submit_trigger, then the review
 *  columns are appended so positional readers keep working (see README). */
export const SUMMARY_CSV_HEADER = [
  'student_name', 'attempt', 'started_at', 'submitted_at', 'auto_submitted',
  'words_typed', 'words_internal_ai', 'words_external_cited', 'words_external_uncited',
  'typed_chars', 'paste_chars', 'wpm', 'active_min', 'elapsed_min', 'revisions',
  'sittings', 'paste_events', 'ai_inserts', 'tab_switches', 'late_events',
  'late_arrivals', 'replay_mismatch', 'event_count', 'session_id',
  'ai_condition', 'notice_version', 'notice_mode', 'notice_variant', 'blind', 'category_engine_version',
  'window_focus_losses', 'attention_definition',
  // Appended 2026-11-20 (see README): how the attempt was handed in.
  'submit_trigger',
  // Appended 2026-11-22 (see README): the submissions list's uncited share
  // (by characters) and review priority.
  'pct_external_uncited', 'review_priority',
] as const

/** One attempt as summaryCsvFor (server/routes/instructor.ts) reads it. */
export type SummaryRow = {
  sessionId: string
  userId: string
  name: string | null
  startedAt: Date | string | null
  submittedAt: Date | string | null
  autoSubmitted: boolean | null
  replayMismatch: boolean | null
  /** sessions.deadline_at (timed attempts); gives submit_trigger. Undefined = not read. */
  deadlineAt?: Date | string | null
  /** Recorded events; set-aside markers (changes that could not be uploaded)
   *  are not counted (eventCountSql.ts recordedEventFilter). */
  eventCount: number
  pasteCount: number
  aiInserts: number
  /** 'blur' events on the tab-hidden channel, plus unmarked (pre-2026-11-18)
   *  ones; window-only blurs are not in it (eventCountSql.ts). */
  focusLosses: number
  /** Window-only 'blur' events (attention 'window'). Undefined = not read. */
  windowFocusLosses?: number
  /** Attention events, and those carrying a channel marker: together they
   *  give attention_definition. Undefined = not read (blank cell). */
  attentionEvents?: number
  attentionMarked?: number
  lateEvents: number
  lateArrivals: number
  typedChars: number | null
  pasteChars: number | null
  wpm: number | null
  activeMs: number | null
  elapsedMs: number | string | null
  revisions: number | null
  sittings: number | null
  catWords: Record<string, number> | null
  /** Characters per category (the basis of every share and of the review
   *  band). Null = no category rows; undefined = not read (blank cells). */
  catChars?: Record<string, number> | null
  /** Oldest engine_version among the attempt's category rows; null = none. */
  catEngineVersion: number | null
  /** sessions.ai_condition, raw ('off' | 'clarify' | 'coach'); never a level. */
  aiCondition: string | null
  noticeVersion: number | null
  noticeMode: string | null
  noticeVariant: string | null
}

/** The uncited share and review priority of one attempt, exactly as the
 *  submissions list gives them (rowVerdict: by characters, against the
 *  assignment's policy). Blank when the category rows were not read or do not
 *  exist yet: a missing composition must not read as a low priority. */
function reviewCells(r: SummaryRow, policy: AssignmentPolicy): [string, string] {
  if (!r.catWords || !r.catChars) return ['', '']
  const total = CATEGORY_ORDER.reduce((n, c) => n + (r.catChars?.[c] ?? 0), 0)
  const pct = total > 0 ? (((r.catChars.external_unattributed ?? 0) / total) * 100).toFixed(1) : ''
  const v = rowVerdict(r.catWords, r.catChars, policy)
  return [pct, v.rank < 0 ? '' : v.label]
}

/** summary.csv text: one row per attempt, rows in the order given (student
 *  name, then start time), attempts numbered per student in that order.
 *  `blind` and `policy` are the assignment's current settings (one value for
 *  every row); `policy` is the stored overrides, merged onto the defaults as
 *  the submissions list merges them. */
export function summaryCsv(
  rows: SummaryRow[],
  assignment: { blind: boolean; policy?: Partial<AssignmentPolicy> | null },
): string {
  const policy: AssignmentPolicy = { ...DEFAULT_POLICY, ...(assignment.policy ?? {}) }
  const attemptNo = new Map<string, number>()
  const out: unknown[][] = [[...SUMMARY_CSV_HEADER]]
  for (const r of rows) {
    const n = (attemptNo.get(r.userId) ?? 0) + 1
    attemptNo.set(r.userId, n)
    const cw = r.catWords ?? {}
    out.push([
      r.name, n,
      iso(r.startedAt),
      iso(r.submittedAt),
      r.autoSubmitted === null ? '' : r.autoSubmitted ? 'yes' : 'no',
      cw.typed ?? '', cw.internal_ai ?? '', cw.external_attributed ?? '', cw.external_unattributed ?? '',
      r.typedChars ?? '', r.pasteChars ?? '', r.wpm ?? '',
      r.activeMs != null ? (r.activeMs / 60_000).toFixed(1) : '',
      r.elapsedMs != null ? (Number(r.elapsedMs) / 60_000).toFixed(1) : '',
      r.revisions ?? '', r.sittings ?? '', r.pasteCount, r.aiInserts, r.focusLosses,
      r.lateEvents, r.lateArrivals,
      // auto-sealed rows are never compared (the replay IS the submission):
      // say so, rather than an empty cell that reads as "not computed yet",
      // and say when the seal came from a replay that skipped steps. Same
      // wording as typeflow.csv (replayFlags.ts).
      replayMismatchCell(r),
      r.eventCount, r.sessionId,
      // Appended (see SUMMARY_CSV_HEADER). Same values as typeflow.csv.
      r.aiCondition ?? '',
      r.noticeVersion ?? '',
      r.noticeMode ?? '',
      r.noticeVariant ?? '',
      assignment.blind ? 'yes' : 'no',
      r.catEngineVersion ?? '',
      // Appended after the conditions (see SUMMARY_CSV_HEADER and README).
      r.windowFocusLosses ?? '',
      r.attentionEvents === undefined || r.attentionMarked === undefined
        ? '' : attentionDefinitionFromCounts(r.attentionMarked, r.attentionEvents) ?? '',
      submitTrigger({ deadlineAt: r.deadlineAt, submittedAt: r.submittedAt, autoSubmitted: r.autoSubmitted }),
      // Appended after submit_trigger (see SUMMARY_CSV_HEADER and README).
      ...reviewCells(r, policy),
    ])
  }
  return csv(out)
}

export function typeflowCsv(b: SessionBundle): string {
  const m = computeSessionMetrics(asServerEvents(b.events))
  const totalWords = b.cats.reduce((n, c) => n + c.words, 0)
  const rows: unknown[][] = [
    ['metric', 'value'],
    ['student_name', b.user.name ?? ''],
    ['session_id', b.session.id],
    ['started_at', iso(b.session.startedAt)],
    ['submitted_at', iso(b.session.submittedAt)],
    ['auto_submitted', b.submission ? (b.submission.autoSubmitted ? 'yes' : 'no') : ''],
    // Keyed by name, next to auto_submitted (see README).
    ['submit_trigger', b.submission
      ? submitTrigger({ deadlineAt: b.session.deadlineAt, submittedAt: b.session.submittedAt, autoSubmitted: b.submission.autoSubmitted })
      : ''],
    ['total_words', totalWords],
  ]
  for (const c of [...b.cats].sort((a, z) => a.category.localeCompare(z.category))) {
    const label = CATEGORY_LABELS[c.category] ?? c.category
    rows.push([`words_${c.category} (${label})`, c.words])
    rows.push([`chars_${c.category}`, c.chars])
    rows.push([`pct_${c.category}`, (c.pct * 100).toFixed(1)])
  }
  rows.push(
    ['typed_chars', m.typedChars],
    ['paste_chars', m.pasteChars],
    ['wpm_typed', m.wpm],
    ['active_min', min1(m.activeMs)],
    ['elapsed_min', min1(m.elapsedMs)],
    ['revisions', m.revisions],
    ['production_bursts', m.pBurstCount],
    ['burst_mean_chars', m.pBurstMeanChars],
    ['planning_pauses', m.planningPauses],
    ['pauses_within_word', m.pauses.withinWord],
    ['pauses_before_word', m.pauses.beforeWord],
    ['pauses_before_sentence', m.pauses.beforeSentence],
    ['pauses_before_paragraph', m.pauses.beforeParagraph],
    ['non_linear_edits', m.nonLinearEdits],
    ['sittings', m.sittings],
    ['tab_or_focus_losses', m.focusLosses],
    ['time_away_min', min1(m.awayMs)],
    // Which definition the two rows above use, and the weaker window-only
    // channel next to them (see README). The rows before these already vary
    // in number with the categories, so readers key on the metric name.
    ['attention_definition', m.attentionDefinition ?? ''],
    ['window_focus_losses', m.windowFocusLosses],
    ['window_away_min', min1(m.windowAwayMs)],
    // Same wording as the class export.csv (replayFlags.ts).
    ['replay_mismatch', replayMismatchCell(b.submission)],
    // Appended at the end, so readers of the earlier rows are unaffected (see README).
    ['ai_condition', b.session.aiCondition ?? ''],
    ['notice_version', b.session.noticeVersion ?? ''],
    ['notice_mode', b.session.noticeMode ?? ''],
    ['notice_variant', b.session.noticeVariant ?? ''],
    ['category_engine_version', categoryEngineVersion(b.cats) ?? ''],
    // Appended 2026-11-19 (see README): where pauses fell, read with pastes,
    // Ask AI inserts and undo/redo moving the cursor, and pauses right after
    // a deletion apart. The pauses_* rows above keep their original rule.
    ['pause_loc_within_word', m.pauseLocations.withinWord],
    ['pause_loc_before_word', m.pauseLocations.beforeWord],
    ['pause_loc_before_sentence', m.pauseLocations.beforeSentence],
    ['pause_loc_before_paragraph', m.pauseLocations.beforeParagraph],
    ['pause_loc_after_deletion', m.pauseLocations.afterDeletion],
    // Appended 2026-11-20 (see README): of tab_or_focus_losses, the page
    // being reloaded or closed with no recorded return. Their time away is
    // unknown and is not in time_away_min.
    ['page_reloads', m.reloads],
  )
  return csv(rows)
}

/** The oldest engine version among an attempt's stored category rows (null
 *  when it has none). Below CATEGORY_METRICS_VERSION means the words_* /
 *  chars_* / pct_* numbers were computed by an older engine and have not been
 *  recomputed yet, so they can differ from the live report. */
function categoryEngineVersion(cats: SessionBundle['cats']): number | null {
  return cats.length ? Math.min(...cats.map((c) => c.engineVersion ?? 1)) : null
}
/** Whether the attempt's stored category rows come from an older engine;
 *  null when it has none (unknown, not current). */
const olderEngine = (cats: SessionBundle['cats']): boolean | null => {
  const v = categoryEngineVersion(cats)
  return v === null ? null : v < CATEGORY_METRICS_VERSION
}

export function timeflowCsv(b: Pick<SessionBundle, 'events'>): string {
  const rows: unknown[][] = [
    // attention (appended): on blur/focus rows, visibility / window / blank
    // (blank = a build before 2026-11-18, tab or window as one stream).
    ['time_iso', 't_plus_s', 'action', 'chars_added', 'size_delta', 'pasted_len', 'gap_ms', 'attention'],
  ]
  const t0 = b.events.length ? Number(b.events[0].ts) : 0
  let prev: number | null = null
  for (const e of b.events) {
    const ts = Number(e.ts)
    // Every step's text, including text inside the paragraphs of a
    // multi-paragraph paste (see README). Blank when the edit added no text.
    const added = e.source === 'blur' || e.source === 'focus' || !Array.isArray(e.steps)
      ? '' : (e.steps as unknown[]).map(sliceText).join('').length || ''
    rows.push([
      new Date(ts).toISOString(),
      ((ts - t0) / 1000).toFixed(1),
      e.source,
      added,
      e.delta,
      e.pastedTextLen ?? '',
      prev == null ? '' : ts - prev,
      ((c) => (c === 'visibility' || c === 'window' ? c : ''))(attentionChannel(e)),
    ])
    prev = ts
  }
  return csv(rows)
}

/** The nine comparison metrics, reduced to plain numbers, for ONE student.
 *  Computed once per session in the first pass — never recomputed per peer
 *  (that made the whole class's metrics run N× per student: ~1.7 s at 80
 *  students on a dev Mac, seconds of blocked event loop on the pilot box). */
const COMPARISON_METRICS = [
  'typed_words_per_active_min',
  'active_min',
  'typed_chars',
  'paste_chars',
  'words_typed',
  'words_internal_ai',
  'words_external_cited',
  'words_external_uncited',
  'tab_or_focus_losses',
] as const
/** The words_* metrics are null when the attempt has no stored row for that
 *  category (not computed yet, or never computable): unknown, not zero. */
type ComparisonRow = Record<(typeof COMPARISON_METRICS)[number], number | null>

function comparisonRow(b: SessionBundle): ComparisonRow {
  const m = computeSessionMetrics(asServerEvents(b.events))
  const cat = (name: string) => b.cats.find((c) => c.category === name)?.words ?? null
  return {
    typed_words_per_active_min: m.wpm,
    active_min: m.activeMs / 60_000,
    typed_chars: m.typedChars,
    paste_chars: m.pasteChars,
    words_typed: cat('typed'),
    words_internal_ai: cat('internal_ai'),
    words_external_cited: cat('external_attributed'),
    words_external_uncited: cat('external_unattributed'),
    tab_or_focus_losses: m.focusLosses,
  }
}

/** One student's comparison numbers, and whether the words_* among them come
 *  from category rows computed by an older engine (see categoryEngineVersion). */
type ComparisonEntry = { row: ComparisonRow; olderEngine: boolean | null }

/** One attempt's comparison numbers and engine marker, from its bundle. */
export function comparisonEntryFor(b: SessionBundle): ComparisonEntry {
  return { row: comparisonRow(b), olderEngine: olderEngine(b.cats) }
}

/** The two trailing columns are appended so positional readers keep working.
 *  They apply only to the words_* rows, which come from stored category rows;
 *  the other metrics are recomputed from the events at export time. An
 *  attempt with no stored row for a category is left out of that row's class
 *  numbers (class_n counts only attempts that have one) and its own cells are
 *  blank, so a missing row never reads as a current zero. */
export function comparisonCsv(mine: ComparisonEntry, cohort: ComparisonEntry[]): string {
  const rows: unknown[][] = [['metric', 'this_student', 'class_mean', 'class_min', 'class_max', 'class_n', 'this_student_older_engine', 'class_n_older_engine']]
  for (const name of COMPARISON_METRICS) {
    const known = cohort.filter((c) => c.row[name] !== null)
    const vals = known.map((c) => c.row[name] as number)
    const mean = vals.length ? vals.reduce((s, v) => s + v, 0) / vals.length : 0
    const stored = name.startsWith('words_')
    const own = mine.row[name]
    rows.push([
      name,
      own === null ? '' : Number(own.toFixed(1)),
      vals.length ? Number(mean.toFixed(1)) : '',
      vals.length ? Number(Math.min(...vals).toFixed(1)) : '',
      vals.length ? Number(Math.max(...vals).toFixed(1)) : '',
      vals.length,
      stored ? (own === null || mine.olderEngine === null ? '' : mine.olderEngine ? 'yes' : 'no') : '',
      stored ? known.filter((c) => c.olderEngine === true).length : '',
    ])
  }
  return csv(rows)
}

/** The Ask-AI transcript. The first four columns are unchanged; the rest
 *  (appended, so existing readers keep working) place each message on the
 *  writing timeline the same way the report does — see interactionAlign.ts —
 *  and record the Ask AI level the message ran under and, last, the model
 *  that served an answer. */
export function askaiCsv(b: Pick<SessionBundle, 'submission' | 'events' | 'chat'>): string {
  const subText = norm(b.submission?.plainText ?? '')
  const rows: unknown[][] = [[
    'time_iso', 'role', 'used_in_submission', 'message',
    'question_no', 'aligned_time_iso', 't_plus_s', 'clock_basis', 'inserted_count',
    'ai_level', 'ai_model', 'clock_uncertain_s', 'inserts_repeating_question',
  ]]
  const alignment = alignInteraction(
    b.events.map((e) => ({ id: Number(e.id), ts: Number(e.ts), source: e.source, steps: e.steps, receivedAt: e.receivedAt })),
    b.chat.map((m) => ({ id: m.id, role: m.role, content: m.content, createdAt: m.createdAt })),
  )
  // Same t0 as timeflow.csv, so the two files join on t_plus_s.
  const t0 = b.events.length ? Number(b.events[0].ts) : null
  // Per answer: its inserts whose text also appears in the student's own
  // earlier question (counted once, not once per message).
  const repeating = new Map<string, number>()
  for (const l of alignment.links.values()) {
    if (l.messageId != null && l.echoesQuestion != null) repeating.set(l.messageId, (repeating.get(l.messageId) ?? 0) + 1)
  }
  for (const m of b.chat) {
    // "Used": a leading chunk of the assistant's reply appears verbatim in the
    // submitted text (whitespace-insensitive). A heuristic, flagged as such in
    // the README — paraphrased use will not match.
    let used = ''
    if (m.role === 'assistant' && subText) {
      const probe = norm(m.content).slice(0, 80)
      used = probe.length >= 40 && subText.includes(probe) ? 'yes' : 'no'
    }
    const t = alignment.turnById.get(m.id)
    rows.push([
      iso(m.createdAt), m.role, used, m.content,
      t?.promptNo ?? '',
      t ? iso(t.alignedMs) : '',
      t && t0 != null ? ((t.alignedMs - t0) / 1000).toFixed(1) : '',
      t?.basis ?? '',
      m.role === 'assistant' ? (t?.insertEventIds.length ?? 0) : '',
      m.aiLevel ?? '',
      m.role === 'assistant' ? m.aiModel ?? '' : '',
      // Placement may be off by up to this much: the receive times near the
      // message disagree (interactionAlign ClockEstimate.uncertainMs).
      t?.clockUncertainMs != null ? Math.round(t.clockUncertainMs / 1000) : '',
      // Inserts linked to this answer whose text also appears in the
      // student's own earlier question (AiInsertLink.echoesQuestion). Context
      // only: they are still Ask AI.
      m.role === 'assistant' ? repeating.get(m.id) ?? 0 : '',
    ])
  }
  return csv(rows)
}

export const PACKAGE_README = `DraftTrace assignment export
============================

summary.csv                     one row per attempt: composition, process
                                metrics, integrity flags. Start here.
                                After the original 24 columns, six describe the
                                attempt's conditions: ai_condition,
                                notice_version, notice_mode, notice_variant
                                and category_engine_version mean the same as
                                in typeflow.csv (below). blind (yes/no) is the
                                assignment's current setting, not recorded per
                                attempt; notice_mode blind_protocol is the
                                per-attempt record of a blind start.
                                Then window_focus_losses and
                                attention_definition, as in typeflow.csv.
                                Then submit_trigger: how the attempt was
                                handed in. manual = the student pressed
                                Submit; time = a timed attempt handed in by
                                the student's page as the countdown reached
                                zero (read from the timing: submitted no
                                earlier than 5 s before the deadline, so a
                                Submit pressed in the last 5 s reads as time
                                too); sweeper = sealed by the server after
                                the deadline (auto_submitted yes). Blank = not
                                submitted. auto_submitted keeps its meaning
                                (sweeper only).
                                Last, the review columns, from the same rule
                                as the submissions list. pct_external_uncited:
                                the share of the final text that is uncited
                                paste, by characters (the words_* columns count
                                words, so their ratios differ); the same as
                                typeflow.csv pct_external_unattributed. It is
                                rounded to one decimal, so a share just under
                                a band's threshold can read as the threshold
                                (19.96 as 20.0) while review_priority, which
                                compares the unrounded share, stays below it.
                                It is given even when review_priority is Too
                                short to assess (the list shows no share then).
                                review_priority: the advisory review band
                                (Low, Some, Elevated or High uncited paste, or
                                Too short to assess), from that share and the
                                assignment's current review policy, not the
                                policy when the attempt was made. It says
                                where to look first, not what happened. Both
                                blank = not analysed yet.
                                tab_switches counts the tab being hidden (and,
                                for attention_definition window_or_visibility
                                or mixed, the window losing focus too). It is a
                                raw count of tab-hidden events; typeflow.csv
                                tab_or_focus_losses is the paired count the
                                report shows (a hide followed by a return is one
                                departure), so a tab closed or reloaded while
                                hidden can make tab_switches the larger.
                                wpm: typed words (typed characters / 5) per
                                minute of TYPING, i.e. the gaps under 30 s that
                                end on a typed edit. It is not divided by
                                active_min, which also counts gaps ending on a
                                paste, an Ask AI insert or an undo, so
                                typed_chars / 5 / active_min is lower whenever
                                the student did anything but type. Same as
                                typeflow.csv wpm_typed and comparison.csv
                                typed_words_per_active_min.
                                active_min: the summed gaps under 30 s between
                                any two edits; elapsed_min: first to last edit.
                                revisions: edits that shortened the text
                                (Backspace, Delete, cutting a selection), plus
                                every undo and redo. A count of edits, not of
                                characters; typing over a selection without
                                shortening the text is not counted. The report
                                shows it per 100 typed characters, the student
                                history per 100 typed words.
students/<name>_<id>/
  typeflow.csv                  broad per-student stats (everything the report
                                shows, minus the text itself). Rows are keyed
                                by the metric name. Near the end, rows
                                describe the attempt's conditions:
                                submit_trigger (after auto_submitted): as in
                                summary.csv.
                                ai_condition is the Ask AI setting when the
                                attempt started: off, clarify or coach. The
                                instructor can switch Ask AI on or off later,
                                so it records how the attempt began; askai.csv
                                shows any use. Blank = started before this was
                                recorded.
                                notice_version and notice_mode: the data notice
                                in force at the start (acknowledged = the
                                student confirmed it; blind_protocol = a blind
                                quiz, no notice shown in the app by design;
                                not_recorded = no acknowledgement on record).
                                notice_variant: which Ask AI wording that
                                notice showed (off, clarify, coach). Blank =
                                not known.
                                category_engine_version: the engine version
                                that computed the words_/chars_/pct_ rows.
                                Below ${CATEGORY_METRICS_VERSION} means an older engine computed
                                them; they are recomputed in the background
                                and may differ from the report until then.
                                Blank = no category rows yet.
                                tab_or_focus_losses / time_away_min: times the
                                writing tab was hidden (switched tab,
                                minimized, screen locked) and the time away.
                                attention_definition says which recording
                                they come from: visibility = the tab being
                                hidden only (builds from 2026-11-18);
                                window_or_visibility = an older build, which
                                also counted the window losing focus; mixed =
                                both (a tab opened before an update); blank =
                                no such events.
                                page_reloads: of tab_or_focus_losses, the
                                times the page itself was reloaded or closed
                                and no return was recorded (builds from
                                2026-11-20; 0 before). Their time away is
                                unknown and is not in time_away_min.
                                window_focus_losses / window_away_min: times
                                the browser window lost focus while the tab
                                stayed visible (builds from 2026-11-18), time
                                the tab was also hidden excluded. Weaker:
                                dictation, input tools, screen readers, a
                                click on the LMS page around the editor and a
                                window beside the browser all cause it.
                                Context only, never evidence.
                                wpm_typed, active_min, revisions: as in
                                summary.csv.
                                pauses_within_word / _before_word /
                                _before_sentence / _before_paragraph: planning
                                pauses (2 s or more before typing on) by the
                                character typed last, the original rule: a
                                pause right after a deletion counts as within a
                                word, and one right after a paste or Ask AI
                                insert by the character typed before it.
                                Unchanged so earlier exports compare.
                                pause_loc_* (appended last, from 2026-11-19):
                                the same pauses as the report places them.
                                Pastes, drops, Ask AI inserts and undo/redo
                                move the character before the cursor too, and
                                pause_loc_after_deletion counts pauses right
                                after a deletion or undo, where that character
                                is not known. They sum to planning_pauses.
                                non_linear_edits: typed edits that start more
                                than 12 characters from where the previous edit
                                left the cursor (jumps to edit elsewhere).
                                Exports from 2026-11-19 measure from the cursor
                                rather than from where the previous edit began:
                                typing on at the end of a paste, an Ask AI
                                insert or a dictated chunk, and deleting a
                                selection that ends at the cursor, no longer
                                count; going back to edit the start of text
                                just pasted now does. The number usually reads
                                lower than in an earlier export of the same
                                attempt, and occasionally higher.
  timeflow.csv                  the processed writing timeline: one row per
                                recorded edit (time, kind, size, gap) — typed /
                                paste / ai / history(undo-redo) / blur-focus
                                (left or returned). attention (last column)
                                says which: visibility = the tab hidden or
                                shown; window = the window lost or regained
                                focus while the tab stayed visible; blank =
                                an older build (either). chars_added is the
                                text the edit inserted, over all its steps and
                                including text inside the paragraphs of a
                                multi-paragraph paste (exports before
                                2026-11-19 read the first step's top-level
                                text only, and left such pastes blank); blank =
                                no text added. size_delta is the editor's
                                document-size change, which also counts
                                paragraph and list boundaries.
  comparison.csv                this student vs the class (submitted attempts).
                                On the words_* rows, this_student_older_engine
                                (yes/no) and class_n_older_engine (how many of
                                class_n) say whose numbers were computed by an
                                older engine (see category_engine_version).
                                An attempt with no category rows yet has blank
                                words_* cells and is left out of those rows'
                                class numbers (class_n counts the rest).
                                typed_words_per_active_min is the summary.csv
                                wpm (per minute of typing, not per active_min).
  askai.csv                     the full Ask-AI transcript; used_in_submission
                                is a verbatim-match heuristic ("yes" = a chunk
                                of the reply appears in the submitted text —
                                paraphrased use will NOT match).
                                time_iso is the server time. question_no pairs
                                each answer with its question. aligned_time_iso
                                and t_plus_s place the message on the writing
                                timeline (t_plus_s joins timeflow.csv). They are
                                estimated: clock_basis "device_corrected" means
                                the student's device clock was corrected using
                                the server's receive times (usually to within a
                                few seconds; clock_uncertain_s, when set, is
                                how far off a message near a device clock
                                change or delayed uploads can be); "server"
                                means no correction was possible, so placement
                                is approximate.
                                inserted_count = Ask AI inserts whose text is
                                found in this answer (matched by text, not a
                                recorded id). ai_level is the Ask AI
                                level the message ran under (clarify = explain
                                the question only, the draft was not sent to
                                the model; coach = feedback on the draft).
                                Blank = saved before levels were recorded
                                (those ran as coach). ai_model is the
                                model that served an answer, as the provider
                                named it (the free service routes requests to
                                different models). Blank on questions, on
                                answers saved before this was recorded, and
                                when the provider did not name one.
                                inserts_repeating_question (last) counts this
                                answer's Ask AI inserts whose text appears, in
                                whole or in part (at least half of it, or one
                                run of more than 20 words), in the student's
                                own earlier question, and that the earlier
                                answers did not hold first. It says only where
                                else the text appears, not where it came from.
                                Context only: the inserts are still Ask AI and
                                the categories are unchanged.

Numbers in every file are plain numbers, negative ones included
(size_delta on a deletion, t_plus_s for a question asked before the first
edit). Exports before 2026-11-20 wrote negative numbers with a leading
apostrophe ('-1); strip it when reading those. Text cells that begin with
= + - or @ still get the apostrophe, so a spreadsheet does not run them.

All numbers are context for an instructor's judgment, not verdicts.
The complete raw record (keystroke events, snapshots) is a separate
"analysis" download in the same menu. It carries the assignment's settings
but not the quiz's student link (entry token), so passing the file on does
not let anyone open the quiz. Each attempt in it also has submitTrigger,
the summary.csv submit_trigger.
`

/**
 * The instructor ZIP for one assignment.
 *
 * Two passes, one session's event log resident at a time:
 *   pass 1 — per session: load, render the three text-independent CSVs, keep
 *            the nine comparison numbers, RELEASE the events;
 *   pass 2 — with the cohort numbers known, render each comparison.csv.
 * Both yield to the event loop between students so a class that is typing
 * keeps being ingested while the professor downloads.
 */
export async function buildAssignmentZip(assignmentId: string, summaryCsv: string, signal?: AbortSignal): Promise<Buffer> {
  const heads = await loadSessionHeads(assignmentId)
  let outputBytes = Buffer.byteLength(summaryCsv)
  let inputBytes = 0
  const entries: ZipEntry[] = [
    { path: 'README.txt', data: PACKAGE_README },
    { path: 'summary.csv', data: BOM + summaryCsv },
  ]
  const perStudent: Array<{ dir: string; entry: ComparisonEntry; submitted: boolean }> = []
  const seen = new Map<string, number>()
  const skipped: Skipped[] = []
  for (const head of heads) {
    signal?.throwIfAborted()
    const b = await loadOrSkip(head, skipped, signal)
    if (!b) continue
    inputBytes += Buffer.byteLength(JSON.stringify(b))
    checkExportBytes(inputBytes)
    const base = (b.user.name ?? 'student').replace(/[^\w.-]+/g, '_').slice(0, 40) || 'student'
    const n = (seen.get(base) ?? 0) + 1
    seen.set(base, n)
    const dir = `students/${base}${n > 1 ? `_${n}` : ''}_${b.session.id.slice(0, 8)}`
    entries.push(
      { path: `${dir}/typeflow.csv`, data: BOM + typeflowCsv(b) },
      { path: `${dir}/timeflow.csv`, data: BOM + timeflowCsv(b) },
      { path: `${dir}/askai.csv`, data: BOM + askaiCsv(b) },
    )
    for (const e of entries.slice(-3)) outputBytes += Buffer.byteLength(e.data)
    checkExportBytes(outputBytes)
    perStudent.push({ dir, entry: comparisonEntryFor(b), submitted: !!b.submission })
    await yieldToLoop() // b (and its events) is unreachable from here
  }
  const cohort = perStudent.filter((p) => p.submitted).map((p) => p.entry)
  for (const p of perStudent) {
    const data = BOM + comparisonCsv(p.entry, cohort)
    outputBytes += Buffer.byteLength(data)
    checkExportBytes(outputBytes)
    entries.push({ path: `${p.dir}/comparison.csv`, data })
  }
  if (skipped.length) entries.splice(2, 0, { path: 'SKIPPED_ATTEMPTS.txt', data: skippedNote(skipped) })
  await yieldToLoop()
  signal?.throwIfAborted()
  return buildZip(entries)
}

/** The assignment as the raw dump carries it: every column except the quiz's
 *  entry token, which is the student link itself (possession of it opens
 *  the quiz; see schema.assignments.entryToken). A dump handed to a
 *  collaborator must not let them start the quiz. */
export function rawAssignment(a: typeof schema.assignments.$inferSelect): Omit<typeof schema.assignments.$inferSelect, 'entryToken'> {
  const { entryToken: _link, ...rest } = a
  return rest
}

/** The raw/analysis dump: everything, reproducible. Genuinely streamed — one
 *  session is loaded, serialized, and released per iteration. */
export async function* rawExport(assignmentId: string, signal?: AbortSignal): AsyncGenerator<string> {
  const [row] = await db.transaction(async tx => {
    await tx.execute(sql`set local statement_timeout = '10000'`)
    return tx.select().from(schema.assignments).where(eq(schema.assignments.id, assignmentId)).limit(1)
  }, { accessMode: 'read only' })
  const assignment = row ? rawAssignment(row) : null
  const heads = await loadSessionHeads(assignmentId)
  let outputBytes = 0
  yield `{"format":"drafttrace-raw-v1","exportedAt":${JSON.stringify(new Date().toISOString())},` +
    `"assignment":${JSON.stringify(assignment ?? null)},"sessions":[`
  const skipped: Skipped[] = []
  let written = 0
  for (let i = 0; i < heads.length; i++) {
    signal?.throwIfAborted()
    const b = await loadOrSkip(heads[i], skipped, signal)
    if (!b) continue
    const { snapshots, sources } = b
    const chunk = (written++ > 0 ? ',' : '') +
      JSON.stringify({
        session: b.session,
        studentName: b.user.name,
        submission: b.submission,
        // manual | time | sweeper ('' = not submitted), as in summary.csv.
        submitTrigger: submitTrigger({ deadlineAt: b.session.deadlineAt, submittedAt: b.session.submittedAt, autoSubmitted: b.submission?.autoSubmitted ?? null }),
        events: b.events,
        snapshots,
        chat: b.chat,
        sources,
      })
    outputBytes += Buffer.byteLength(chunk)
    checkExportBytes(outputBytes)
    yield chunk
    await yieldToLoop()
  }
  yield `],"skipped":${JSON.stringify(skipped)}}`
}
