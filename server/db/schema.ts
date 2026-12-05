import {
  pgTable,
  uuid,
  text,
  timestamp,
  bigint,
  jsonb,
  integer,
  real,
  index,
  bigserial,
  primaryKey,
  boolean,
  uniqueIndex,
} from 'drizzle-orm/pg-core'
import { storedJsonb } from './storedJson'

/**
 * Users — for the dev-login flow we store a `handle` (e.g. "alice", "bob")
 * and pick role on login. Real auth comes later.
 */
export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  handle: text('handle').unique().notNull(),
  name: text('name').notNull(),
  role: text('role').notNull().default('student'), // 'student' | 'instructor'
  /** Stable per-tool Canvas LTI user id (sub / user_id), set on LTI launch. */
  ltiUserId: text('lti_user_id').unique(),
  /** Contact for instructor accounts issued from the admin page (optional). */
  email: text('email'),
  /** Set on an identity an entry link minted to replace one this browser
   *  already held (a different name typed, or "Not me"): the first identity
   *  of that browser's chain. Identities with the same lineage (or whose id
   *  is it) came from one browser. Null for every other identity. */
  browserLineage: uuid('browser_lineage'),
  /** Data notice (src/lib/dataNotice.ts): the latest NOTICE_VERSION this
   *  identity acknowledged, and when. Kept per identity on the server, not in
   *  browser storage, so the next student on a shared computer is asked again.
   *  Null = never acknowledged. */
  noticeVersionAcked: integer('notice_version_acked'),
  noticeAckedAt: timestamp('notice_acked_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  /** Sign-in revocation counter (server/lib/sessionCookie.ts). Every identity
   *  cookie carries the value it was issued under; raising it signs this
   *  account out of every browser at once (sign-out, code reissue/revoke). */
  sessionEpoch: integer('session_epoch').default(0).notNull(),
  /** When this account's cookies became versioned. Unversioned cookies issued
   *  before that (a bare signed user id, which never expired on the server)
   *  are honoured for 30 days after it and upgraded on first use, so the
   *  release signs nobody out. The migration fills it with the deploy time
   *  for existing rows (defaultNow); new accounts never had such a cookie. */
  cookiesVersionedAt: timestamp('cookies_versioned_at', { withTimezone: true }).defaultNow().notNull(),
})

/**
 * Instructor sign-in codes — the standalone (no-LMS) way an authorized person
 * becomes an instructor. The admin issues one code per instructor from
 * /instructor/accounts; only its SHA-256 is stored, the code is shown once.
 * Revoking sets revoked_at; re-issuing inserts a new row. Sign-in:
 * POST /api/auth/admin-login with the code (same form as the admin token).
 */
export const instructorCodes = pgTable('instructor_codes', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  codeHash: text('code_hash').unique().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
})

/**
 * LTI 1.3 platform deployments. One row per (issuer, client_id, deployment_id)
 * the Canvas admin registers via a Developer Key. Stores the platform endpoints
 * the tool needs (OIDC auth, JWKS, token) so a launch can be verified and
 * Advantage services (NRPS roster, AGS grades) can be called. Dormant until the
 * admin creates the Developer Key — see LTI13_RUNBOOK.md.
 */
export const lti13Deployments = pgTable('lti13_deployments', {
  id: uuid('id').primaryKey().defaultRandom(),
  issuer: text('issuer').notNull(), // e.g. https://canvas.instructure.com
  clientId: text('client_id').notNull(),
  deploymentId: text('deployment_id').notNull(),
  authLoginUrl: text('auth_login_url').notNull(), // platform OIDC auth endpoint
  authTokenUrl: text('auth_token_url').notNull(), // platform OAuth2 token endpoint (AGS/NRPS)
  jwksUrl: text('jwks_url').notNull(), // platform public keys
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
})

