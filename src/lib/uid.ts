/**
 * Client-side ids. `crypto.randomUUID()` exists only in secure contexts
 * (HTTPS or localhost) and in browsers newer than Safari 15.4 — on a plain-
 * HTTP rehearsal host every Ask-AI send threw before the message was even
 * shown (found by eight real Chrome students on the RTX box). Fall back to
 * getRandomValues, then to Math.random; these ids are local keys, not
 * security tokens.
 */
export function uid(): string {
  const c = globalThis.crypto
  if (c && typeof c.randomUUID === 'function') {
    try { return c.randomUUID() } catch { /* fall through */ }
  }
  const bytes = new Uint8Array(16)
  if (c && typeof c.getRandomValues === 'function') c.getRandomValues(bytes)
  else for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256)
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const h = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}
