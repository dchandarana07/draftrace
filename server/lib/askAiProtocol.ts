import { MAX_DOC_CHARS } from './askAiPrompt'

export type ChatTurn = { role: 'user' | 'assistant'; content: string }
export const MAX_CHAT_MESSAGES = 2000
export const MAX_INPUT_CHARS = 20_000
export const MAX_ANSWER_CHARS = 32_000
export const MAX_FRAME_CHARS = 64_000
export const MAX_STREAM_BYTES = 512_000

/** The existing client sends history; accept that shape, but use only its new
 * user turn. Persisted server history is the authoritative conversation. */
export function parseChatInput(body: unknown): { sessionId: string; content: string; docContent: string } | null {
  if (!body || typeof body !== 'object') return null
  const { sessionId, messages, docContent = '' } = body as Record<string, unknown>
  if (typeof sessionId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId)) return null
  if (typeof docContent !== 'string' || !Array.isArray(messages) || !messages.length) return null
  // Older client history is ignored, not used as provider instructions. Check
  // only a bounded tail so long existing conversations can still ask questions.
  for (const m of messages.slice(-12)) {
    if (!m || typeof m !== 'object' || !['user', 'assistant'].includes(m.role) || typeof m.content !== 'string') return null
  }
  const last = messages[messages.length - 1]
  if (last.role !== 'user' || !last.content.trim() || last.content.length > MAX_INPUT_CHARS) return null
  // One character past the cap is kept so the prompt can tell the assistant
  // that the draft was longer than what it is shown (buildSystemPrompt).
  return { sessionId, content: last.content.trim(), docContent: docContent.slice(0, MAX_DOC_CHARS + 1) }
}

/** No implicit paid or non-OpenRouter provider. Invalid deployment config fails
 * closed; the provider's own fallback list is subject to the same free policy. */
export function openRouterConfig(env: Record<string, string | undefined>) {
  // An empty value means unset: compose files pass `${VAR:-}`, which arrives as ''.
  const base = env.ASKAI_BASE_URL?.trim() || 'https://openrouter.ai/api/v1'
  const models = (env.ASKAI_MODEL?.trim() || 'openrouter/free').split(',').map(m => m.trim()).filter(Boolean)
  if (base.replace(/\/$/, '') !== 'https://openrouter.ai/api/v1' || !env.ASKAI_API_KEY ||
      !models.length || models.length > 3 || models.some(m => m !== 'openrouter/free' && !/^[\w.-]+\/[\w.:-]+:free$/.test(m))) return null
  return { url: 'https://openrouter.ai/api/v1/chat/completions', key: env.ASKAI_API_KEY, models }
}

export class ProviderStreamError extends Error {}
/** The provider stopped because the answer hit the token cap: the student is
 *  told to ask for a shorter answer, not that the assistant was interrupted. */
export class AnswerCutOffError extends ProviderStreamError {}

/** A provider model id worth storing: bounded, and only the characters model
 *  ids use (`vendor/name:variant`). Anything else is dropped, not stored. */
const MODEL_ID = /^[\w.\/:@+-]{1,200}$/

/** Parse SSE including error/finish frames which contain no text delta.
 *  `model` is the frame's `model` attribute when present and well formed.
 *  OpenRouter documents that the response's `model` attribute names the model
 *  that served the request (with fallbacks); its stream chunks carry the same
 *  field. Whatever the provider puts there is what gets recorded: if it ever
 *  echoed a router alias, the alias would be stored, not a guess. */
export function parseProviderEvent(frame: string): { text?: string; done?: boolean; model?: string } {
  const data = frame.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n').trim()
  if (!data) return {}
  if (data === '[DONE]') return { done: true }
  let obj
  try { obj = JSON.parse(data) } catch { throw new ProviderStreamError('Malformed provider response') }
  if (obj?.error) throw new ProviderStreamError('Provider interrupted the answer')
  const choice = obj?.choices?.[0]
  const finish = choice?.finish_reason
  if (finish === 'length') throw new AnswerCutOffError('Provider cut the answer at its length limit')
  if (finish && finish !== 'stop') throw new ProviderStreamError('Provider did not complete the answer')
  const text = choice?.delta?.content
  if (text != null && typeof text !== 'string') throw new ProviderStreamError('Invalid provider text')
  const model = typeof obj?.model === 'string' && MODEL_ID.test(obj.model) ? obj.model : undefined
  return { text: text || undefined, done: finish === 'stop', ...(model ? { model } : {}) }
}
