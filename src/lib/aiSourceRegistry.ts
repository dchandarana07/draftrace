/**
 * Registry of this session's Ask-AI assistant messages, so a paste whose text
 * came from the in-app AI classifies as `ai` (Internal AI, yellow) instead of
 * an external paste (red). The sanctioned channel must never look like the
 * covert one — that asymmetry is the "promote good AI" mechanism.
 *
 * Two capture paths feed the same outcome:
 *  1. The explicit "Insert" button on an AI message dispatches a transaction
 *     tagged `aiInsert` (recorder classifies directly — this registry not needed).
 *  2. The student copies from the chat panel and pastes manually — the recorder
 *     asks this registry whether the pasted text matches any assistant message.
 *
 * Matching is whitespace-normalized containment with a minimum length, against
 * the WHOLE session's assistant transcript (rehydrated from the server on
 * load), not a short time window — a student may paste an answer minutes later.
 *
 * An answer that repeats text from the student's own question still counts
 * here: the recorder classifies exactly as it did before that check existed,
 * so an honest student who copies an answer quoting their own sentence is
 * never recorded as an outside paste. The instructor report annotates such
 * inserts instead (interactionAlign AiInsertLink.echoesQuestion), without
 * changing their category.
 */

import { containedInAnswer, normalizeAiText as normalize } from './aiTextMatch'

let normalized: string[] = []

/** Register a completed assistant message (live stream). */
export function registerAiMessage(text: string): void {
  const t = text.trim()
  if (!t) return
  normalized.push(normalize(t))
}

/** Register a saved transcript (GET /api/chat/:sid): its assistant messages. */
export function registerAiTranscript(messages: ReadonlyArray<{ role: string; content: string }>): void {
  for (const m of messages) {
    if (m?.role === 'assistant' && typeof m.content === 'string') registerAiMessage(m.content)
  }
}

/** Clear on session/doc switch so one doc's AI text can't whitewash another's pastes. */
export function clearAiMessages(): void {
  normalized = []
}

/** Does this pasted text come from (a part of) an assistant message? */
export function matchesAiMessage(pasted: string): boolean {
  const p = normalize(pasted)
  // One rule, shared with the report's insert-to-answer link (aiTextMatch).
  return normalized.some((m) => containedInAnswer(p, m))
}

/** Waits before each retry of a failed transcript load. */
export const AI_TRANSCRIPT_RETRY_MS = [2_000, 5_000, 10_000, 20_000]
/** One load may take this long before it counts as failed and is retried:
 *  a stalled request would otherwise never end. */
export const AI_TRANSCRIPT_TIMEOUT_MS = 10_000

/**
 * Load the session's saved transcript into the registry, retrying a failed
 * load a few times (a network blip at reload is common on campus Wi-Fi). A
 * refusal (a 4xx other than 429) is not retried. Resolves true once loaded.
 * `isCancelled` / `signal` stop it (a doc switch): registering after that
 * would poison the NEW doc's registry with THIS doc's AI text.
 */
export async function loadAiTranscript(
  sessionId: string,
  { isCancelled = () => false, signal }: { isCancelled?: () => boolean; signal?: AbortSignal } = {},
): Promise<boolean> {
  const stopped = () => isCancelled() || !!signal?.aborted
  for (let attempt = 0; ; attempt++) {
    if (stopped()) return false
    let retry = false
    const ctrl = new AbortController()
    const onAbort = () => ctrl.abort()
    signal?.addEventListener('abort', onAbort, { once: true })
    const timeout = setTimeout(() => ctrl.abort(), AI_TRANSCRIPT_TIMEOUT_MS)
    try {
      const res = await fetch(`/api/chat/${sessionId}`, { credentials: 'include', signal: ctrl.signal })
      if (stopped()) return false
      if (res.ok) {
        const json = (await res.json()) as { messages?: Array<{ role: string; content: string }> }
        if (stopped()) return false
        registerAiTranscript(Array.isArray(json?.messages) ? json.messages : [])
        return true
      }
      retry = res.status >= 500 || res.status === 429
    } catch {
      retry = !stopped()
    } finally {
      clearTimeout(timeout)
      signal?.removeEventListener('abort', onAbort)
    }
    if (!retry || attempt >= AI_TRANSCRIPT_RETRY_MS.length) return false
    const wait = AI_TRANSCRIPT_RETRY_MS[attempt]
    await new Promise<void>((resolve) => {
      const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve() }
      const timer = setTimeout(done, wait)
      signal?.addEventListener('abort', done, { once: true })
    })
  }
}
