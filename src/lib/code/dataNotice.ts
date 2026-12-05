/**
 * The data notice for coding assignments: what the coding workspace records,
 * how it is used, who can see it, and how long it is kept. Shown on the entry
 * page above its start button (src/pages/CodeEntry.tsx) and on the student's
 * own record page; /start stamps each new attempt with the version that page
 * showed (code_attempts.notice_* in server/db/schema.ts, codeNoticeStamp
 * below).
 *
 * Same structure and the same rules as the writing notice (src/lib/dataNotice.ts),
 * with its own text and its own version: the two products record different
 * things, so agreeing to one is never taken as agreeing to the other, and
 * users.notice_version_acked (the writing notice) is never touched here.
 *
 * Every sentence must stay TRUE of the code. If what is recorded, who can see
 * it, or how long it is kept changes, update the copy AND give the changed
 * text a new number in CODE_NOTICE_VERSIONS. Facts it rests on, as of versions
 * 3 and 4 (each one checked in
 * test/codeDataNotice.test.ts where a test can):
 *   - recorded: the workspace's event list (src/lib/code/protocol.ts CodeEvent):
 *     edits with their cause (typed, pasted from outside or from inside the
 *     workspace, completion, snippet, formatting tool, undo, a program's
 *     write...), file create/rename/delete, copies
 *     inside the editor (`copy`: length and place, not the text), runs and how
 *     they ended with the counts of visible tests passed (`run`, `run.end`),
 *     what the program read (program input, meta) and printed (code_runs,
 *     capped by RUN_OUTPUT_LIMITS), notes (`note`: the student's, and the
 *     workspace's own fixed sentences), the reflection (a note of kind
 *     'reflection'), settings changes (meta 'settings'), focus and visibility
 *     (`attention`), the user agent (meta 'session'), input the browser marks
 *     as not from the user (meta 'scripted-input'), that a Python run started
 *     in a browser that cannot pass typed input to it (meta 'no-typed-input':
 *     part of "how the run ended", ide/src/session/runs.ts), the client time of each
 *     event and the server's receipt time (code_events.received_at)
 *   - use: the record page labels origin and counts (src/lib/code/summary.ts:
 *     "there is no score and no label"; src/code/ui/Limits.tsx: "Nothing is
 *     inferred from speed or size"). The instructor's "Run the tests now"
 *     (src/code/ui/TestRunNow.tsx) runs in the instructor's browser sandbox
 *     and keeps its result only in that page
 *   - readers: the attempt's owner and ownsAssignment(read) (routes/code.ts
 *     GET /attempts/:id/record, the roster): the assignment's instructors,
 *     for an LMS-linked one the course's instructors AND teaching assistants
 *     (READ_ROLES in server/lib/courseAccess.ts), and the admin. There is no
 *     export or download of coding records: the export routes
 *     (server/routes/instructor.ts, server/lib/exportPackage.ts) read only the
 *     writing tables
 *   - same browser: an identity minted on a browser that held another one
 *     carries its lineage (users.browser_lineage), and the roster and record
 *     list the other attempts at the assignment from that browser to staff
 *   - kept: with the setting on, until staff delete it (server/lib/dataDeletion.ts;
 *     an emptied typed-name identity goes with its last attempt); with it off,
 *     no route deletes coding data (codeDeletionEnabled) and nothing expires it. The browser keeps
 *     unsent events (src/lib/code/recorderStore.ts: IndexedDB and a
 *     localStorage spill), drops each once acknowledged, and clears the rest
 *     after the seal is answered and at "Sign out of this browser" unless that
 *     keeps unsent work and says so (ide/src/session/submitHold.ts signOutPlan),
 *     and when the workspace learns the attempt was deleted (410, showDeleted
 *     in ide/src/session/session.ts). The audit row (data_deletions) keeps
 *     actor, time and attempt ids only. The identity cookie outlives the tab
 *     (routes/code.ts cookieOpts: 30 days for a typed name; a course hand-off's
 *     lasts while the browser runs)
 *   - the protocol also defines `active` (which file is open), but nothing in
 *     the workspace creates it, so the notice does not claim it (the test
 *     fails if one side changes without the other)
 *   - staff, and the student, can open the record while the attempt is in
 *     progress (GET /attempts/:id/record has no seal check); the workspace and
 *     the entry page offer the student a link to it only once submitted
 *   - refused work: code_attempts.refused_through_seq (routes/code.ts noteRefused)
 *   - the editor library keeps two localStorage keys of its own: monaco-parts-splash
 *     (theme colours, zoom, panel sizes; partsSplash.js) and DefaultOverridesCacheExists
 *     (a flag). Checked in test/code-workspace-browser.mjs step 16, which fails on any
 *     other browser storage
 */