/**
 * Who belongs to which LMS course, and as what — written ONLY from a verified
 * LTI launch (1.1 OAuth signature + nonce, or 1.3 id_token), one row per
 * (user, course), with the role that launch carried for THAT course. This is
 * what scopes LMS-linked assignments (see server/lib/courseAccess.ts): an
 * instructor or TA of the course sees its assignments whoever launched first;
 * a student sees only their own courses' assignments. `users.role` stays
 * host-wide and never grants access to a course's student work.
 *
 * `context_id` is the LTI context id; `canvas_course_id` is
 * custom_canvas_course_id when the launch carries it (Canvas-synced rows only
 * know the course id). The host is single-consumer (one LTI consumer key, one
 * Canvas base URL), so neither is namespaced further.
 * TODO(multi-tenant): add the consumer key / 1.3 issuer to the key before one
 * host serves several LMS instances, or two of them could share a context id.
 */
export const courseMemberships = pgTable(
  'course_memberships',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    contextId: text('context_id').notNull(),
    canvasCourseId: bigint('canvas_course_id', { mode: 'number' }),
    role: text('role').notNull(), // 'instructor' | 'ta' | 'designer' | 'student'
    /** Refreshed on every launch. LTI 1.1 has no "left the course" signal, so
     *  staff access lapses after MEMBERSHIP_TTL_DAYS without a launch. */
    lastLaunchAt: timestamp('last_launch_at', { withTimezone: true }).defaultNow().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    byUserContext: uniqueIndex('course_memberships_user_context_uniq').on(t.userId, t.contextId),
    byContext: index('course_memberships_context_idx').on(t.contextId),
    byCanvasCourse: index('course_memberships_canvas_course_idx').on(t.canvasCourseId),
  }),
)

