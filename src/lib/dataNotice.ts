/**
 * The student data notice: what DraftTrace records, how it is used, who can
 * see it, and how long it is kept. One source of truth for every place a
 * student meets it (the editor's first-run dialog, the quiz name screen) and
 * for the server, which stamps each new session with the notice policy that
 * applied (see noticeStamp below and sessions.notice_* in server/db/schema.ts).
 *
 * Every sentence here must stay TRUE of the code. If what is recorded, who
 * can see it, or where Ask AI text goes changes, update the copy AND bump
 * NOTICE_VERSION so every student is asked to read it again. Facts it rests
 * on, as of version 1:
 *   - tab/window departures are logged as blur/focus events
 *     (src/hooks/useSessionRecorder.ts, recordAttention): the tab being
 *     hidden (attention: 'visibility') and, separately, the browser window
 *     losing focus while the tab stays visible (attention: 'window'). The
 *     notice's "each time you leave this tab or window" covers both; the
 *     2026-11-18 split marks them apart without widening what is recorded,
 *     so it did not bump NOTICE_VERSION.
 *   - Ask AI saves prompts and replies (chat_messages) and sends the prompt
 *     plus the current draft (never at Clarify only) and the assignment's
 *     own title and instructions to OpenRouter with data_collection: 'deny'
 *     (server/routes/chat.ts, server/lib/askAiProtocol.ts)
 *   - readers: the session owner, instructors of the assignment, the admin
 *     (server/lib/assignmentAccess.ts), and, for an LMS-linked assignment,
 *     the course's instructors AND teaching assistants (READ_ROLES in
 *     server/lib/courseAccess.ts); every reader can export, since the export
 *     routes need only read access (server/routes/instructor.ts); TAs cannot
 *     change or delete anything
 *   - no automatic deletion: kept until staff delete it
 *     (server/lib/dataDeletion.ts); local browser copies are outside our reach
 *   - the paste-detection (Sapling) columns are never written, so the notice
 *     must NOT claim AI-text detection of pastes
 */

export const NOTICE_VERSION = 1

export type NoticeSection = { id: string; heading: string; body: string }

/** `aiLevel` is the assignment's Ask AI level when the page knows it (the quiz
 *  name screen). At 'clarify' the server never sends the draft to the model
 *  (server/lib/askAiPrompt.ts), so the notice does not say it does. Unknown
 *  (the editor's first-run notice, which covers every assignment) keeps the
 *  broader Coach wording. */
export function noticeSections(opts: { aiEnabled?: boolean; aiLevel?: 'clarify' | 'coach' } = {}): NoticeSection[] {
  const aiEnabled = opts.aiEnabled ?? true
  const sections: NoticeSection[] = [
    {
      id: 'recorded',
      heading: 'What is recorded',
      body:
        'Your name (or your course account) with everything you do in this editor: your keystrokes and edits, undo and redo, text and images you paste ' +
        'or drop in (and any source you name for them), and the timing of it all, including pauses. ' +
        'We also note each time you leave this tab or window and when you come back, but not where you go. ' +
        'Nothing outside this page is recorded: not your screen, other tabs, or files.',
    },
  ]
  if (aiEnabled) {
    sections.push({
      id: 'ai',
      heading: 'If you use Ask AI',
      body: opts.aiLevel === 'clarify'
        ? 'Your questions and its replies are saved with your work. To answer, your question and the conversation ' +
          'so far are sent to an outside AI model through OpenRouter, which we ask to use only providers that say ' +
          'they do not keep or train on it. On this assignment it only explains questions and terms, and your draft ' +
          'is not sent.'
        : 'Your questions and its replies are saved with your work. To answer, your question, the conversation so ' +
          'far and your current draft are sent to an outside AI model through OpenRouter, which we ask to use only ' +
          'providers that say they do not keep or train on it.',
    })
  }
  sections.push(
    {
      id: 'use',
      heading: 'How it is used',
      body:
        'The record is replayed to show how your text came together, and summarized into writing-process ' +
        'measures such as typing pace, pauses, revisions, time away, and how much text was pasted or inserted ' +
        'from Ask AI. It is also checked for signs of automated typing. These are things for your instructor ' +
        'to look at, not decisions: the tool never decides anything about you on its own.',
    },
    {
      id: 'access',
      heading: 'Who can see it',
      body:
        'You, the instructors running this assignment or quiz, the teaching assistants of its course when the ' +
        'course is linked from your learning management system (such as Canvas), and the site administrator. ' +
        'Those instructors, teaching assistants and the administrator can download a copy. Other students cannot see it.',
    },
    {
      id: 'kept',
      heading: 'How long it is kept',
      body:
        'Until your instructor or the site administrator deletes it. A copy someone already downloaded ' +
        'is theirs to manage, and a local copy may stay in this browser until you clear its site data.',
    },
  )
  return sections
}