import type { NoticeSection } from '../dataNotice'

/**
 * Two texts, one per state of the server's coding-deletion setting
 * (CODE_DELETION_ENABLED, server/lib/dataDeletion.ts codeDeletionEnabled):
 *   - version 3, `deletable`: staff can delete coding records (the setting is on)
 *   - version 4, kept: they cannot (the default)
 * Versions 1 and 2 were the same two texts before 2026-11-24, when they also
 * said the record includes which file is open (nothing recorded it) and that
 * the student can open the record "after you submit" (the server serves it to
 * its owner at any time). Attempts started then keep their stamp, described
 * by describeCodeNoticeStamp (EARLIER_CODE_NOTICE_VERSIONS).
 * Only the "How long it is kept" section differs. The server says which state
 * it is in (GET /api/code/entry/:token `dataDeletion`); the entry page shows
 * that text and sends its version, and /start refuses a version that is not
 * the current state's (the setting changed while the page was open), so an
 * attempt's stamp always names the text its student saw. A change to either
 * text gets a new number for that text (never reuse one).
 */
export const CODE_NOTICE_VERSIONS = { deletable: 3, kept: 4 } as const

/** Numbers of earlier texts, by the state they were shown in: still on older attempts' stamps. */
export const EARLIER_CODE_NOTICE_VERSIONS = { deletable: [1], kept: [2] } as const

/** The notice version for the server's current state. */
export function codeNoticeVersion(deletable: boolean): number {
  return deletable ? CODE_NOTICE_VERSIONS.deletable : CODE_NOTICE_VERSIONS.kept
}

/** A notice section laid out for reading: `body` first, then `points` as a
 *  list, then `after`. `body` alone is the whole section when there are no
 *  points. (The writing notice's NoticeSection, with two optional parts.) */
export type CodeNoticeSection = NoticeSection & { points?: string[]; after?: string }

/** A section's whole text, in reading order (for tests and plain-text uses). */
export const sectionText = (s: CodeNoticeSection): string => [s.body, ...(s.points ?? []), s.after ?? ''].filter(Boolean).join(' ')