export const assignments = pgTable('assignments', {
  id: uuid('id').primaryKey().defaultRandom(),
  title: text('title').notNull(),
  instructions: text('instructions'),
  createdBy: uuid('created_by')
    .references(() => users.id)
    .notNull(),
  /** Canvas LTI resource_link_id — the stable per-assignment key a launch carries.
   *  Lets a Canvas assignment auto-materialize here on first launch (no manual
   *  assignment creation in our tool). Unique so all launches dedupe to one row. */
  ltiResourceLinkId: text('lti_resource_link_id').unique(),
  ltiContextId: text('lti_context_id'),
  /** Canvas REST ids, set by the API sync — assignments created in Canvas appear
   *  here automatically, before any student ever launches them. */
  canvasAssignmentId: bigint('canvas_assignment_id', { mode: 'number' }).unique(),
  canvasCourseId: bigint('canvas_course_id', { mode: 'number' }),
  /** Canvas due date / published state (display + filtering). */
  dueAt: timestamp('due_at', { withTimezone: true }),
  published: text('published'), // 'true' | 'false' | null (unsynced)
  /** Canvas availability window — students can only start/submit inside it. */
  unlockAt: timestamp('unlock_at', { withTimezone: true }),
  lockAt: timestamp('lock_at', { withTimezone: true }),
  /** Instructor-set integrity policy overrides (sparse). NULL = defaults.
   *  Keys: borderlineAt / likelyAt / copiedAt (0..1 uncited-paste share) and
   *  minWords — see AssignmentPolicy in src/lib/verdict.ts. */
  policy: jsonb('policy').$type<Partial<Record<'borderlineAt' | 'likelyAt' | 'copiedAt' | 'minWords', number>>>(),
  /** 'quiz' renders the timed, question-first interface; null/'assignment' is
   *  the ordinary editor. A quiz is still an assignment row — same windows,
   *  same sessions, same instructor views. */
  mode: text('mode'), // 'assignment' | 'quiz' | null
  /** Ordered question prompts shown above the editor in quiz mode. Withheld
   *  from students until the availability window opens. */
  questions: jsonb('questions').$type<Array<{ prompt: string }>>(),
  /** Per-student time limit. When set, each session gets a server-computed
   *  deadlineAt at creation — the timer the client renders is display only. */
  timeLimitMin: integer('time_limit_min'),
  /** Student-facing expectation ("aim for ~300 words") — advisory, not a gate. */
  wordTarget: integer('word_target'),
  /** Blind data collection: hide every indicator that reveals process
   *  recording (paste toast, source popover, metrics strip, disclosure). The
   *  one-shot in-class pilot runs with this on, per the professor's approval. */
  blind: boolean('blind').default(false).notNull(),
  /** Instructor switch for the integrated assistant. False hides Ask AI in the
   *  student editor and the chat route refuses new prompts (server-enforced). */
  aiEnabled: boolean('ai_enabled').default(true).notNull(),
  /** How much the assistant helps when it is on: 'clarify' (explains the
   *  question and terms; the draft is not sent to the model) or 'coach'
   *  (today's draft coaching, the default). Fixed once any attempt exists
   *  (assignmentConfig.ts) so every attempt runs under one condition; Off stays
   *  the separate aiEnabled switch. See src/lib/aiLevel.ts. */
  aiLevel: text('ai_level').default('coach').notNull(), // 'clarify' | 'coach'
  /** Random slug behind the anonymous quiz link (/q/:token). The pilot's
   *  access path is a neutral URL on a slide — no login, no roster, no LTI —
   *  so possession of the token IS the access grant. Null = no link access. */
  entryToken: text('entry_token').unique(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
})

/**
 * A writing session — one student working on one (optional) assignment.
 * `lastSeenAt` is a heartbeat; `submittedAt` flips when the student submits.
 */
export const sessions = pgTable(
  'sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .references(() => users.id)
      .notNull(),
    assignmentId: uuid('assignment_id').references(() => assignments.id),
    title: text('title').notNull().default('Untitled document'),
    startedAt: timestamp('started_at', { withTimezone: true }).defaultNow().notNull(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).defaultNow().notNull(),
    submittedAt: timestamp('submitted_at', { withTimezone: true }),
    /** Hard stop for timed assignments: startedAt + timeLimitMin, capped at
     *  lockAt. Computed ONCE server-side at session creation; writes past it
     *  are refused (small grace for in-flight flushes) and the sweeper
     *  auto-seals from the recorded events. Null = untimed. */
    deadlineAt: timestamp('deadline_at', { withTimezone: true }),
    /** Data-notice policy in force when this session was created, stamped
     *  once by the server (see noticeStamp in src/lib/dataNotice.ts).
     *  noticeVersion: NOTICE_VERSION at creation. noticeMode:
     *    'acknowledged'   the student acknowledged that in-app notice first
     *    'blind_protocol' blind data collection: the in-app notice is withheld
     *                     by design and disclosure is the instructor's
     *                     approved protocol
     *    'not_recorded'   created without an acknowledgement on record
     *  Both null = the session predates data notices. */
    noticeVersion: integer('notice_version'),
    noticeMode: text('notice_mode'),
    /** Which Ask AI wording of that notice the student was shown, when the
     *  page said so and it matched the assignment at the moment the row was
     *  created: 'off' (no Ask AI section), 'clarify' (draft not sent) or
     *  'coach' (draft sent). Null = not known (blind, not acknowledged, an
     *  older page that did not say, or an attempt created before this). See
     *  noticeVariant in src/lib/dataNotice.ts. */
    noticeVariant: text('notice_variant'),
    /** The Ask AI condition this attempt started under, read from the
     *  assignment row under its lock at creation: 'off' | 'clarify' |
     *  'coach' (askAiSetting in src/lib/aiLevel.ts). Not a level column:
     *  never pass it through normalizeAiLevel. Null = no assignment, or
     *  created before this was recorded. The on/off switch can still change
     *  later in the attempt; this records how it began. */
    aiCondition: text('ai_condition'),
  },
  (t) => ({
    byUser: index('sessions_user_idx').on(t.userId),
    byLastSeen: index('sessions_last_seen_idx').on(t.lastSeenAt),
    // An assignment's sessions: the roster, writing-work checks (lib/writingWork.ts) and setup's lock of them.
    byAssignment: index('sessions_assignment_idx').on(t.assignmentId),
  }),
)

