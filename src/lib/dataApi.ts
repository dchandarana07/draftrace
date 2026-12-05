/**
 * Client calls for the data notice and the staff delete controls. Kept apart
 * from api.ts so the notice/retention feature stays in one place.
 */
import { http } from './api'

export const dataApi = {
  /** The current notice version and what THIS identity last acknowledged. */
  notice: () =>
    http<{ version: number; acknowledgedVersion: number | null; acknowledgedAt: string | null }>('/api/notice'),

  /** Record, on the server and for this identity, that the notice was read. */
  acknowledgeNotice: (version: number) =>
    http<{ ok: true; version: number }>('/api/notice/ack', { method: 'POST', body: JSON.stringify({ version }) }),

  /** Permanently delete one attempt (instructor of the assignment, or admin). */
  deleteAttempt: (sessionId: string) =>
    http<{ ok: true; sessions: number; users: number }>(`/api/instructor/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' }),

  /** Permanently delete every attempt on an assignment; the assignment stays. */
  deleteAssignmentData: (assignmentId: string) =>
    http<{ ok: true; sessions: number; users: number }>(`/api/instructor/assignments/${encodeURIComponent(assignmentId)}/data`, { method: 'DELETE' }),
}

/** "409 Some message" (api.ts error format) → "Some message". */
export function plainError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err)
  const text = msg.replace(/^\d{3}\s*/, '').trim()
  if (/^(Failed to fetch|NetworkError|Load failed)/i.test(text)) return 'Could not reach the server. Check your connection and try again.'
  return text || 'Something went wrong. Please try again.'
}