/** `deletable`: the server lets staff delete coding records (codeNoticeVersion). */
export function codeNoticeSections(deletable: boolean): CodeNoticeSection[] {
  return [
    {
      id: 'recorded',
      heading: 'What is recorded',
      body: 'Your name (the one you type here, or the one your course account gives) with what you do in this workspace:',
      points: [
        'every change to your files and how it got there (typed, pasted, or added by the editor), files you create, rename or delete, and when you copy inside the editor;',
        'each time you run your code: what you type or paste into it, what it prints (up to a limit), how the run ended, and how many of the shown tests passed;',
        'notes you add, the few fixed notes the workspace adds itself about where a paste came from (for example, copied from the instructions), and your reflection if one is asked for;',
        'changes to editor settings, when this window is in front, input the browser marks as not coming from you, the browser’s description of itself (its name and version and your operating system), and the time of each of these;',
        'if your browser tries to send work after you submit or after time is up, how much it tried to send.',
      ],
      after: 'Nothing outside this page is recorded: not your screen, other tabs, other programs or files on this computer.',
    },
    {
      id: 'use',
      heading: 'How it is used',
      body:
        'The record replays how your files were written and labels where each part came from: typed, pasted from ' +
        'outside the workspace, moved within it, or added by the editor or by your program. It also counts runs, ' +
        'active time, pauses and time with the window not in front. These are labels and counts for your instructor ' +
        'to look at, not scores or verdicts. Nothing is worked out from how fast you type. Apart from the workspace’s ' +
        'fixed notes, your own note is the only account of where a paste came from. Your instructor can also run your ' +
        'files against the assignment’s tests, hidden ones included, in their own browser; that result is not saved.',
    },
    {
      id: 'access',
      heading: 'Who can see it',
      body:
        'You, the instructors running this assignment, the teaching assistants of its course when the course is ' +
        'linked from your learning management system (such as Canvas), and the site administrator. They see the ' +
        'same record you can open (a link to it appears when you submit), plus the hidden tests, and they can look at it while you work, ' +
        'not only after you submit. DraftTrace has no download of it, but what they copy from the page is theirs to ' +
        'manage. Other students cannot see it. If someone else starts in this browser before or after you (another ' +
        'name, or after signing out), your instructor is told that those attempts came from the same browser, not ' +
        'that they are the same person.',
    },
    deletable
      ? {
          id: 'kept',
          heading: 'How long it is kept',
          body:
            'Until your instructor or the site administrator deletes it. Deleting removes the whole attempt: files, ' +
            'record, runs and their output, notes and reflection, and a name typed on the link that has nothing else ' +
            'under it. A note of who deleted it and when is kept, with the attempt’s number but no names or work.',
          after:
            'Changes that have not reached the server yet are kept in this browser, so a closed tab or a lost connection ' +
            'does not lose them. Each is removed once the server has it, and the rest when you submit or sign out of this ' +
            'browser (unless the page tells you it is keeping unsent work), or when the workspace finds the attempt was ' +
            'deleted. Clearing this site’s data in your browser removes them too. The editor also keeps its colours and ' +
            'panel sizes in this browser, nothing of your work. This browser stays signed in as you until you sign out ' +
            'of it; closing the tab does not do that.',
        }
      : {
          id: 'kept',
          heading: 'How long it is kept',
          body:
            'It is kept with the assignment. On this site, DraftTrace gives your instructor and the site administrator ' +
            'no way to delete coding records, and nothing removes them on a schedule.',
          after:
            'Changes that have not reached the server yet are kept in this browser, so a closed tab or a lost connection ' +
            'does not lose them. Each is removed once the server has it, and the rest when you submit or sign out of this ' +
            'browser (unless the page tells you it is keeping unsent work). Clearing this site’s data in your browser ' +
            'removes them too. The editor also keeps its colours and panel sizes in this browser, nothing of your work. ' +
            'This browser stays signed in as you until you sign out of it; closing the tab does not do that.',
        },
  ]
}

/** How the notice reached the student behind one attempt (code_attempts.notice_mode). */
export type CodeNoticeMode = 'acknowledged' | 'not_recorded'

/**
 * The stamp a NEW attempt gets, decided by the server only as /start inserts
 * the row. Never refuses (an out-of-date page is refused before this, by
 * /start itself, so the student reads the current text): it records what is
 * true. 'acknowledged' when the request says it came from the entry page
 * showing the current state's version above its start button; otherwise
 * 'not_recorded'. `deletable`: the server's current state.
 */
export function codeNoticeStamp(requestVersion: unknown, deletable: boolean): { noticeVersion: number; noticeMode: CodeNoticeMode } {
  const current = codeNoticeVersion(deletable)
  return { noticeVersion: current, noticeMode: requestVersion === current ? 'acknowledged' : 'not_recorded' }
}

/** A start request carrying a notice version other than the current state's: the page is out of date. */
export const outdatedCodeNotice = (requestVersion: unknown, deletable: boolean): boolean =>
  typeof requestVersion === 'number' && requestVersion !== codeNoticeVersion(deletable)

/** One plain line for the staff record page: which notice applied to this attempt. */
export function describeCodeNoticeStamp(version: number | null | undefined, mode: string | null | undefined): string {
  if (mode === 'acknowledged') {
    const isOf = (state: 'deletable' | 'kept') => version === CODE_NOTICE_VERSIONS[state] || (EARLIER_CODE_NOTICE_VERSIONS[state] as readonly number[]).includes(version ?? NaN)
    const which = isOf('deletable') ? ', which says staff can delete the record'
      : isOf('kept') ? ', shown while this site did not let staff delete coding records' : ''
    return `The student started from the entry page, which showed the data notice for coding assignments (version ${version ?? '?'}${which}) above the start button.`
  }
  if (mode === 'not_recorded') return 'No data-notice acknowledgement is on record for this attempt: it was not started from the current entry page.'
  return 'This attempt was started before coding attempts recorded which data notice was shown, so none is on record.'
}