/**
 * One row per ProseMirror transaction. `steps` is the raw step JSON so we
 * can replay the document exactly; `delta` is a cheap aggregate for analytics.
 *
 * Paste-specific extras:
 *  - `pastedTextLen` — length of the pasted text (chars).
 *  - `detectionScore` / `detectionPayload` — per-paste Sapling result. Instructor-only.
 */
export const events = pgTable(
  'events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    sessionId: uuid('session_id')
      .references(() => sessions.id, { onDelete: 'cascade' })
      .notNull(),
    ts: bigint('ts', { mode: 'number' }).notNull(), // unix ms
    source: text('source').notNull(), // 'input' | 'paste' | 'drop' | 'history' | 'format' | 'unknown'
    delta: integer('delta').notNull(),
    steps: jsonb('steps').notNull(),
    pastedTextLen: integer('pasted_text_len'),
    detectionScore: real('detection_score'),
    detectionPayload: jsonb('detection_payload'),
    /** Client-assigned per-session sequence number. The recorder retries a
     *  batch when it never saw the response — if the server had in fact
     *  committed, the retry would duplicate every event in it, corrupting the
     *  replay with doubled text. The unique index below + ON CONFLICT DO
     *  NOTHING makes retries harmless. Nullable: old clients and bulk imports
     *  don't send it (Postgres treats NULLs as distinct in unique indexes). */
    clientSeq: bigint('client_seq', { mode: 'number' }),
    /** Server clock at ingestion. `ts` is the CLIENT's clock and the client
     *  is untrusted — in a timed quiz this is the only way to tell "typed
     *  before the bell, delivered late" (legitimate: closed lid, flaky
     *  Wi-Fi) from "typed after the bell with a doctored clock". Analysis
     *  keeps both and decides; the server never discards a recording. */
    receivedAt: timestamp('received_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    bySessionTs: index('events_session_ts_idx').on(t.sessionId, t.ts),
    byReceivedAt: index('events_received_at_idx').on(t.receivedAt),
    bySessionSeq: uniqueIndex('events_session_seq_uniq').on(t.sessionId, t.clientSeq),
  }),
)

/**
 * A source attribution attached to a paste event (or a manual add).
 *
 * Free-text by design — every field after `sourceType` is optional. We map
 * cleanly to CSL-JSON later for citation export (Zotero/Mendeley/Pandoc).
 *
 * `pasteTs` links to events.ts for the paste this source attributes; null
 * if added manually via the Sources tab without a paste in mind.
 */
export const sources = pgTable(
  'sources',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sessionId: uuid('session_id')
      .references(() => sessions.id, { onDelete: 'cascade' })
      .notNull(),
    pasteTs: bigint('paste_ts', { mode: 'number' }),
    // 'url' | 'book' | 'paper' | 'ai_assistant' | 'conversation' | 'personal_notes' | 'self_work' | 'other'
    sourceType: text('source_type').notNull(),
    title: text('title'),
    authors: text('authors'),
    url: text('url'),
    locator: text('locator'),
    publishedAt: text('published_at'),
    note: text('note'),
    /** Light-core reflective field — HOW the student used this source
     *  (quoted / paraphrased / idea-only / ai-edited / ai-asis / other).
     *  The productive-friction nudge; required when attributing. */
    usage: text('usage_kind'),
    accessedAt: timestamp('accessed_at', { withTimezone: true }).defaultNow().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    bySession: index('sources_session_idx').on(t.sessionId),
    bySessionPaste: index('sources_session_paste_idx').on(t.sessionId, t.pasteTs),
  }),
)

