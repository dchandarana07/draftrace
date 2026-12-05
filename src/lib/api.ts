/**
 * Typed fetch helpers. All requests share credentials so the dev-login cookie travels.
 */
import type { AiLevel, AskAiSetting } from './aiLevel'
import type { NoticeVariant } from './dataNotice'

/** AbortSignal.timeout is Chrome 103+ / Safari 16+. On an older laptop it
 *  throws synchronously — inside postEvents that meant every flush failed
 *  "transiently" forever and not one keystroke reached the server. Degrade
 *  to no timeout rather than to no recording. */
const timeoutSignal = (ms: number): AbortSignal | undefined =>
  typeof AbortSignal !== 'undefined' && typeof (AbortSignal as { timeout?: unknown }).timeout === 'function'
    ? AbortSignal.timeout(ms)
    : undefined

/** Sparse per-assignment integrity-policy overrides (see AssignmentPolicy). */
export type PolicyOverrides = Partial<Record<'borderlineAt' | 'likelyAt' | 'copiedAt' | 'minWords', number>>

export type User = {
  id: string
  handle: string
  name: string
  role: 'student' | 'instructor'
  createdAt: string
}

export type ServerSession = {
  id: string
  userId: string
  assignmentId: string | null
  title: string
  startedAt: string
  lastSeenAt: string
  submittedAt: string | null
  /** Hard stop for timed attempts (server-computed at creation). Null = untimed. */
  deadlineAt: string | null
  /** Data notice in force when the attempt began (see src/lib/dataNotice.ts).
   *  Optional: servers and rows that predate notices omit or null them. */
  noticeVersion?: number | null
  noticeMode?: 'acknowledged' | 'blind_protocol' | 'not_recorded' | null
  /** Which Ask AI wording the acknowledged notice showed. Null when unknown. */
  noticeVariant?: NoticeVariant | null
  /** The Ask AI setting when the attempt started (sessions.ai_condition).
   *  Null for attempts that predate it or have no assignment. */
  aiCondition?: AskAiSetting | null
}

/** Public quiz info behind an anonymous entry token. */
export type QuizInfo = {
  title: string
  instructions: string | null
  state: 'open' | 'locked_until' | 'closed' | 'unpublished'
  unlockAt: string | null
  lockAt: string | null
  timeLimitMin: number | null
  wordTarget: number | null
  blind: boolean
  /** False when the instructor turned Ask AI off for this quiz. */
  aiEnabled: boolean
  /** How much Ask AI helps when on (src/lib/aiLevel.ts). Optional: older servers omit it. */
  aiLevel?: AiLevel
  /** Null until the availability window opens. */
  questions: Array<{ prompt: string }> | null
}

export type ServerEvent = {
  id: number
  sessionId: string
  ts: number
  source: string
  delta: number
  /** Raw ProseMirror step JSON. On a 'history' event each step may also carry
   *  `historyDir: 'undo' | 'redo'` (recorders since that field; see stepsJson
   *  in useSessionRecorder). Step.fromJSON ignores it. */
  steps: unknown
  pastedTextLen?: number | null
  detectionScore?: number | null
  detectionPayload?: unknown
  /** Server clock when this event's batch arrived (ISO). Instructor reads
   *  only; absent in fixtures. Used to put chat on the device clock. */
  receivedAt?: string
}

export type SourceType =
  | 'url'
  | 'book'
  | 'paper'
  | 'ai_assistant'
  | 'conversation'
  | 'personal_notes'
  | 'self_work'
  | 'other'

/** How the student used a pasted source — the light-core reflective field. */
export type SourceUsage =
  | 'quoted'
  | 'paraphrased'
  | 'idea'
  | 'ai_edited'
  | 'ai_asis'
  | 'other'

export type Source = {
  id: string
  sessionId: string
  pasteTs: number | null
  sourceType: SourceType
  title: string | null
  authors: string | null
  url: string | null
  locator: string | null
  publishedAt: string | null
  note: string | null
  usage: SourceUsage | null
  accessedAt: string
  createdAt: string
}

