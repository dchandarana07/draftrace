/**
 * Per-assignment Ask AI level, shared by the server (prompt, validation,
 * stamping) and the client (instructor controls, student copy, report).
 *
 * The scale is ordered: Off < Clarify only < Coach.
 * - Off is the existing `assignments.ai_enabled = false`. It stays a separate,
 *   live switch so an instructor can always turn the assistant off mid-class.
 * - Clarify only explains what a question or task asks and what terms mean.
 *   The server does not send the student's draft to the model at this level,
 *   so draft feedback is impossible, not just discouraged. Everything else it
 *   holds back (judging answers, suggesting content) is an instruction to the
 *   model, like the no-ghostwriting rule itself.
 * - Coach is the default and the only behaviour that existed before levels:
 *   it reads the draft and coaches on it. Its prompt is byte-identical to the
 *   pre-levels prompt (test/askAiPrompt.test.ts).
 * There is deliberately no level above Coach: every level keeps the rule that
 * the assistant never writes submittable text.
 *
 * `assignments.ai_level` is fixed once any attempt exists, every chat row is
 * stamped with the level it ran under (`chat_messages.ai_level`, NULL for
 * rows saved before levels existed), and every attempt is stamped at creation
 * with the full setting it started under, Off included
 * (`sessions.ai_condition`, NULL for attempts created before that). What is
 * NOT recorded is a later flip of the on/off switch during an attempt: the
 * stamp says how the attempt began, and chat rows say when Ask AI was used.
 */
export const AI_LEVELS = ['clarify', 'coach'] as const
export type AiLevel = (typeof AI_LEVELS)[number]
/** What the instructor picks: the level, or the assistant switched off. */
export type AskAiSetting = 'off' | AiLevel
export const ASK_AI_SETTINGS: readonly AskAiSetting[] = ['off', 'clarify', 'coach']

export const DEFAULT_AI_LEVEL: AiLevel = 'coach'

export function isAiLevel(x: unknown): x is AiLevel {
  return typeof x === 'string' && (AI_LEVELS as readonly string[]).includes(x)
}

/**
 * Read a stored or received level. Missing (null/undefined: a row or payload
 * from before levels existed) means the column default, Coach. Any other
 * unrecognised value fails closed to Clarify only, the more restrictive level,
 * so a bad value can never widen what the assistant does.
 */
export function normalizeAiLevel(x: unknown): AiLevel {
  if (x === null || x === undefined) return DEFAULT_AI_LEVEL
  return isAiLevel(x) ? x : 'clarify'
}

/** The instructor-facing setting for an assignment row. */
export function askAiSetting(aiEnabled: boolean | null | undefined, aiLevel: unknown): AskAiSetting {
  return aiEnabled === false ? 'off' : normalizeAiLevel(aiLevel)
}

/** Plain-language names and descriptions for instructors. */
export const ASK_AI_SETTING_LABEL: Record<AskAiSetting, string> = {
  off: 'Off',
  clarify: 'Clarify only',
  coach: 'Coach',
}
export const ASK_AI_SETTING_HELP: Record<AskAiSetting, string> = {
  off: 'Students do not see the assistant.',
  clarify:
    'Explains what a question asks and what terms mean. It is not shown the student’s draft and is told not to give feedback on answers.',
  coach:
    'Reads the student’s draft, asks questions and gives feedback on it. It does not write answers.',
}

/**
 * Patch body for choosing a setting in the instructor UI. Off sends only the
 * switch, so turning the assistant off (or back on at the same level) never
 * touches the level, which is fixed once a student has started.
 */
export function askAiSettingPatch(next: AskAiSetting): { aiEnabled: boolean; aiLevel?: AiLevel } {
  return next === 'off' ? { aiEnabled: false } : { aiEnabled: true, aiLevel: next }
}

