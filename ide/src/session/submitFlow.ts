/**
 * The workspace's submit, request by request, against the clock: DOM-free, so every state of it
 * can be tested without a browser (test/codeWorkspaceSession.test.ts). session.ts runs it and
 * shows what each end means.
 *
 * One submit is under way at a time. When the time limit passes while the student's own submit
 * is still waiting for its answer, no automatic submit is started beside it: this loop waits for
 * that answer and acts on it. Sealed: done, as the student's submit. Refused or not answered:
 * from then on this loop is the automatic submit (the countdown has reached zero), and it keeps
 * trying until the server takes it or says time is over.
 *
 * The server judges each request at its own arrival (server/routes/code.ts submit), and handles
 * copies of one attempt in the order they came: a copy this page gave up on (the 25 s timeout)
 * that still waits at the server seals first if it can, and a later one is answered `already`.
 */

/** A submit request's answer: its status and body, or null when it did not complete. */
export type SubmitAnswer = {
  status: number
  body: { code?: string; error?: string; already?: boolean; auto?: boolean; serverNow?: number; endsAt?: string | null } | null
} | null

export type SubmitEnd =
  /** The recorder stopped while sending (another tab took over, the attempt was sealed or closed). */
  | { kind: 'stopped' }
  /** Sealed by this request (`already`: by an earlier one); `auto`: the request that was answered was the automatic one. */
  | { kind: 'sealed'; already: boolean; auto: boolean; /** The seal that stands was automatic: this request's own, or, when `already`, as the server says. */ sealedAuto: boolean }
  /** The attempt was sealed before this submit could be. */
  | { kind: 'sealed-before' }
  /** The automatic submit, refused: the server's clock says time is not up. */
  | { kind: 'not-due'; serverNow?: number; endsAt?: string | null }
  | { kind: 'superseded' }
  | { kind: 'signed-out' }
  /** Staff deleted the attempt: nothing can be submitted, and nothing is retried. */
  | { kind: 'deleted' }
  /** Time is over even with the grace: the server seals what it holds by itself. */
  | { kind: 'closed' }
  /** The student's own submit, not taken, before the time limit: the student decides what next. */
  | { kind: 'not-submitted'; why: string }

export interface SubmitSteps {
  /** Sends everything recorded so far; true once the server has it all. */
  flush(): Promise<boolean>
  /** True once the recorder has stopped for good. */
  stopped(): boolean
  /** One submit request (`auto`: the automatic one). Never rejects: null when it did not complete. */
  send(auto: boolean): Promise<SubmitAnswer>
  /** True once the workspace's countdown has reached zero (timeUp). */
  timeIsUp(): boolean
  /** The student's submit has become the automatic one (time ran out while it was under way). */
  becameAuto?(): void
  /** Before the automatic submit tries again: says why, and waits. */
  retryLater(why: string, attempt: number): Promise<void>
}

/** Runs one submit to its end. `auto`: started by the countdown itself. */
export async function runSubmit(auto: boolean, steps: SubmitSteps): Promise<SubmitEnd> {
  for (let attempt = 0; ; attempt++) {
    const flushed = await steps.flush()
    if (steps.stopped()) return { kind: 'stopped' }
    const reply = flushed ? await steps.send(auto) : null
    const code = reply?.body?.code
    if (reply?.status === 200) {
      const already = reply.body?.already === true
      return { kind: 'sealed', already, auto, sealedAuto: already ? reply.body?.auto === true : auto }
    }
    if (reply?.status === 409 && code === 'not_due') return { kind: 'not-due', serverNow: reply.body?.serverNow, endsAt: reply.body?.endsAt }
    if (reply?.status === 409 && code === 'sealed') return { kind: 'sealed-before' }
    if (reply?.status === 409 && code === 'writer_superseded') return { kind: 'superseded' }
    if (reply?.status === 410 && code === 'deleted') return { kind: 'deleted' }
    if (reply?.status === 401) return { kind: 'signed-out' }
    if (reply?.status === 403) return { kind: 'closed' }
    // Refused (work still on its way: `unsent`), not reached, or the server could not take it now.
    // Time ran out while the student's submit was under way: from now on it is the automatic one.
    if (!auto && steps.timeIsUp()) {
      auto = true
      steps.becameAuto?.()
    }
    if (reply?.status === 409 && code === 'unsent') continue
    const why = reply ? (reply.body?.error ?? `The server answered ${reply.status}.`) : 'Can’t reach the server.'
    if (!auto) return { kind: 'not-submitted', why }
    await steps.retryLater(why, attempt)
  }
}

/**
 * Whether an automatic submit at the time limit sent a reflection, so the Submitted screen
 * may say so: only when one was asked for and the student had written some of it. (An
 * empty draft is sent as nothing, and the server keeps no reflection then.)
 */
export function sentReflection(end: { auto: boolean; already: boolean }, asked: boolean, draft: string): boolean {
  return end.auto && !end.already && asked && draft.trim() !== ''
}