export type SourceInput = {
  pasteTs?: number
  sourceType: SourceType
  title?: string
  authors?: string
  url?: string
  locator?: string
  publishedAt?: string
  note?: string
  usage?: SourceUsage
}

export type SubmissionDisclosure = {
  usedAI: boolean
  aiDetails?: string
  pastedExternal: boolean
  pasteDetails?: string
  selfOnly: boolean
  skipped: boolean
  answeredAt: string
}

export type SubmissionRecord = {
  id: string
  sessionId: string
  content: unknown
  plainText: string
  detectionScore: number | null
  detectionPayload: unknown
  disclosure: SubmissionDisclosure | null
  createdAt: string
}

/** Milliseconds until a refused request may be tried again, from Retry-After
 *  (seconds or an HTTP date) or RateLimit-Reset (seconds); undefined if the
 *  response says neither. */
export function retryAfterHeaderMs(headers: { get(name: string): string | null }, now = Date.now()): number | undefined {
  for (const name of ['Retry-After', 'RateLimit-Reset']) {
    const v = headers.get(name)?.trim()
    if (!v) continue
    if (/^\d+$/.test(v)) return Number(v) * 1000
    const at = name === 'Retry-After' ? Date.parse(v) : NaN
    if (Number.isFinite(at)) return Math.max(0, at - now)
  }
  return undefined
}

export async function http<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
    ...init,
  })
  if (!res.ok) {
    let detail: string
    let code: string | undefined
    try {
      const json = await res.json()
      detail = json.error ?? JSON.stringify(json)
      if (typeof json.code === 'string') code = json.code
    } catch {
      detail = await res.text().catch(() => '')
    }
    // The message keeps its "<status> <error>" shape (callers match on it);
    // status and the server's machine code ride along for callers that need
    // to tell causes apart (two different 409s, say).
    // A 429 says when to come back (Retry-After, or the RateLimit-Reset
    // seconds the server's limiter sends): callers can wait that long and
    // retry by themselves (serverAskedToWait in studentUx.ts).
    const retryAfterMs = res.status === 429 ? retryAfterHeaderMs(res.headers) : undefined
    throw Object.assign(new Error(`${res.status} ${detail}`), { status: res.status, code, retryAfterMs })
  }
  return res.json() as Promise<T>
}

