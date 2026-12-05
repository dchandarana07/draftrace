/**
 * One student's submissions across assignments, in date order (the
 * longitudinal view). Shared by the server, which assembles it
 * (server/lib/studentHistory.ts), and the instructor report, which draws it
 * (src/components/StudentHistory.tsx). Pure: no DB, no DOM.
 *
 * Who gets a history. Only an identity that is the same person every time can
 * be followed across assignments: an LMS launch (users.ltiUserId) or a signed-in
 * account. A quiz-link or demo identity is a name typed into a browser and a
 * cookie that lasts a day; two of them with the same name may be two students,
 * and one student gets a new one on every visit. Linking those by name would
 * attribute one student's work to another, so they get no history and the
 * instructor is told why.
 *
 * What a history entry holds. Only measures the server already stores per
 * submission (session_metrics, session_category_metrics, chat_messages), so a
 * GET never replays prior sessions. A submission whose measures have not been
 * computed yet is still listed, with nulls ("not analysed"), never dropped.
 * Pauses, bursts and readability are computed in the browser per report and
 * are not stored, so they are not part of the history.
 */
import { CATEGORY_ORDER, type Category } from './categories'
import { ASK_AI_SETTING_LABEL, ASK_AI_SETTINGS, type AiLevel, type AskAiSetting } from './aiLevel'
import { CATEGORY_METRICS_VERSION } from './categoryEngine'
import { day } from './dateFormat'

export type HistoryIdentity = 'persistent' | 'anonymous' | 'demo'

export type HistoryEntry = {
  sessionId: string
  assignmentId: string | null
  /** The assignment's title (never sessions.title, which for a quiz is the student's typed name). */
  assignmentTitle: string
  startedAt: string
  /** Null only for the viewed submission while it is still in progress. */
  submittedAt: string | null
  /** Where this entry sits relative to the submission being viewed. */
  relation: 'earlier' | 'this' | 'later'
  /** Submitted attempts at this assignment; the entry shows the latest one. */
  attempts: number
  /** The assignment's setup, so a different task is not misread as a change in the student.
   *  aiCondition is the Ask AI condition this attempt STARTED under
   *  (sessions.ai_condition): 'off', 'clarify' or 'coach'. Null/absent = not
   *  recorded (an attempt from before it was), and then aiEnabled (the
   *  assignment's CURRENT switch) and aiLevel (fixed once any attempt exists;
   *  absent = Coach) are the best available. Read it through askAiCondition. */
  context: {
    mode: string | null; timeLimitMin: number | null; wordTarget: number | null
    aiEnabled: boolean; aiLevel?: AiLevel; aiCondition?: AskAiSetting | null
  }
  /** The final text. Null = not analysed (yet, or ever: a replay that could not complete). */
  product: { words: number; shares: Record<Category, number> } | null
  /** How it was written (server session_metrics). Null = not analysed (yet, or ever: a replay that could not complete). */
  process: { activeMs: number; typedWords: number; wpm: number; revisionsPer100Words: number | null } | null
  /** Use of the built-in assistant: questions the student asked Ask AI. */
  interaction: { askAiQuestions: number }
  /** The oldest CATEGORY_METRICS_VERSION among the stored category rows behind
   *  `product`. Below the current version = computed by an older engine (may
   *  differ from the report until recomputed). Null = no rows (not analysed). */
  engineVersion?: number | null
}

export type StudentHistory = {
  identity: HistoryIdentity
  /** Oldest first. For a persistent identity it always contains the viewed
   *  submission (relation 'this'); for the other identities it is empty. */
  entries: HistoryEntry[]
  /** Other assignments that exist but fall outside the shown window. */
  omittedEarlier: number
  omittedLater: number
}

/** The closest submissions on either side of the viewed one. */
export const HISTORY_EARLIER = 6
export const HISTORY_LATER = 3

/** Handles minted for identities that carry no persistent person: the quiz
 *  link (server/routes/quiz.ts) and the public demo (server/routes/demo.ts). */
const ANONYMOUS_HANDLE = /^(quiz|guest)-/

export function identityKind(user: { handle: string; ltiUserId: string | null }): 'persistent' | 'anonymous' {
  if (user.ltiUserId) return 'persistent'
  return ANONYMOUS_HANDLE.test(user.handle) ? 'anonymous' : 'persistent'
}

