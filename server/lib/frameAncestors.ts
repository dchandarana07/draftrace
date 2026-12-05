/**
 * Which sites may embed DraftTrace in an iframe (CSP frame-ancestors). An LTI
 * tool runs inside its LMS, so the LMS origin must be allowed; anything else
 * stays refused (clickjacking).
 *
 *   LTI_FRAME_ANCESTORS  space-separated https origins, e.g.
 *                        "https://moodle.example.edu https://*.brightspace.com"
 *   CANVAS_BASE_URL      the Canvas instance (always allowed when set)
 *
 * Default (no LTI_FRAME_ANCESTORS): 'self', CANVAS_BASE_URL and any
 * *.instructure.com, as before.
 * An LMS that is not listed can still launch DraftTrace in a new window.
 * Entries that are not https origins are dropped with an error at boot, so a
 * typo narrows framing rather than widening it.
 */
const ORIGIN = /^https:\/\/(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)*(:\d{1,5})?$/i
/** Outside production only: a plain-http origin on this machine, for a local LMS stand-in (the browser test frames the app from one). */
const LOOPBACK = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/i

export function frameAncestors(env: Record<string, string | undefined>, onInvalid: (value: string) => void = () => {}): string {
  const out = new Set<string>(["'self'"])
  const allowed = (v: string) => ORIGIN.test(v) || (env.NODE_ENV !== 'production' && LOOPBACK.test(v))
  const canvas = env.CANVAS_BASE_URL?.trim().replace(/\/$/, '')
  if (canvas && ORIGIN.test(canvas)) out.add(canvas)
  else if (canvas) onInvalid(canvas)
  const listed = (env.LTI_FRAME_ANCESTORS ?? '').split(/\s+/).filter(Boolean)
  for (const raw of listed) {
    const v = raw.replace(/\/$/, '')
    if (allowed(v)) out.add(v)
    else onInvalid(raw)
  }
  // Unlisted: today's behaviour (any Canvas-hosted instance). Once an admin
  // lists origins, only those (plus CANVAS_BASE_URL) may frame the tool.
  if (listed.length === 0) out.add('https://*.instructure.com')
  return `frame-ancestors ${[...out].join(' ')}`
}
