/**
 * Shapes of the coding-assignment responses the instructor and student pages
 * read (server/routes/code.ts). Kept here, not in src/lib/api.ts, so the
 * pages and their fetch module can move independently of the writing app.
 */
import type { CodeEvent, FileMap } from '../lib/code/protocol'
import type { AttemptSummary, LateArrivals, SummaryBasis } from '../lib/code/summary'
import type { NoteCheck, NoteChecksLimited, ShapeFacts } from '../lib/code/recordChecks'

export type CodeLanguage = 'python' | 'javascript' | 'typescript'

export const LANGUAGE_NAME: Record<CodeLanguage, string> = {
  python: 'Python',
  javascript: 'JavaScript',
  typescript: 'TypeScript',
}

export type CodeTest = { name: string; stdin: string; expected: string; hidden?: boolean }

/** Another attempt at the same assignment started from the same browser (the same identity
 *  cookie lineage). A shared lab computer gives this too: it says same browser, not same person. */
/** `oneAfterOther`: one of the two attempts was submitted before the other started (a shared
 *  computer used in turn, or a student who signed out after submitting). Absent from older servers. */
export type SameBrowserAttempt = { attemptId: string; name: string; startedAt: string; oneAfterOther?: boolean }

/** Late arrivals as the server states them; `asOf`: worked out at the seal (sealed attempts)
 *  or now (attempts in progress). Absent from older servers. */
export type LateArrivalsAsOf = LateArrivals & { asOf?: 'seal' | 'now' }

/** Work the student's browser tried to send after the attempt was sealed, or its time and
 *  grace were over: refused by the server, so not in the record. Times are the server's. */
export type RefusedWork = { events: number; firstSeq: number; firstAt: string | null; lastAt: string | null; reportedBy: 'student-browser' }
export type CodeSettings = {
  runSeconds?: number
  reflection?: boolean
  /** New attempts only through a course launch (an assignment tied to a Canvas course). */
  lmsOnly?: boolean
}

/** How the name on an attempt was established: a course launch (the LMS's name for the
 *  person), typed on the assignment link (anything anyone typed), or another account's own. */
export type AttemptIdentity = 'lms' | 'typed' | 'account'

/** GET /api/code/attempts/:id/record. The student and the instructor get the
 *  same events; only `config.tests` differs (hidden tests are left out for
 *  the student). */
export type AttemptRecord = {
  viewer: 'instructor' | 'student'
  /** Which coding data notice the attempt began under (src/lib/code/dataNotice.ts); both null
   *  for an attempt started before this was kept. Absent from older servers. */
  notice?: { version: number | null; mode: string | null }
  /** The viewer may delete this attempt (the server lets staff delete coding records, and an
   *  instructor with write access). Absent from older servers. */
  canDelete?: boolean
  /** The server lets staff delete coding records (CODE_DELETION_ENABLED): which text of the data
   *  notice applies. Absent (read as off) from older servers. */
  dataDeletion?: boolean
  attempt: {
    id: string
    assignmentId: string
    startedAt: string
    lastSeenAt: string
    submittedAt: string | null
    deadlineAt: string | null
    lastSeq: number
    chain: string
  }
  assignment: { id: string; title: string; instructions: string | null; lockAt: string | null }
  config: { language: CodeLanguage; entry: string; tests: CodeTest[]; settings: CodeSettings }
  studentName: string
  /** True when the name was typed on the assignment link (anyone can type any name).
   *  Absent from older servers. */
  nameTyped?: boolean
  /** How the name was established. Absent from older servers. */
  identity?: AttemptIdentity | null
  /** Other attempts at this assignment from the same browser. Instructor view only. */
  sameBrowser?: SameBrowserAttempt[]
  /** What the late arrivals and the test bound were measured against ('seal' or 'now'). */
  basis?: SummaryBasis
  /** Events with a shape this workspace does not record under their label. */
  shapes?: ShapeFacts
  /** The server's own check of each fact the workspace noted about a paste. */
  workspaceNoteChecks?: NoteCheck[]
  /** Set when not every workspace note was checked (the server's work limit). Absent from older servers. */
  workspaceNoteChecksLimited?: NoteChecksLimited | null
  /** 'seal': the checks were made as the attempt was sealed; 'now': when this record was served. */
  workspaceNoteChecksAsOf?: 'seal' | 'now'
  /** Work refused after the limit; null or absent when there was none. */
  refused?: RefusedWork | null
  starter: FileMap
  /** The server's own copy, advanced only by replaying accepted events. */
  files: FileMap
  events: CodeEvent[]
  /** Server receipt time per event, ms, parallel to `events`. */
  receivedAt: number[]
  /** Events the server received after the attempt's time limit or the
   *  assignment's close, by its own receipt time. Absent from older servers. */
  late?: LateArrivalsAsOf
  /** Outputs of runs in `events`, as the student's browser uploaded them
   *  (`reportedBy`), within the attempt's `runOutputLimits`. */
  runs: Array<{ runId: string; output: unknown; reportedBy?: 'student-browser' }>
  /** How much run output the server keeps per attempt: past `bytes` a run
   *  keeps only how it ended, past `runs` nothing. */
  runOutputLimits?: { runs: number; bytes: number }
  submission: {
    files: FileMap
    reflection: string | null
    autoSubmitted: boolean
    createdAt: string
  } | null
  serverNow: number
}

