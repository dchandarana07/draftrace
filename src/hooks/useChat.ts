import { useCallback, useEffect, useRef, useState } from 'react'
import { uid } from '../lib/uid'
import { registerAiMessage, registerAiTranscript } from '../lib/aiSourceRegistry'
import type { AiLevel } from '../lib/aiLevel'

export type ChatMessage = {
  id: string
  role: 'user' | 'assistant'
  content: string
}

/** What the server enforces for this session's Ask AI (GET /api/chat/:sid):
 *  the assignment's switch and level, and whether this deployment has an
 *  assistant at all. Preferred over the page's assignment list, which can
 *  fail to load and would then show Coach wording by default. */
export type AskAiStatus = { enabled: boolean; level: AiLevel; available: boolean }

/** The draft is shared up to 8,000 characters (server/lib/askAiPrompt.ts,
 *  MAX_DOC_CHARS). One more is sent so the server can tell the assistant
 *  that the draft was longer than what it sees. */
const DOC_CHARS_SENT = 8_001

type Options = {
  /** Plain text of the current document — re-read on every send */
  getDocContent: () => string
  /** The server session this conversation belongs to (persisted transcript). */
  sessionId: string | null
}

export function useChat({ getDocContent, sessionId }: Options) {
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [isStreaming, setIsStreaming] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** The server's code for the last refusal (`ai_disabled`, `ai_not_configured`, …). */
  const [errorCode, setErrorCode] = useState<string | null>(null)
  const [status, setStatus] = useState<AskAiStatus | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const generation = useRef(0)
  const hydration = useRef<Promise<boolean>>(Promise.resolve(true))
  const currentSession = useRef(sessionId)
  currentSession.current = sessionId
  /** The history load settled false: the next send loads it again first. */
  const hydrationFailed = useRef(false)
  const historyAbort = useRef<AbortController | null>(null)

  /** Load the saved transcript for `sid`. Only the load started last for the
   *  current session may apply its result or report an error. */
  const loadHistory = (sid: string): Promise<boolean> => {
    historyAbort.current?.abort()
    const ctrl = new AbortController()
    historyAbort.current = ctrl
    hydrationFailed.current = false
    const timeout = setTimeout(() => ctrl.abort(), 10_000)
    const mine = () => historyAbort.current === ctrl && currentSession.current === sid
    return (async () => {
      try {
        const res = await fetch(`/api/chat/${sid}`, { credentials: 'include', signal: ctrl.signal })
        if (!res.ok) throw new Error('Chat history could not be loaded.')
        const json = (await res.json()) as {
          messages: Array<{ id: string; role: 'user' | 'assistant'; content: string }>
          ai?: AskAiStatus
        }
        if (!mine() || ctrl.signal.aborted) return false
        registerAiTranscript(json.messages)
        setMessages(json.messages.map((m) => ({ id: m.id, role: m.role, content: m.content })))
        if (json.ai && typeof json.ai === 'object') setStatus(json.ai)
        setError(null)
        setErrorCode(null)
        return true
      } catch {
        // Cleanup and a newer load abort this one; only the current load may
        // report an error. Its own timeout is actionable and must not be hidden.
        if (mine()) {
          hydrationFailed.current = true
          setError(ctrl.signal.aborted
            ? 'Chat history timed out. Send a question to try again.'
            : 'Chat history could not be loaded. Send a question to try again.')
          setErrorCode('history_unavailable')
        }
        return false
      } finally { clearTimeout(timeout) }
    })()
  }

  // Rehydrate the persisted transcript on session switch — and feed it into
  // the AI registry so copy-pasting an older answer still classifies as
  // Internal AI after a reload.
  useEffect(() => {
    ++generation.current
    abortRef.current?.abort()
    abortRef.current = null
    setIsStreaming(false)
    setMessages([])
    setError(null)
    setErrorCode(null)
    setStatus(null)
    hydrationFailed.current = false
    if (!sessionId) { hydration.current = Promise.resolve(true); return }
    hydration.current = loadHistory(sessionId)
    return () => {
      ++generation.current
      historyAbort.current?.abort()
      historyAbort.current = null
      abortRef.current?.abort()
      abortRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId])

  /** Hide the messages in the panel. The transcript stays saved (the
   *  instructor sees it, and the assistant still reads the last few turns). */
  const reset = useCallback(() => {
    ++generation.current
    abortRef.current?.abort()
    abortRef.current = null
    setMessages([])
    setError(null)
    setErrorCode(null)
    setIsStreaming(false)
  }, [])

  const stop = useCallback(() => {
    ++generation.current
    abortRef.current?.abort()
    abortRef.current = null
    setIsStreaming(false)
  }, [])

  /**
   * Send a question. Resolves true when the question was sent (it is then in
   * the panel's transcript, answered or not), false when it was not sent at
   * all: the caller keeps the student's text so nothing typed is lost.
   */
  const send = useCallback(
    async (input: string): Promise<boolean> => {
      const trimmed = input.trim()
      if (!trimmed || isStreaming || abortRef.current || !sessionId) return false
      if (trimmed.length > 20_000) { setError('Please keep your question to at most 20,000 characters.'); setErrorCode('too_long'); return false }
      // The earlier history load failed: try it once more now, rather than
      // refusing every question until the panel is reopened.
      if (hydrationFailed.current && currentSession.current === sessionId) {
        setError(null)
        setErrorCode(null)
        hydration.current = loadHistory(sessionId)
      }
      // Initial hydration is abortable and limited to ten seconds. Waiting
      // prevents its snapshot from replacing a newly sent local turn.
      const hydrationVersion = generation.current
      if (!await hydration.current) return false
      if (generation.current !== hydrationVersion || currentSession.current !== sessionId || abortRef.current) return false

      const userMsg: ChatMessage = {
        id: uid(),
        role: 'user',
        content: trimmed,
      }
      const assistantMsg: ChatMessage = {
        id: uid(),
        role: 'assistant',
        content: '',
      }

      // The server builds history from its transcript. Send only this new turn.

      setMessages((prev) => [...prev, userMsg, assistantMsg])
      setError(null)
      setErrorCode(null)
      setIsStreaming(true)

      const controller = new AbortController()
      const version = ++generation.current
      const ownsRequest = () => generation.current === version && currentSession.current === sessionId
      const isCurrent = () => ownsRequest() && !controller.signal.aborted
      abortRef.current = controller

      try {
        const res = await fetch('/api/chat', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sessionId,
            messages: [{ role: userMsg.role, content: userMsg.content }],
            docContent: getDocContent().slice(0, DOC_CHARS_SENT),
          }),
          signal: controller.signal,
        })

        if (!isCurrent()) { await res.body?.cancel(); return true }
        if (!res.ok || !res.body) {
          let detail = ''
          let code: string | null = null
          try {
            const json = await res.json()
            detail = json.error ?? JSON.stringify(json)
            if (typeof json.code === 'string') code = json.code
          } catch {
            detail = await res.text().catch(() => '')
          }
          if (code && isCurrent()) setErrorCode(code)
          throw new Error(detail || `HTTP ${res.status}`)
        }

        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''

        const handleEvent = (raw: string) => {
          if (!isCurrent()) return
          const line = raw.trim()
          if (!line.startsWith('data:')) return
          const json = line.slice(5).trim()
          if (!json || json === '[DONE]') return
          try {
            const obj = JSON.parse(json)
            if (obj.error) {
              setError(String(obj.error))
              return
            }
            if (typeof obj.text === 'string') {
              // The server emits a complete answer only after persistence.
              registerAiMessage(obj.text)
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantMsg.id ? { ...m, content: m.content + obj.text } : m,
                ),
              )
            }
            if (obj.finishReason) {
              setError(`Model stopped early: ${obj.finishReason}`)
            }
          } catch {
            /* ignore */
          }
        }

        // The proxy emits \n\n boundaries, but tolerate CRLF as well
        const EVENT_BOUNDARY = /\r?\n\r?\n/
        while (true) {
          const { done, value } = await reader.read()
          if (!isCurrent()) { await reader.cancel(); return true }
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          const parts = buffer.split(EVENT_BOUNDARY)
          buffer = parts.pop() ?? ''
          for (const part of parts) handleEvent(part)
        }
        buffer += decoder.decode()
        if (buffer.trim()) {
          for (const part of buffer.split(EVENT_BOUNDARY)) handleEvent(part)
        }
      } catch (err) {
        if (!ownsRequest()) return true
        if ((err as Error).name === 'AbortError') {
          // user cancelled; leave the partial assistant message
        } else {
          const msg = (err as Error).message || 'Unknown error'
          setError(msg)
          // Drop the empty assistant placeholder if no content streamed
          setMessages((prev) =>
            prev.filter((m) => m.id !== assistantMsg.id || m.content.length > 0),
          )
        }
      } finally {
        // A stale completion must not clear a newer request's state.
        if (ownsRequest()) {
          abortRef.current = null
          setIsStreaming(false)
        }
      }
      return true
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [isStreaming, getDocContent, sessionId],
  )

  return { messages, isStreaming, error, errorCode, status, send, stop, reset }
}
