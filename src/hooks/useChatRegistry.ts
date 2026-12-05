import { useEffect } from 'react'
import { clearAiMessages, loadAiTranscript } from '../lib/aiSourceRegistry'

/**
 * Load this session's saved Ask AI transcript into the paste registry for as
 * long as the page shows the session, whether or not the Ask AI panel is
 * open. The chat hook (useChat) only runs inside the panel, and the panel
 * renders nothing while closed, so without this a student who reloads and
 * pastes an answer they copied earlier is recorded as making an external
 * paste. Answers that arrive later in this page are registered by useChat.
 *
 * The registry is cleared first, so a new session (another identity in the
 * same tab) never inherits the previous one's answers. A failed load is
 * retried a few times (a network blip at reload is common on campus Wi-Fi);
 * a refusal (4xx) is not. The writing page (Student.tsx) and the quiz both
 * use this hook, so they load the same way.
 */
export function useAiAnswerRegistry(sessionId: string | null | undefined): void {
  useEffect(() => {
    clearAiMessages()
    if (!sessionId) return
    const ctrl = new AbortController()
    void loadAiTranscript(sessionId, { signal: ctrl.signal })
    return () => ctrl.abort()
  }, [sessionId])
}