export const api = {
  me: () =>
    http<{
      user: User | null
      admin?: boolean
      /** Whether /api/auth/admin-login (code sign-in) is enabled on this server.
       *  Optional: servers that predate the flag omit it. */
      codeSignIn?: boolean
      /** Whether the public demo (/api/demo) is mounted on this server
       *  (DEMO_ENABLED). Optional: older servers omit it. */
      demo?: boolean
      /** True only when the demo is on AND a finished example session is set
       *  (DEMO_SESSION_ID). Optional: older servers omit it. */
      demoExample?: boolean
      /** Address for the demo's "request a live demo" link (DEMO_CONTACT_EMAIL).
       *  Absent when the demo is off or the deployment sets none. */
      contactEmail?: string
      /** Whether Ask AI has an AI provider on this server. Optional: older
       *  servers omit it. */
      askAiAvailable?: boolean
    }>('/api/auth/me'),

  devLogin: async (handle: string, role: 'student' | 'instructor') => {
    // Use a redirect-back to /api/auth/me so the response is JSON, not HTML.
    const r = await fetch(
      `/api/auth/dev-login?handle=${encodeURIComponent(handle)}&role=${role}&redirect=/api/auth/me`,
      { credentials: 'include' },
    )
    if (!r.ok) throw new Error(`dev-login ${r.status}`)
    return (await r.json()) as { user: User | null }
  },

  logout: () =>
    http<{ ok: true }>('/api/auth/logout', { method: 'POST', body: JSON.stringify({}) }),

  createSession: (body: { title?: string; assignmentId?: string }) =>
    http<{ session: ServerSession }>('/api/sessions', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  /** Get (or create) this user's working session for an assignment. */
  sessionForAssignment: (assignmentId: string) =>
    http<{ session: ServerSession; created: boolean; attempt: number }>(
      `/api/sessions/assignment/${assignmentId}`,
      { method: 'POST', body: '{}' },
    ),

  /** Student home: published assignments + my attempts on each. */
  myAssignments: () =>
    http<{
      assignments: Array<{
        /** 'code': a coding assignment, opened through the course hand-off (GET /api/code/lms/open/:id). Absent from older servers. */
        kind?: 'writing' | 'code'
        id: string
        title: string
        instructions: string | null
        dueAt: string | null
        unlockAt: string | null
        lockAt: string | null
        aiEnabled: boolean
        aiLevel?: AiLevel
        state: 'open' | 'locked_until' | 'closed' | 'unpublished'
        attempts: Array<{
          sessionId: string
          attempt: number
          startedAt: string
          lastSeenAt: string
          submittedAt: string | null
        }>
      }>
    }>('/api/assignments/mine'),

  listMySessions: () => http<{ sessions: ServerSession[] }>('/api/sessions'),

  getSession: (id: string) => http<{ session: ServerSession }>(`/api/sessions/${id}`, { signal: timeoutSignal(15_000) }),

  // Per-user UI preferences (client-owned JSON blob)
  getPrefs: () => http<{ prefs: Record<string, unknown> }>('/api/prefs'),
  putPrefs: (prefs: Record<string, unknown>) =>
    http<{ ok: boolean }>('/api/prefs', { method: 'PUT', body: JSON.stringify({ prefs }) }),

  patchSession: (id: string, body: { title?: string }) =>
    http<{ session: ServerSession }>(`/api/sessions/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),

  postEvents: (
    sessionId: string,
    events: Array<{
      ts: number
      source: string
      delta: number
      steps: unknown[]
      pastedTextLen?: number
      /** Per-session idempotency key — makes retries safe (server dedupes). */
      clientSeq?: number
    }>,
  ) =>
    http<{
      ok: true
      ingested: number
      duplicates?: number
      ids: number[]
      /** clientSeq of each event the server stored with a placeholder in
       *  place of an image too large to keep (absent when none). */
      imagesNotStored?: number[]
      /** How many images those events lost in all (newer servers). */
      imagesNotStoredCount?: number
    }>(
      `/api/sessions/${sessionId}/events`,
      {
        method: 'POST',
        body: JSON.stringify({ events }),
        // Without a deadline, a socket stranded by a wifi roam leaves this
        // promise pending forever. The recorder sets a `flushing` guard before
        // awaiting, so that student's flusher would stay wedged for the rest of
        // the session while the buffer grew in memory — and the UI would go on
        // saying "Saved". Failing fast lets the next tick retry.
        signal: timeoutSignal(15_000),
      },
    ),

  postSource: (sessionId: string, body: SourceInput) =>
    http<{ source: Source }>(`/api/sessions/${sessionId}/sources`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  listSources: (sessionId: string) =>
    http<{ sources: Source[] }>(`/api/sessions/${sessionId}/sources`),

  deleteSource: (sessionId: string, sourceId: string) =>
    http<{ ok: true }>(`/api/sessions/${sessionId}/sources/${sourceId}`, {
      method: 'DELETE',
    }),

  /** The session's current document, replayed server-side (resume base). */
  getSessionDoc: (sessionId: string) =>
    http<{ content: unknown; plainText: string }>(`/api/sessions/${sessionId}/doc`, { signal: timeoutSignal(20_000) }),

  postSnapshot: (sessionId: string, ts: number, content: unknown) =>
    http<{ ok: true }>(`/api/sessions/${sessionId}/snapshots`, {
      method: 'POST',
      body: JSON.stringify({ ts, content }),
      // Same reasoning as postEvents: a hung socket must not park the
      // snapshotting guard for the rest of the session.
      signal: timeoutSignal(20_000),
    }),

  submit: (
    sessionId: string,
    body: {
      content: unknown
      plainText: string
      detection?: { score?: number; payload?: unknown }
      disclosure?: SubmissionDisclosure
    },
  ) =>
    http<{ submission: SubmissionRecord }>(`/api/sessions/${sessionId}/submit`, {
      signal: timeoutSignal(20_000),
      method: 'POST',
      body: JSON.stringify(body),
    }),


  // Anonymous quiz access (the pilot's entry path — token IS the grant)
  getQuiz: (token: string) =>
    http<{ quiz: QuizInfo; named: boolean; userName: string | null; resumable: boolean; serverNow: number }>(
      `/api/quiz/${encodeURIComponent(token)}`,
    ),
  enterQuiz: (token: string) =>
    http<{ ok: true; reused: boolean }>(`/api/quiz/${encodeURIComponent(token)}/enter`, {
      method: 'POST',
      body: '{}',
    }),
  leaveQuiz: (token: string) =>
    http<{ ok: true }>(`/api/quiz/${encodeURIComponent(token)}/leave`, { method: 'POST', body: '{}' }),
  /** noticeVersion: the data-notice version the name screen showed (omitted
   *  on a blind quiz, which shows none). noticeAi: which Ask AI wording that
   *  notice showed (noticeVariant in dataNotice.ts), sent only with a
   *  version. The server refuses the start with 409 `notice_outdated` when
   *  the quiz's Ask AI setting no longer matches it. */
  startQuiz: (token: string, name: string, noticeVersion?: number, noticeAi?: NoticeVariant) =>
    http<{ session: ServerSession; resumed: boolean; sealed: boolean; serverNow: number; questions?: Array<{ prompt: string }>; recoveryOnly?: boolean }>(
      `/api/quiz/${encodeURIComponent(token)}/start`,
      {
        method: 'POST',
        body: JSON.stringify(noticeVersion === undefined
          ? { name }
          : noticeAi === undefined ? { name, noticeVersion } : { name, noticeVersion, noticeAi }),
      },
    ),

  // Instructor
  instructorAssignments: () =>
    http<{
      assignments: Array<{
        id: string
        title: string
        students: number
        sessions: number
        submitted: number
        lastActivity: string | null
        canvasAssignmentId: number | null
        dueAt: string | null
        published: string | null
        /** Ask AI allowed for this assignment (instructor switch). */
        aiEnabled: boolean
        /** Ask AI level when on; fixed once any attempt exists. */
        aiLevel?: AiLevel
        /** 'quiz' for in-app timed quizzes, 'code' for coding assignments; null/'assignment' otherwise. */
        mode: 'assignment' | 'quiz' | 'code' | null
        /** Anonymous student entry token: the link is /q/<token> for a quiz, /c/<token> for a coding assignment. */
        entryToken: string | null
        unlockAt: string | null
        lockAt: string | null
        timeLimitMin: number | null
        /** Roster size from Canvas (null when API unavailable). */
        enrolled: number | null
        inProgress: number
        notStarted: number | null
        /** False for a course's TAs: they can read everything but change nothing. */
        canEdit?: boolean
      }>
      /** false when sync cannot work for this user (no Canvas on the host, or
       *  no Canvas course they teach yet) — the sync button is hidden */
      canvasConfigured?: boolean
    }>('/api/instructor/assignments'),

  instructorSessions: (assignmentId?: string) =>
    http<{
      sessions: Array<{
        id: string
        title: string
        startedAt: string
        lastSeenAt: string
        submittedAt: string | null
        userHandle: string
        userName: string
        eventCount: number
        pasteCount: number
        /** Timed attempts: edits (attention events excluded) the client
         *  stamped after the deadline (+2 min). */
        lateEvents: number
        /** Timed attempts: events of any kind that reached the server after
         *  the deadline (+2 min). */
        lateArrivals: number
        /** Timed attempts: edits both stamped and received after the
         *  deadline (+2 min); sets the late chip's tone. Absent from an older
         *  server. */
        lateStampedArrived?: number
        detectionScore: number | null
        /** Sealed by the deadline sweeper rather than the student. */
        autoSubmitted: boolean | null
        /** With autoSubmitted: the seal was forced from a replay that skipped
         *  steps (see isIncompleteAutoSeal). Optional: older servers omit it. */
        replayMismatch?: boolean | null
        categoryWords: Record<string, number> | null
        categoryChars: Record<string, number> | null
        attempt: number
        attemptCount: number
        /** Other quiz-link identities in this quiz that typed the same name
         *  (server/lib/sameName.ts). Optional: older servers omit it. */
        sameName?: { others: number; otherStartedAt: string[] } | null
        /** Timed attempts only (null = untimed). */
        deadlineAt?: string | null
        /** The assignment's close time (ISO), or null. With LATE_WRITE_GRACE_MS
         *  (src/lib/instructorUi.ts) it tells a closed, never-submitted draft
         *  from live work. Optional: older servers omit it. */
        assignmentLockAt?: string | null
        /** A timed attempt handed in at its time limit by the quiz page (not
         *  the sweeper): derived by the server at read time. A Submit pressed
         *  in the last few seconds reads the same. Optional. */
        timeUp?: boolean
      }>
      /** The assignment's integrity-policy overrides, when scoped to one assignment. */
      policy: PolicyOverrides | null
    }>(`/api/instructor/sessions${assignmentId ? `?assignmentId=${encodeURIComponent(assignmentId)}` : ''}`),

  instructorSessionDetail: (id: string) =>
    http<{
      session: ServerSession
      user: { handle: string; name: string }
      events: ServerEvent[]
      snapshots: Array<{ id: string; ts: number; content: unknown }>
      /** How many snapshots are stored for the attempt. `snapshots` leaves
       *  out identical idle copies, so it can be fewer. Optional: older
       *  servers omit it. */
      snapshotsStored?: number
      /** Null while the attempt is in progress. autoSubmitted: sealed by the
       *  deadline sweeper because the student never pressed Submit. */
      submission: (SubmissionRecord & { autoSubmitted?: boolean; replayMismatch?: boolean | null }) | null
      /** The assignment's close time (ISO), or null. Pass it to attemptStatus
       *  with the session. Optional: older servers omit it. */
      assignmentLockAt?: string | null
      /** Handed in at the time limit by the quiz page (see the list row's
       *  timeUp). Pass it to attemptStatus with the session. Optional. */
      timeUp?: boolean
      sources: Source[]
      /** a timed quiz's prompts (null for assignments) — excluded from attribution */
      quizQuestions?: Array<{ prompt: string }> | null
      /** False when Ask AI is off for this assignment NOW (the switch is live,
       *  so it may have been on while this attempt was written). */
      aiEnabled?: boolean
      /** The assignment's Ask AI level, fixed once any attempt exists. */
      aiLevel?: AiLevel
      /** False for read-only viewers (a course's TAs, the public demo): they
       *  may read the report but not delete the attempt. */
      canEdit?: boolean
      chatMessages: Array<{
        id: string
        sessionId: string
        role: 'user' | 'assistant'
        content: string
        createdAt: string
        /** Level this message ran under; null = saved before levels existed. */
        aiLevel?: AiLevel | null
      }>
      attempts: Array<{
        sessionId: string
        attempt: number
        startedAt: string
        submittedAt: string | null
      }>
      policy: PolicyOverrides | null
    }>(`/api/instructor/sessions/${id}`),

  instructorCohort: (id: string) => http<CohortStats>(`/api/instructor/sessions/${id}/cohort`),

  /** Set (or clear, with {}) an assignment's integrity policy overrides. */
  setAssignmentPolicy: (assignmentId: string, policy: PolicyOverrides) =>
    http<{ ok: true; policy: PolicyOverrides | null }>(
      `/api/instructor/assignments/${assignmentId}/policy`,
      { method: 'PUT', body: JSON.stringify(policy) },
    ),


  /** Create an in-app assignment/quiz (no Canvas). Returns the entry token. */
  createAssignment: (body: {
    title: string
    instructions?: string | null
    mode?: 'assignment' | 'quiz' | null
    questions?: Array<{ prompt: string }> | null
    timeLimitMin?: number | null
    wordTarget?: number | null
    blind?: boolean
    aiEnabled?: boolean
    aiLevel?: AiLevel
    published?: boolean
    unlockAt?: string | null
    lockAt?: string | null
    dueAt?: string | null
  }) =>
    http<{ assignment: InstructorAssignment }>('/api/instructor/assignments', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  patchAssignment: (id: string, body: Record<string, unknown>) =>
    http<{ assignment: InstructorAssignment }>(`/api/instructor/assignments/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),

  rotateAssignmentToken: (id: string) =>
    http<{ assignment: InstructorAssignment }>(`/api/instructor/assignments/${id}/rotate-token`, {
      method: 'POST',
      body: '{}',
    }),

  canvasSync: (courseId?: number) =>
    http<{ courses: number; failed: number; synced: number; created: number }>('/api/instructor/canvas-sync', {
      method: 'POST',
      body: JSON.stringify(courseId ? { courseId } : {}),
    }),

  instructorVersus: (id: string) =>
    http<{
      mine: CategoryMetricsRow[]
      class: Array<{
        category: string
        n: number
        words_p25: number
        words_p50: number
        words_p75: number
        pct_p25: number
        pct_p50: number
        pct_p75: number
        del_p25: number
        del_p50: number
        del_p75: number
        /** How many of the n rows were computed by an older provenance engine
         *  and not yet recomputed. Optional: older servers omit it. */
        older_engine?: number
      }> | null
      /** This student across their other assignments, oldest first. Null when
       *  it could not be loaded (the class comparison still works). */
      history: import('./studentHistory').StudentHistory | null
    }>(`/api/instructor/sessions/${id}/versus`),
  // ── Instructor accounts (admin only) ─────────────────────────────────
  instructorAccounts: () => http<{ accounts: InstructorAccount[] }>('/api/instructor/accounts'),
  createInstructorAccount: (body: { name: string; email?: string }) =>
    http<{ account: InstructorAccount; code: string }>('/api/instructor/accounts', { method: 'POST', body: JSON.stringify(body) }),
  reissueInstructorCode: (id: string) =>
    http<{ ok: true; code: string }>(`/api/instructor/accounts/${id}/reissue`, { method: 'POST', body: JSON.stringify({}) }),
  revokeInstructorCode: (id: string) =>
    http<{ ok: true; revoked: number }>(`/api/instructor/accounts/${id}/revoke`, { method: 'POST', body: JSON.stringify({}) }),

}

/** The assignments table row as returned by the instructor CRUD routes. */
export type InstructorAssignment = {
  id: string
  title: string
  instructions: string | null
  mode: 'assignment' | 'quiz' | null
  questions: Array<{ prompt: string }> | null
  timeLimitMin: number | null
  wordTarget: number | null
  blind: boolean
  aiEnabled: boolean
  aiLevel?: AiLevel
  entryToken: string | null
  published: string | null
  unlockAt: string | null
  lockAt: string | null
  dueAt: string | null
}

/** Per-category aggregate row (server-computed by the provenance engine). */
export type CategoryMetricsRow = {
  sessionId: string
  assignmentId: string | null
  userId: string | null
  category: string
  chars: number
  words: number
  sentences: number
  deletedChars: number
  pct: number
  updatedAt: string
  /** CATEGORY_METRICS_VERSION of the engine that computed the row; lower
   *  than the current version means an older engine. Optional: older
   *  servers omit it. */
  engineVersion?: number
}

/** One metric's value for this student vs the class distribution (median + IQR). */
export type CohortMetric = { you: number; p25: number; p50: number; p75: number }
export type CohortStats =
  | { available: false; reason: string; n?: number }
  | {
      available: true
      n: number
      metrics: { activeMs: CohortMetric; typedWords: CohortMetric; pastePct: CohortMetric }
    }

export type InstructorAccount = {
  id: string
  name: string
  email: string | null
  handle: string
  createdAt: string
  /** has at least one un-revoked sign-in code */
  active: boolean
  lastUsedAt: string | null
  assignments: number
}