/**
 * Periodic full-doc snapshots. Replay seeks by finding the latest snapshot
 * before a target timestamp and applying events forward from there.
 */
export const snapshots = pgTable(
  'snapshots',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sessionId: uuid('session_id')
      .references(() => sessions.id, { onDelete: 'cascade' })
      .notNull(),
    ts: bigint('ts', { mode: 'number' }).notNull(),
    content: jsonb('content').notNull(),
  },
  (t) => ({
    bySessionTs: index('snapshots_session_ts_idx').on(t.sessionId, t.ts),
  }),
)

/**
 * A submission is the "final" snapshot of a session plus any detection payload.
 * Deleted with its session (ON DELETE CASCADE): a staff deletion of an attempt
 * (server/lib/dataDeletion.ts) removes its submission too.
 */
export const submissions = pgTable('submissions', {
  id: uuid('id').primaryKey().defaultRandom(),
  sessionId: uuid('session_id')
    .references(() => sessions.id, { onDelete: 'cascade' })
    .notNull()
    .unique(),
  content: jsonb('content').notNull(),
  plainText: text('plain_text').notNull(),
  detectionScore: real('detection_score'),
  detectionPayload: jsonb('detection_payload'),
  /**
   * Optional-but-recorded student disclosure at submit time.
   * Shape: { usedAI, aiDetails, pastedExternal, pasteDetails, selfOnly, skipped }.
   * If `skipped: true`, the student chose not to answer — itself a signal.
   */
  disclosure: jsonb('disclosure'),
  /** True when the deadline sweeper sealed this session from its recorded
   *  events because the student never pressed Submit. The instructor sees
   *  exactly what the record held at deadline — nothing is lost, and the
   *  flag keeps auto-seals distinguishable from deliberate submissions. */
  autoSubmitted: boolean('auto_submitted').default(false).notNull(),
  /** Computed off the request path after a manual submit: does the text the
   *  browser sent differ from the text the server replays from the keystroke
   *  record? Null until computed; null for auto-sealed rows (they ARE the
   *  replay). A browser is not a trusted witness — this is the integrity
   *  signal that says whether the two stories agree. The one auto-sealed
   *  exception: TRUE when the sweeper sealed a replay that skipped recorded
   *  steps after its retries ran out, so the stored answer is a best effort
   *  and the events should be reviewed. */
  replayMismatch: boolean('replay_mismatch'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
})

/**
 * Per-session precomputed metrics (the scaling artifact). Written on submit (and
 * by backfill) so the instructor list and cohort comparison never re-scan the
 * raw `events` table. `assignmentId` is denormalized here as the cohort grouping
 * key.
 */
export const sessionMetrics = pgTable(
  'session_metrics',
  {
    sessionId: uuid('session_id')
      .primaryKey()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    assignmentId: uuid('assignment_id'),
    userId: uuid('user_id'),
    activeMs: integer('active_ms').notNull().default(0),
    elapsedMs: bigint('elapsed_ms', { mode: 'number' }).notNull().default(0),
    typedChars: integer('typed_chars').notNull().default(0),
    pasteChars: integer('paste_chars').notNull().default(0),
    totalChars: integer('total_chars').notNull().default(0),
    typedWords: integer('typed_words').notNull().default(0),
    pastePct: real('paste_pct').notNull().default(0),
    revisions: integer('revisions').notNull().default(0),
    sittings: integer('sittings').notNull().default(1),
    wpm: integer('wpm').notNull().default(0),
    submitted: timestamp('submitted', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    byAssignment: index('session_metrics_assignment_idx').on(t.assignmentId),
  }),
)

/**
 * Ask AI chat transcript — one row per message, per session. This is the
 * Internal-AI attribution record: the student needs no citation friction for
 * the in-app assistant because the conversation itself is on the record and
 * visible to the instructor ("promote good AI").
 */
export const chatMessages = pgTable(
  'chat_messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sessionId: uuid('session_id')
      .references(() => sessions.id, { onDelete: 'cascade' })
      .notNull(),
    role: text('role').notNull(), // 'user' | 'assistant'
    content: text('content').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    /** The Ask AI level this question or answer ran under ('clarify' | 'coach'),
     *  stamped at insert so research data records each student's condition.
     *  An answer carries the level its question was admitted under. NULL =
     *  saved before levels existed (those ran as 'coach'); never backfilled. */
    aiLevel: text('ai_level'),
    /** The model that served an answer, as the provider named it in its
     *  response frames (the default `openrouter/free` routes each request to
     *  one of several free models, so the configured name does not say). Set
     *  by the server on assistant rows only. NULL = a question, an answer
     *  saved before this was recorded, or the provider did not name one. */
    aiModel: text('ai_model'),
  },
  (t) => ({
    bySession: index('chat_messages_session_idx').on(t.sessionId),
  }),
)

