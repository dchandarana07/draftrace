/**
 * Fetch helpers for the coding-assignment pages. Same conventions as
 * src/lib/api.ts (cookie credentials, JSON, the server's own error text),
 * but self-contained so these pages do not touch the shared module.
 */
import type {
  AttemptRecord,
  CodeAssignmentInput,
  CodeAssignmentRow,
  CodeConfigRow,
  RosterResponse,
  SetupInfo,
} from './types'

export class CodeApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message)
  }
}

async function call<T>(path: string, init?: { method?: string; body?: unknown }): Promise<T> {
  const res = await fetch(path, {
    method: init?.method ?? (init?.body === undefined ? 'GET' : 'POST'),
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: init?.body === undefined ? undefined : JSON.stringify(init.body),
  })
  const json = (await res.json().catch(() => null)) as (T & { error?: string; code?: string }) | null
  if (!res.ok || !json) {
    throw new CodeApiError(json?.error ?? `Request failed (${res.status})`, res.status, json?.code)
  }
  return json
}

const id = (s: string) => encodeURIComponent(s)

export const codeApi = {
  /** The whole record of one attempt, for its student or the owning instructor. */
  attemptRecord: (attemptId: string) => call<AttemptRecord>(`/api/code/attempts/${id(attemptId)}/record`),

  /** One row per attempt at an assignment. */
  roster: (assignmentId: string) => call<RosterResponse>(`/api/code/assignments/${id(assignmentId)}/attempts`),

  /** Config including hidden tests, plus how many attempts exist. */
  assignment: (assignmentId: string) =>
    call<{ assignment: CodeAssignmentRow; config: CodeConfigRow; attempts: number; canEdit?: boolean; lmsLinked?: boolean }>(`/api/code/assignments/${id(assignmentId)}`),

  /** Coding assignments the caller can read (the instructor home's list, coding ones only). */
  codeAssignments: async () =>
    (await call<{ assignments: Array<{ id: string; title: string; mode: string | null }> }>('/api/instructor/assignments')).assignments
      .filter((a) => a.mode === 'code')
      .map(({ id, title }) => ({ id, title })),

  /** Whether a course's assignment (tied to Canvas) can become a coding assignment. */
  setupInfo: (assignmentId: string) => call<SetupInfo>(`/api/code/assignments/${id(assignmentId)}/setup`),

  /** Keep a course's assignment a writing one: a launch marked for code then opens it as writing. */
  keepWriting: (assignmentId: string) =>
    call<{ assignment: { id: string; mode: string | null } }>(`/api/code/assignments/${id(assignmentId)}/keep-writing`, { method: 'POST', body: {} }),

  /** Make a course's assignment a coding assignment, in place. */
  setupAssignment: (assignmentId: string, body: CodeAssignmentInput) =>
    call<{ assignment: CodeAssignmentRow; config: CodeConfigRow }>(`/api/code/assignments/${id(assignmentId)}/setup`, { body }),

  createAssignment: (body: CodeAssignmentInput) =>
    call<{ assignment: CodeAssignmentRow; config: CodeConfigRow }>('/api/code/assignments', { body }),

  /** Permanently delete one coding attempt (an instructor of the assignment, or the admin).
   *  409 `session_active` while the student may still be working in it. */
  deleteAttempt: (attemptId: string) =>
    call<{ ok: true; sessions: number; attempts: number; users: number }>(`/api/instructor/code-attempts/${id(attemptId)}`, { method: 'DELETE' }),

  /** Permanently delete every attempt on an assignment; the assignment and its setup stay. */
  deleteAssignmentData: (assignmentId: string) =>
    call<{ ok: true; sessions: number; attempts: number; users: number }>(`/api/instructor/assignments/${id(assignmentId)}/data`, { method: 'DELETE' }),

  /** 409 `attempts_exist` when language, starter, Run file or time limit change after a start. */
  updateAssignment: (assignmentId: string, body: CodeAssignmentInput) =>
    call<{ assignment: CodeAssignmentRow; config: CodeConfigRow }>(`/api/code/assignments/${id(assignmentId)}`, {
      method: 'PATCH',
      body,
    }),
}

/** The link students open to start (src/pages/CodeEntry.tsx). */
export const codeEntryLink = (token: string, origin = window.location.origin) => `${origin}/c/${token}`