/**
 * What the instructor report says about Ask AI for one attempt.
 *
 * The level is fixed once any attempt exists, so the assignment's level is
 * the level this attempt ran under; stamped chat rows confirm it. The on/off
 * switch is live. `startCondition` is the attempt's own stamp
 * (sessions.ai_condition): when it is known the report says how the attempt
 * started; when it is not (older attempts) it says "is off now" / "is on"
 * about the assignment and lets the saved answers show whether it was used.
 */
/** Ask AI inserts the transcript check flagged (see askAiReport). */
export type AskAiInsertCheck = {
  unmatched: number
  unmatchedChars: number
  unmatchedKept?: number
  echoes?: number
  echoChars?: number
  echoesKept?: number
}

const insertWord = (n: number) => `Ask AI insert${n === 1 ? '' : 's'}`

function unmatchedText(u: AskAiInsertCheck, total: number): string {
  const n = u.unmatched
  const head = `${n} of ${total} ${insertWord(total)} (${u.unmatchedChars.toLocaleString()} characters) ${n === 1 ? 'is' : 'are'} labelled Ask AI, but no saved answer contains ${n === 1 ? 'its' : 'their'} text.`
  const kept = u.unmatchedKept ?? n
  if (kept === 0) {
    return `${head} None of the final document’s Ask AI text comes from ${n === 1 ? 'it' : 'them'}, so ${n === 1 ? 'it does' : 'they do'} not affect the Ask AI share.`
  }
  const still = kept < n ? ` Ask AI text in the final document comes from ${kept} of them.` : ''
  return `${head}${still} Check the transcript before treating ${kept === 1 ? 'it' : 'them'} as sanctioned help.`
}

function echoText(u: AskAiInsertCheck, total: number): string {
  const n = u.echoes ?? 0
  const kept = u.echoesKept ?? n
  const gone = kept === 0 ? ` None of the final document’s Ask AI text comes from ${n === 1 ? 'it' : 'them'}.` : ''
  // No character count: the echo rule also fires on part of an insert, so
  // the inserts' length would overstate how much text the questions hold.
  return `${n} of ${total} ${insertWord(total)} ${n === 1 ? 'has' : 'have'} text that also appears, in whole or in part, in the student’s own earlier question (the transcript shows which question and how much).${gone} ${n === 1 ? 'It is' : 'They are'} still counted as Ask AI; the categories are unchanged.`
}