/**
 * Per-category aggregates per session, computed SERVER-SIDE by the provenance
 * engine on submit (authoritative — not client-trusted). Powers the Versus
 * view: this student's category profile vs the class distribution and vs
 * their own previous assignments. Category ∈ typed | internal_ai |
 * external_attributed | external_unattributed | residual.
 */
export const sessionCategoryMetrics = pgTable(
  'session_category_metrics',
  {
    sessionId: uuid('session_id')
      .references(() => sessions.id, { onDelete: 'cascade' })
      .notNull(),
    assignmentId: uuid('assignment_id'),
    userId: uuid('user_id'),
    category: text('category').notNull(),
    chars: integer('chars').notNull().default(0),
    words: integer('words').notNull().default(0),
    sentences: integer('sentences').notNull().default(0),
    /** Chars deleted whose content belonged to this category. */
    deletedChars: integer('deleted_chars').notNull().default(0),
    /** Share of the final document (0..1). */
    pct: real('pct').notNull().default(0),
    /** CATEGORY_METRICS_VERSION (server/lib/categoryMetrics.ts) of the engine
     *  that wrote this row. 1 = written before versions were recorded. Rows
     *  below the current version are recomputed by repairMissingMetrics. */
    engineVersion: integer('engine_version').notNull().default(1),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.sessionId, t.category] }),
    byAssignment: index('session_category_metrics_assignment_idx').on(t.assignmentId),
    byUser: index('session_category_metrics_user_idx').on(t.userId),
  }),
)

/**
 * Per-user interface preferences (unit choice, which panels are expanded,
 * panel order, replay speed mode…). One JSON blob the client owns — "the
 * state the user left things in is the state they find on next login."
 */
export const userPrefs = pgTable('user_prefs', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  prefs: jsonb('prefs').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
})

/**
 * Audit trail for staff deletions of student data (server/lib/dataDeletion.ts).
 * One row per delete action: who, when, what scope, and how many records.
 * Ids and counts only — never names or text. Deliberately no foreign keys:
 * the row must outlive the sessions it describes.
 */
export const dataDeletions = pgTable('data_deletions', {
  id: uuid('id').primaryKey().defaultRandom(),
  at: timestamp('at', { withTimezone: true }).defaultNow().notNull(),
  actorId: uuid('actor_id').notNull(),
  actorHandle: text('actor_handle').notNull(),
  /** 'session' | 'assignment': writing sessions (sessionIds holds session ids).
   *  'code_attempt' | 'code_assignment': coding attempts (sessionIds holds
   *  code_attempts ids, `sessions` counts them). A workspace that asks about a
   *  coding attempt listed here is told it was deleted (routes/code.ts). */
  scope: text('scope').notNull(),
  assignmentId: uuid('assignment_id'),
  sessionIds: jsonb('session_ids').$type<string[]>().notNull(),
  sessions: integer('sessions').notNull(),
  users: integer('users').notNull(),
}, (t) => ({
  // "Was this coding attempt deleted?" (lib/dataDeletion.ts codeAttemptDeleted) is a jsonb
  // containment test, asked by any request for a missing attempt: indexed, not a table scan.
  bySessionIds: index('data_deletions_session_ids_idx').using('gin', t.sessionIds),
}))