/** Summary fields the server adds that src/lib/code/summary.ts may not declare yet. */
export type RosterSummaryExtras = {
  /** Tests the last test run set out to run (its run.end `total`); absent when not recorded. */
  testsTotal?: number | null
  /** Pastes from outside the workspace into a running program's input (the terminal). */
  programInputPastes?: number
  late?: LateArrivalsAsOf
}

/** One row of GET /api/code/assignments/:id/attempts. */
export type RosterRow = {
  id: string
  /** The identity the attempt belongs to. */
  userId?: string
  studentName: string
  /** True when the name was typed on the assignment link (anyone can type
   *  any name); false when it is an account's own name. */
  nameTyped?: boolean
  /** How the name was established. Absent from older servers. */
  identity?: AttemptIdentity
  /** With identity 'lms': the launch made this person staff of the course (instructor, TA, designer). */
  courseStaff?: boolean
  /** Attempts at this assignment under the same name, this one included. */
  sameNameAttempts?: number
  /** Other attempts at this assignment started from the same browser. */
  sameBrowser?: SameBrowserAttempt[]
  /** Work refused after the limit; null or absent when there was none. */
  refused?: RefusedWork | null
  startedAt: string
  lastSeenAt: string
  submittedAt: string | null
  deadlineAt: string | null
  /** lastSeq: the number of events the server holds. */
  events: number
  autoSubmitted: boolean | null
  /** Computed at seal for a submitted attempt; for one in progress, worked
   *  out from the events so far (see the summary* fields below). Null when
   *  there are no events yet, or the first summary is still being worked out. */
  summary: (AttemptSummary & RosterSummaryExtras) | null
  /** In progress only: the summary covers events 1..summaryAsOfSeq. */
  summaryAsOfSeq?: number
  /** In progress only: when the summary was brought up to summaryAsOfSeq (ISO). */
  summaryComputedAt?: string | null
  /** In progress only: a newer summary is being worked out. */
  summaryPending?: boolean
}

/** The assignments-table row as the code routes return it (fields used here). */
export type CodeAssignmentRow = {
  id: string
  title: string
  instructions: string | null
  published: string | null
  unlockAt: string | null
  lockAt: string | null
  timeLimitMin: number | null
  entryToken: string | null
  mode: string | null
}

export type CodeConfigRow = {
  assignmentId: string
  language: CodeLanguage
  entry: string
  starter: FileMap
  tests: CodeTest[]
  settings: CodeSettings
}

export type RosterResponse = {
  assignment: CodeAssignmentRow
  config: { language: CodeLanguage; entry: string; lmsOnly?: boolean }
  attempts: RosterRow[]
  /** Present when the assignment has more attempts than the roster sends (server/routes/code.ts
   *  ROSTER_LIMIT): `attempts` then holds the first `shown` in name order, out of `total`. */
  capped?: { shown: number; total: number }
  /** False for a course's TAs: they read, they do not change. Absent from older servers. */
  canEdit?: boolean
  /** Tied to a course (an LMS launch or a Canvas sync made it). */
  lmsLinked?: boolean
}

/** GET /api/code/assignments/:id/setup: can this course assignment become a coding assignment. */
export type SetupInfo = {
  assignment: { id: string; title: string; unlockAt: string | null; lockAt: string | null; published: string | null; canvasAssignmentId: number | null }
  isCode: boolean
  canEdit: boolean
  convertible: boolean
  /** Why it cannot, in words for the instructor. */
  reason: string | null
  /** The instructor chose to keep it a writing assignment. Absent from older servers. */
  keptAsWriting?: boolean
}

/** Body of POST /api/code/assignments and PATCH /api/code/assignments/:id. */
export type CodeAssignmentInput = {
  title?: string
  instructions?: string | null
  language?: CodeLanguage
  entry?: string
  starter?: FileMap
  tests?: CodeTest[]
  settings?: CodeSettings
  timeLimitMin?: number | null
  unlockAt?: string | null
  lockAt?: string | null
  published?: boolean
  /** New attempts only through a course launch (LMS-linked assignments only). */
  lmsOnly?: boolean
}