export function askAiReport(input: {
  aiEnabled?: boolean
  aiLevel?: unknown
  chat: ReadonlyArray<{ role: string; aiLevel?: string | null }>
  aiInserts: number
  startCondition?: string | null
  /** Ask AI inserts whose text no saved answer contains (interactionAlign),
   *  and their characters; optionally, inserts whose text also appears in the
   *  student's own earlier question, and their characters. `unmatchedKept` /
   *  `echoesKept`: how many of those the final document's Ask AI text still
   *  comes from (omitted = unknown, all count). Omitted = not checked. */
  unmatched?: AskAiInsertCheck
}) {
  const start: AskAiSetting | null = input.startCondition === 'off' || isAiLevel(input.startCondition) ? input.startCondition : null
  const level = transcriptAiLevel(input.chat) ?? (start && start !== 'off' ? start : normalizeAiLevel(input.aiLevel))
  const answers = input.chat.filter((m) => m.role === 'assistant').length
  const off = input.aiEnabled === false
  const unused = input.chat.length === 0 && input.aiInserts === 0
  const levelNote =
    level === 'clarify'
      ? 'Clarify only: the assistant was not shown the draft and was instructed to explain the questions and terms only.'
      : 'Coach: the assistant could read the draft and give feedback. It is instructed never to write answers.'
  const offNote = !off
    ? null
    : answers > 0
      ? `Ask AI is off for this assignment now. It was on during this attempt: ${answers} answer${answers === 1 ? ' was' : 's were'} saved.`
      : start === 'off'
        ? 'Ask AI was off when this attempt started and is off now. This attempt has no saved answers from it.'
        : start
          ? `Ask AI is off for this assignment now. It was on (${ASK_AI_SETTING_LABEL[start]}) when this attempt started, and this attempt has no saved answers from it.`
          : 'Ask AI is off for this assignment, and this attempt has no saved answers from it.'
  const insertsUnverified = (off || start === 'off') && answers === 0 && input.aiInserts > 0
  const u = input.unmatched
  return {
    level,
    levelLabel: ASK_AI_SETTING_LABEL[level],
    levelNote,
    offNote,
    /** Ask AI is off (or was off when the attempt started) and AI-labelled
     *  inserts have no answer saved in this attempt to have come from (an
     *  answer from another document may still match, which is not sanctioned
     *  help on an AI-off attempt either). */
    insertsUnverified,
    /** Whatever the on/off state: inserts labelled Ask AI whose text no saved
     *  answer contains. Not a recategorisation (an answer can be shown and
     *  not stored), a prompt to check the transcript. When none of the final
     *  document's Ask AI text comes from them it says so, and casts no doubt
     *  on the Ask AI share. Null when the insertsUnverified note already says it. */
    unmatchedNote: u && u.unmatched > 0 && !insertsUnverified ? unmatchedText(u, input.aiInserts) : null,
    /** Inserts whose text also appears, in whole or in part, in the student's
     *  own earlier question (interactionAlign echoesQuestion). Says only
     *  that, not where the text came from. Context, not a category change;
     *  the transcript entry says which question and how much. Null when the
     *  insertsUnverified note already covers every insert. */
    echoNote: u && (u.echoes ?? 0) > 0 && !insertsUnverified ? echoText(u, input.aiInserts) : null,
    /** Started Off, on now, and something from Ask AI in this attempt (the
     *  unused case says this in unusedNote). Any use came after the switch. */
    startedOffNote: !off && start === 'off' && !unused
      ? 'Ask AI was off when this attempt started and was switched on later.'
      : null,
    /** On, but nothing from Ask AI in this attempt. */
    unusedNote: off || !unused
      ? null
      : start === 'off'
        ? `Ask AI was off when this attempt started (it is on now, ${ASK_AI_SETTING_LABEL[level]}). This attempt has no Ask AI use.`
        : start
          ? `Ask AI was on (${ASK_AI_SETTING_LABEL[level]}) when this attempt started and was not used in this attempt.`
          : `Ask AI is on (${ASK_AI_SETTING_LABEL[level]}) for this assignment and was not used in this attempt.`,
  }
}

/** askAiReport for the instructor session-detail response: the live switch
 *  and level from the assignment, the transcript, and the attempt's own
 *  stamp (session.aiCondition). The report page calls this so the stamp is
 *  never left out. */
export function askAiReportForDetail(
  detail: {
    aiEnabled?: boolean
    aiLevel?: unknown
    chatMessages: ReadonlyArray<{ role: string; aiLevel?: string | null }>
    session: { aiCondition?: string | null }
  },
  aiInserts: number,
  unmatched?: AskAiInsertCheck,
) {
  return askAiReport({
    aiEnabled: detail.aiEnabled,
    aiLevel: detail.aiLevel,
    chat: detail.chatMessages,
    aiInserts,
    startCondition: detail.session.aiCondition ?? null,
    unmatched,
  })
}

/**
 * The level a chat transcript ran under, from its stamped rows. Returns null
 * when no row carries a stamp (no chat, or rows saved before levels existed).
 * With the level fixed once attempts start, a transcript holds at most one
 * level; if rows disagree anyway, the most restrictive one is reported.
 */
export function transcriptAiLevel(rows: ReadonlyArray<{ aiLevel?: string | null }>): AiLevel | null {
  let seen: AiLevel | null = null
  for (const r of rows) {
    if (r.aiLevel === null || r.aiLevel === undefined) continue
    const l = normalizeAiLevel(r.aiLevel)
    if (l === 'clarify') return 'clarify'
    seen = l
  }
  return seen
}