export type User = typeof users.$inferSelect
export type NewUser = typeof users.$inferInsert
export type ChatMessage = typeof chatMessages.$inferSelect
export type SessionCategoryMetricsRow = typeof sessionCategoryMetrics.$inferSelect
export type SessionMetricsRow = typeof sessionMetrics.$inferSelect
export type Session = typeof sessions.$inferSelect
export type Event = typeof events.$inferSelect
export type NewEvent = typeof events.$inferInsert
export type Snapshot = typeof snapshots.$inferSelect
export type Submission = typeof submissions.$inferSelect
export type Source = typeof sources.$inferSelect
export type NewSource = typeof sources.$inferInsert

/* ───────────────────────── Coding assignments ─────────────────────────
 * A coding assignment is an `assignments` row with mode = 'code' plus one
 * `code_configs` row. Attempts live in their own tables, never in `sessions`
 * / `events`: those hold ProseMirror documents and every job that reads them
 * (deadline sweeper, metrics, exports) assumes that shape.
 */

export type CodeTest = { name: string; stdin: string; expected: string; hidden?: boolean }
export type CodeSettings = {
  /** Wall-clock limit for one program run, seconds. */
  runSeconds?: number
  /** Ask for a short reflection at submit. */
  reflection?: boolean
  /** New attempts only for people a course launch put in this assignment's
   *  course (an LMS-linked assignment only): the shared link then starts
   *  nothing. Attempts that already exist can still be continued. */
  lmsOnly?: boolean
}

export const codeConfigs = pgTable('code_configs', {
  assignmentId: uuid('assignment_id')
    .primaryKey()
    .references(() => assignments.id, { onDelete: 'cascade' }),
  language: text('language').notNull(), // 'python' | 'javascript' | 'typescript'
  /** File a plain Run executes. */
  entry: text('entry').notNull(),
  /** Starter files, path → content. Copied into each attempt when it starts. */
  starter: storedJsonb<Record<string, string>>('starter').notNull(),
  /** Input/output tests. Hidden ones are never sent to a student. */
  tests: storedJsonb<CodeTest[]>('tests').notNull().default([]),
  settings: jsonb('settings').$type<CodeSettings>().notNull().default({}),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
})

/**
 * One student's attempt at a coding assignment. `files` is the server's own
 * copy of the workspace, advanced only by replaying accepted events, so it is
 * what the student's event list actually produces, not what a client says the
 * files are. `lastSeq` is the last accepted event; ingest requires the next
 * batch to continue from it.
 */
