/**
 * The attempt endpoints the workspace calls (server/routes/code.ts). Every
 * call answers with the HTTP status and the parsed body, or rejects when the
 * request did not complete (network down, timed out); callers decide.
 */
import type { FileMap } from '../../../src/lib/code/protocol'
import type { IngestBody, IngestReply, RecorderTransport } from '../../../src/lib/code/recorder'

export type Reply<T> = { status: number; body: (T & { error?: string; code?: string }) | null }

export type AttemptInfo = {
  attempt: { id: string; startedAt: string; submittedAt: string | null; deadlineAt: string | null; lastSeq: number }
  assignment: { title: string; instructions: string | null; lockAt: string | null; token: string | null }
  config: {
    language: 'python' | 'javascript' | 'typescript'
    entry: string
    tests: Array<{ name: string; stdin: string; expected: string }>
    settings: { runSeconds?: number; reflection?: boolean }
  }
  studentName: string
  /** The identity is a name typed on the link (see GET /api/code/attempts/:id). */
  linkIdentity?: boolean
  files: FileMap
  serverNow: number
}

export type ClaimReply = { writer: string; files: FileMap; lastSeq: number; continues: boolean; serverNow: number }

/** Requests that take longer than this are abandoned and treated as not delivered.
 *  Every endpoint used here is safe to repeat (events answer `gap` for what they already hold). */
const TIMEOUT_MS = 25_000

async function call<T>(path: string, body?: unknown, opts: { keepalive?: boolean } = {}): Promise<Reply<T>> {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS)
  try {
    const json = body === undefined ? undefined : JSON.stringify(body)
    const res = await fetch(path, {
      method: body === undefined ? 'GET' : 'POST',
      credentials: 'same-origin',
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: json,
      cache: 'no-store',
      signal: ctl.signal,
      // A request still in flight when the page goes away is completed by the browser, but only small ones.
      keepalive: !!opts.keepalive && (json?.length ?? 0) < 60_000,
    })
    const parsed = (await res.json().catch(() => null)) as Reply<T>['body']
    return { status: res.status, body: parsed }
  } finally {
    clearTimeout(timer)
  }
}

export function attemptApi(attemptId: string) {
  const base = `/api/code/attempts/${encodeURIComponent(attemptId)}`
  return {
    info: () => call<AttemptInfo>(base),
    claim: (previous: string | null) => call<ClaimReply>(`${base}/claim`, { previous }),
    /** The open workspace's heartbeat (deletion guard only; it changes nothing in the record). */
    open: (writer: string) => call<{ ok: boolean }>(`${base}/open`, { writer }),
    /** `auto`: the countdown reached zero (the server checks that against its own clock). */
    submit: (writer: string, lastSeq: number, reflection: string, auto = false) =>
      call<{ submitted: boolean; already: boolean; auto?: boolean; lastSeq?: number; serverNow?: number; endsAt?: string | null }>(`${base}/submit`, { writer, lastSeq, reflection, ...(auto ? { auto: true } : {}) }),
    record: () => call<{ events: Array<Record<string, unknown>> }>(`${base}/record`),
    /** The Recorder's transport. `hiding()` says whether the page is going away (send with keepalive).
     *  `onRunsNotKept`: the server accepted the request but did not keep some run outputs
     *  (`runsNotKept`), with why for each: 'limit' (the attempt's output budget is spent),
     *  'invalid' or 'error'. Recording carries on. */
    transport(hiding: () => boolean, onRunsNotKept?: (reasons: string[]) => void): RecorderTransport {
      return {
        send: async (body: IngestBody) => {
          const reply = (await call<IngestReply['body'] & { runsNotKept?: unknown }>(`${base}/events`, body, { keepalive: hiding() })) as IngestReply & { body: { runsNotKept?: unknown } | null }
          const notKept = reply.status === 200 && Array.isArray(reply.body?.runsNotKept)
            ? (reply.body!.runsNotKept as unknown[]).flatMap((x) => (x && typeof (x as { runId?: unknown }).runId === 'string' ? [String((x as { reason?: unknown }).reason ?? 'limit')] : []))
            : []
          if (notKept.length) onRunsNotKept?.(notKept)
          return reply
        },
      }
    },
  }
}

/** "Sign out of this browser" on a shared computer: the browser gets a fresh, nameless identity
 *  (POST /api/code/entry/:token/leave), so the next person neither sees this student's name nor
 *  opens their record. Closing the window does not do this: the identity is a lasting cookie. */
export const leaveBrowser = (token: string) => call<{ ok: boolean }>(`/api/code/entry/${encodeURIComponent(token)}/leave`, {})

export type AttemptApi = ReturnType<typeof attemptApi>