export type HistoryCandidate = {
  id: string
  assignmentId: string
  submittedAt: Date
}

/** One entry per other assignment: its latest submitted attempt, plus how
 *  many attempts were submitted. Input in any order. */
export function latestPerAssignment<T extends HistoryCandidate>(rows: T[]): Array<T & { attempts: number }> {
  const by = new Map<string, T & { attempts: number }>()
  for (const r of rows) {
    const cur = by.get(r.assignmentId)
    if (!cur) by.set(r.assignmentId, { ...r, attempts: 1 })
    else {
      const attempts = cur.attempts + 1
      by.set(r.assignmentId, r.submittedAt.getTime() > cur.submittedAt.getTime() ? { ...r, attempts } : { ...cur, attempts })
    }
  }
  return [...by.values()]
}

/** Split around the viewed submission's time and keep the closest ones on
 *  each side. Both halves come back oldest first. */
export function pickWindow<T extends HistoryCandidate>(
  rows: T[],
  cutoffMs: number,
  earlierMax = HISTORY_EARLIER,
  laterMax = HISTORY_LATER,
): { earlier: T[]; later: T[]; omittedEarlier: number; omittedLater: number } {
  const t = (r: T) => r.submittedAt.getTime()
  const earlier = rows.filter((r) => t(r) < cutoffMs).sort((a, b) => t(b) - t(a))
  const later = rows.filter((r) => t(r) >= cutoffMs).sort((a, b) => t(a) - t(b))
  const keptEarlier = earlier.slice(0, earlierMax).reverse()
  const keptLater = later.slice(0, laterMax)
  return {
    earlier: keptEarlier,
    later: keptLater,
    omittedEarlier: earlier.length - keptEarlier.length,
    omittedLater: later.length - keptLater.length,
  }
}

/** sessions.ai_condition as stored, or null when it is not a known setting. */
export function parseAiCondition(x: unknown): AskAiSetting | null {
  return (ASK_AI_SETTINGS as readonly unknown[]).includes(x) ? (x as AskAiSetting) : null
}

/** The oldest engine version among an attempt's category rows; null = none. */
export function engineVersionOf(rows: ReadonlyArray<{ engineVersion?: number | null }> | undefined): number | null {
  if (!rows?.length) return null
  return Math.min(...rows.map((r) => r.engineVersion ?? 1))
}

/** Category rows -> the product measures, or null unless every category was computed. */
export function productFromCategories(
  rows: Array<{ category: string; words: number; pct: number }> | undefined,
): HistoryEntry['product'] {
  if (!rows || !CATEGORY_ORDER.every((c) => rows.some((r) => r.category === c))) return null
  const shares = {} as Record<Category, number>
  let words = 0
  for (const c of CATEGORY_ORDER) {
    const row = rows.find((r) => r.category === c)!
    shares[c] = row.pct
    words += row.words
  }
  return { words, shares }
}

/** Revision events per 100 words typed; null when nothing was typed (a rate of nothing). */
export function revisionsPer100Words(revisions: number, typedWords: number): number | null {
  if (!(typedWords > 0)) return null
  return Math.round((revisions / typedWords) * 1000) / 10
}

export function processFromMetrics(
  m: { activeMs: number; typedWords: number; wpm: number; revisions: number } | undefined,
): HistoryEntry['process'] {
  if (!m) return null
  return {
    activeMs: m.activeMs,
    typedWords: m.typedWords,
    wpm: m.wpm,
    revisionsPer100Words: revisionsPer100Words(m.revisions, m.typedWords),
  }
}

// ── Display helpers (pure, for the report and its tests) ────────────────────

/** What to say when there is nothing to chart. Null = there is a history to show. */
export function historyMessage(history: Pick<StudentHistory, 'identity' | 'entries'>): string | null {
  if (history.identity === 'demo') return 'Student history is not shown in the public demo.'
  if (history.identity === 'anonymous') {
    return (
      'Not linked across assignments. This student entered through an anonymous link (a quiz link), ' +
      'which keeps only the name they typed and does not carry over between visits, so their other ' +
      'work cannot be matched to them safely. A history builds up for students who open assignments ' +
      'from Canvas.'
    )
  }
  if (!history.entries.some((e) => e.relation !== 'this')) {
    return 'No other submitted assignments from this student that you can view yet. Each new one adds a column here.'
  }
  return null
}