/** How the notice reached the student behind one session (sessions.notice_mode). */
export type NoticeMode = 'acknowledged' | 'blind_protocol' | 'not_recorded'

/**
 * The stamp a NEW session gets. Decided by the server only, at the moment it
 * inserts the row; it never blocks creating the session (a student is never
 * locked out of writing over a notice), it records what is true:
 *   - blind assignment: the in-app notice is withheld by design, so the
 *     session records that the blind protocol applied. The client's claim is
 *     irrelevant here: blind is read from the assignment row.
 *   - otherwise 'acknowledged' when this identity has acknowledged the
 *     current version on the server, or the request itself carries that
 *     acknowledgement (the quiz name screen, where the identity may be minted
 *     in the same request); `recordAck` then asks the caller to persist it.
 *   - otherwise 'not_recorded' (an older page that never showed it, a script).
 */
export function noticeStamp(input: {
  blind: boolean
  userAckedVersion: number | null | undefined
  requestVersion?: unknown
}): { noticeVersion: number; noticeMode: NoticeMode; recordAck: boolean } {
  if (input.blind) return { noticeVersion: NOTICE_VERSION, noticeMode: 'blind_protocol', recordAck: false }
  if (input.requestVersion === NOTICE_VERSION) {
    return { noticeVersion: NOTICE_VERSION, noticeMode: 'acknowledged', recordAck: input.userAckedVersion !== NOTICE_VERSION }
  }
  if (input.userAckedVersion === NOTICE_VERSION) {
    return { noticeVersion: NOTICE_VERSION, noticeMode: 'acknowledged', recordAck: false }
  }
  return { noticeVersion: NOTICE_VERSION, noticeMode: 'not_recorded', recordAck: false }
}

/** One plain line for the instructor report: which notice applied to this attempt. */
export function describeNoticeStamp(version: number | null | undefined, mode: string | null | undefined): string {
  if (mode === 'acknowledged') return `The student acknowledged the data notice (version ${version ?? '?'}) before starting.`
  if (mode === 'blind_protocol') {
    return 'Blind quiz: no data notice was shown in the app, by design. Telling students about the recording is part of your approved protocol.'
  }
  if (mode === 'not_recorded') return 'No data-notice acknowledgement is on record for this attempt.'
  return 'This attempt predates data notices, so none is on record.'
}

/** Which Ask AI wording noticeSections renders: 'off' leaves the Ask AI
 *  section out, 'clarify' says the draft is not sent, 'coach' says it is.
 *  Stored per session (sessions.notice_variant) so the record says which
 *  text the student acknowledged, not just the version. */
export type NoticeVariant = 'off' | 'clarify' | 'coach'
export function noticeVariant(opts: { aiEnabled?: boolean; aiLevel?: 'clarify' | 'coach' } = {}): NoticeVariant {
  if ((opts.aiEnabled ?? true) === false) return 'off'
  return opts.aiLevel === 'clarify' ? 'clarify' : 'coach'
}
export function isNoticeVariant(x: unknown): x is NoticeVariant {
  return x === 'off' || x === 'clarify' || x === 'coach'
}