export const codeAttempts = pgTable(
  'code_attempts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    assignmentId: uuid('assignment_id')
      .references(() => assignments.id, { onDelete: 'cascade' })
      .notNull(),
    userId: uuid('user_id')
      .references(() => users.id)
      .notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }).defaultNow().notNull(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).defaultNow().notNull(),
    submittedAt: timestamp('submitted_at', { withTimezone: true }),
    /** Server-computed at start for timed assignments; null = untimed. */
    deadlineAt: timestamp('deadline_at', { withTimezone: true }),
    /** The starter this attempt began from (the assignment's may change later). */
    starter: storedJsonb<Record<string, string>>('starter').notNull(),
    files: storedJsonb<Record<string, string>>('files').notNull(),
    lastSeq: bigint('last_seq', { mode: 'number' }).notNull().default(0),
    /** A running SHA-256 over the events as they were accepted. It is a
     *  checksum of what was received, not a proof: it has no key, nothing
     *  verifies it, and it cannot be recomputed from the stored rows (the JSON
     *  column does not keep each event's key order). */
    chain: text('chain').notNull().default(''),
    /** Token of the one tab allowed to append. A new tab takes over by
     *  claiming; the old one is then refused. */
    writer: text('writer'),
    /** Highest seq of a well-formed batch refused because the attempt was
     *  sealed or past its limit and grace (the browser's claim of work it
     *  could not deliver), and when such batches came. Null when none was. */
    refusedThroughSeq: bigint('refused_through_seq', { mode: 'number' }),
    firstRefusedAt: timestamp('first_refused_at', { withTimezone: true }),
    lastRefusedAt: timestamp('last_refused_at', { withTimezone: true }),
    /** The coding data notice (src/lib/code/dataNotice.ts) this attempt began
     *  under, stamped once by /start when it inserts the row (codeNoticeStamp).
     *  noticeVersion: codeNoticeVersion(...) at creation. noticeMode:
     *    'acknowledged'  the start request came from the entry page showing
     *                    that version of the notice above its start button
     *    'not_recorded'  created without it (an older page, a script)
     *  Both null = the attempt predates this column. */
    noticeVersion: integer('notice_version'),
    noticeMode: text('notice_mode'),
    /** Last time the open workspace said it was still open (POST
     *  /attempts/:id/open, about once a minute), whether or not anything was
     *  typed. Read only by the deletion guard (server/lib/dataDeletion.ts), so
     *  an attempt open in a workspace is never deleted under the student.
     *  Kept apart from lastSeenAt, which the roster shows as last activity. */
    openSeenAt: timestamp('open_seen_at', { withTimezone: true }),
  },
  (t) => ({
    byAssignment: index('code_attempts_assignment_idx').on(t.assignmentId),
    byUser: index('code_attempts_user_idx').on(t.userId),
    byDeadline: index('code_attempts_deadline_idx').on(t.deadlineAt),
  }),
)

export const codeEvents = pgTable(
  'code_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    attemptId: uuid('attempt_id')
      .references(() => codeAttempts.id, { onDelete: 'cascade' })
      .notNull(),
    /** Contiguous per attempt, starting at 1. The order the server trusts. */
    seq: bigint('seq', { mode: 'number' }).notNull(),
    type: text('type').notNull(),
    /** Client clock, ms. A claim; `receivedAt` is ours. */
    ts: bigint('ts', { mode: 'number' }).notNull(),
    /** The event as sent, minus seq/ts/type. */
    data: storedJsonb('data').notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    bySeq: uniqueIndex('code_events_attempt_seq_idx').on(t.attemptId, t.seq),
  }),
)

/** Captured program output for one run. Kept apart from `code_events` so the
 *  event list stays small; linked by runId. */
export const codeRuns = pgTable(
  'code_runs',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    attemptId: uuid('attempt_id')
      .references(() => codeAttempts.id, { onDelete: 'cascade' })
      .notNull(),
    runId: text('run_id').notNull(),
    /** stdin lines, stdout/stderr text (capped), truncation flags, test results. */
    output: storedJsonb('output').notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    byRun: uniqueIndex('code_runs_attempt_run_idx').on(t.attemptId, t.runId),
  }),
)

export const codeSubmissions = pgTable('code_submissions', {
  attemptId: uuid('attempt_id')
    .primaryKey()
    .references(() => codeAttempts.id, { onDelete: 'cascade' }),
  /** The server's replayed files at the moment of sealing. */
  files: storedJsonb<Record<string, string>>('files').notNull(),
  reflection: text('reflection'),
  /** True when sealed at the deadline (by the sweeper, or by the workspace when its countdown ended), not by the student pressing Submit. */
  autoSubmitted: boolean('auto_submitted').default(false).notNull(),
  /** Roster numbers computed at seal: characters by origin, runs, time. */
  summary: storedJsonb('summary'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
})