/** The Ask AI condition an entry ran under: the attempt's own recorded
 *  condition, or, for an attempt from before that was recorded, the
 *  assignment's switch and level. */
export function askAiCondition(ctx: HistoryEntry['context']): AskAiSetting {
  if (ctx.aiCondition) return ctx.aiCondition
  if (!ctx.aiEnabled) return 'off'
  return ctx.aiLevel === 'clarify' ? 'clarify' : 'coach'
}

/** The Ask AI cell: an attempt that ran with the assistant switched off reads
 *  "off", never "0", so it is not mistaken for a choice the student made. */
export function askAiCell(entry: Pick<HistoryEntry, 'context' | 'interaction'>): string {
  const n = entry.interaction.askAiQuestions
  if (askAiCondition(entry.context) === 'off' && n === 0) return 'off'
  return String(n)
}

/** Whether this entry's product numbers come from an older engine. Unknown
 *  (no rows) is not older. */
export function olderEngineEntry(entry: Pick<HistoryEntry, 'engineVersion'>): boolean {
  return entry.engineVersion != null && entry.engineVersion < CATEGORY_METRICS_VERSION
}

/** A note under the history when any column's words and shares were computed
 *  by an older engine, naming those assignments. Null = nothing to say. */
export function historyOlderEngineNote(entries: ReadonlyArray<Pick<HistoryEntry, 'engineVersion' | 'assignmentTitle'>>): string | null {
  const older = entries.filter(olderEngineEntry)
  if (!older.length) return null
  const names = older.map((e) => e.assignmentTitle).join(', ')
  return (
    `The words and shares for ${names} were measured by an older version of the analysis, ` +
    'so they may differ from that report. Submitted attempts are recomputed in the background.'
  )
}

/** One short line describing the assignment's setup. */
export function contextLine(ctx: HistoryEntry['context']): string {
  const parts: string[] = []
  if (ctx.mode === 'quiz') parts.push('Quiz')
  if (ctx.timeLimitMin) parts.push(`${ctx.timeLimitMin} min`)
  if (ctx.wordTarget) parts.push(`~${ctx.wordTarget} words`)
  const ai = askAiCondition(ctx)
  // A recorded condition is how the attempt began (the switch can change
  // during it, and the questions cell then shows a count); the legacy
  // fallback is the assignment's switch.
  if (ai === 'off') parts.push(ctx.aiCondition ? 'Ask AI off at start' : 'Ask AI off')
  // Coach is the default and stays unmarked; a stricter level is named so a
  // column with fewer Ask AI questions is not misread as the student's choice.
  else if (ai === 'clarify') parts.push(`Ask AI: ${ASK_AI_SETTING_LABEL.clarify.toLowerCase()}`)
  return parts.join(' · ')
}

/** "Sat, Oct 3", or "Fri, Oct 3, 2025" when the year differs from `nowYear`
 *  (the product's one form, src/lib/dateFormat.ts). */
export function shortDate(iso: string | null, nowYear = new Date().getFullYear()): string {
  if (!iso) return 'In progress'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  return day(d, new Date(nowYear, 6, 1).getTime())
}

/**
 * Polyline points for a small trend line over the entries (oldest first).
 * Null values are gaps; fewer than 3 known values gives no line (two points
 * do not make a trend). A flat series sits mid-height.
 */
export function sparkPoints(
  values: Array<number | null>,
  width = 64,
  height = 18,
  pad = 2,
): Array<{ x: number; y: number; index: number }> | null {
  const known = values.map((v, index) => ({ v, index })).filter((p): p is { v: number; index: number } => p.v != null && Number.isFinite(p.v))
  if (known.length < 3) return null
  const min = Math.min(...known.map((p) => p.v))
  const max = Math.max(...known.map((p) => p.v))
  const span = max - min
  const stepX = values.length > 1 ? (width - 2 * pad) / (values.length - 1) : 0
  return known.map((p) => ({
    index: p.index,
    x: Math.round((pad + p.index * stepX) * 10) / 10,
    y: Math.round((span === 0 ? height / 2 : pad + (1 - (p.v - min) / span) * (height - 2 * pad)) * 10) / 10,
  }))
}
