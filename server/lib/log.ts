/**
 * One-line JSON logs — every line has `level`, `event`, `ts` and whatever
 * fields the call site knows (session, assignment, counts, durations). They
 * go to stdout/stderr, which Docker ships to CloudWatch Logs on the pilot box,
 * where metric filters on `level` turn errors into
 * alarms. LOG_LEVEL=debug|info|warn|error (default info).
 *
 *   log.info('ingest', { sid, n, late })
 *   log.error('seal_failed', { sid, err })
 */
type Level = 'debug' | 'info' | 'warn' | 'error'
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 }
const MIN = ORDER[(process.env.LOG_LEVEL as Level) ?? 'info'] ?? ORDER.info

// Provider keys ride in URLs (Gemini's ?key=) and headers (Bearer …); an
// undici error message can carry the URL. Never let those reach the log store.
const redact = (s: string) => s.replace(/([?&]key=)[A-Za-z0-9_-]+/g, '$1***').replace(/Bearer \S+/g, 'Bearer ***').replace(/sk-or-v1-[A-Za-z0-9]+/g, 'sk-or-***')
const ERROR_NAMES = new Set(['Error', 'TypeError', 'RangeError', 'SyntaxError', 'AbortError', 'DrizzleQueryError', 'HeavyUnavailableError'])
const ERROR_CODES = new Set([
  '08001', '08003', '08004', '08006', '08007', '08P01', '22001', '22P02',
  '23502', '23503', '23505', '23514', '40001', '40P01', '53300', '53400',
  '57P01', '57P02', '57P03', '57014', '42P01', '42703', '42501',
  'ECONNREFUSED', 'ETIMEDOUT', 'ECONNRESET', 'ENOTFOUND', 'EPIPE',
])
/** Database errors can embed the entire query's parameters in message and
 * stack, including student answers. Keep only bounded, allowlisted metadata;
 * redacting known credential patterns cannot make arbitrary errors safe. */
export function errorMetadata(value: unknown): { name: string; code?: string } {
  const suppliedName = value && typeof value === 'object' ? Object.getOwnPropertyDescriptor(value, 'name')?.value : undefined
  const name = typeof suppliedName === 'string' && ERROR_NAMES.has(suppliedName) ? suppliedName : 'Error'
  let current = value
  const seen = new Set<unknown>()
  for (let depth = 0; depth < 6 && current && typeof current === 'object' && !seen.has(current); depth++) {
    seen.add(current)
    // Read data properties only: logging must not invoke an error's getters.
    const code = Object.getOwnPropertyDescriptor(current, 'code')?.value
    if (typeof code === 'string' && ERROR_CODES.has(code)) return { name, code }
    current = Object.getOwnPropertyDescriptor(current, 'cause')?.value
  }
  return { name }
}
function serialize(v: unknown): unknown {
  if (v instanceof Error) return errorMetadata(v)
  if (typeof v === 'string') return redact(v)
  return v
}

function emit(level: Level, event: string, fields?: Record<string, unknown>) {
  if (ORDER[level] < MIN) return
  const rec: Record<string, unknown> = { ts: new Date().toISOString(), level, event }
  // A caller's field never replaces the line's own ts/level/event (a client
  // event timestamp named `ts` used to overwrite the server's wall clock); it
  // is kept under a prefixed key instead, so nothing is lost either.
  if (fields) for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) continue
    const key = k === 'ts' || k === 'level' || k === 'event' ? `field_${k}` : k
    rec[key] = k === 'err' || k === 'error' ? errorMetadata(v) : serialize(v)
  }
  const line = JSON.stringify(rec)
  if (level === 'error' || level === 'warn') process.stderr.write(line + '\n')
  else process.stdout.write(line + '\n')
}

export const log = {
  debug: (event: string, fields?: Record<string, unknown>) => emit('debug', event, fields),
  info: (event: string, fields?: Record<string, unknown>) => emit('info', event, fields),
  warn: (event: string, fields?: Record<string, unknown>) => emit('warn', event, fields),
  error: (event: string, fields?: Record<string, unknown>) => emit('error', event, fields),
}

/** Express middleware: one `http` line per API request with status, duration,
 *  the session id in the path (if any) and the user id (if signed in). Health
 *  and readiness polls are logged at debug so they don't drown the day. */
export function requestLogger() {
  return (req: import('express').Request, res: import('express').Response, next: import('express').NextFunction) => {
    const t0 = process.hrtime.bigint()
    res.on('finish', () => {
      const ms = Number(process.hrtime.bigint() - t0) / 1e6
      const path = req.originalUrl.split('?')[0]
      const sid = /\/sessions\/([0-9a-f-]{36})/.exec(path)?.[1]
      // A probe answering 503 is the probe doing its job (e.g. the old container
      // draining during a deploy); logging it as an error paged app-errors on
      // every deploy. Real outages are caught by the external uptime check.
      const probe = /\/api\/(health|readiness)$/.test(path)
      const level: Level = probe ? (res.statusCode >= 500 ? 'warn' : 'debug')
        : res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info'
      emit(level, 'http', {
        method: req.method,
        // The quiz entry token IS the access grant: never log it (/q/<token>
        // on the SPA, /api/quiz/<token>/… on the API).
        path: path.replace(/\/(q|api\/quiz)\/[A-Za-z0-9_-]{8,}/, '/$1/:token'),
        status: res.statusCode,
        ms: Math.round(ms * 10) / 10,
        sid,
        uid: (req as unknown as { user?: { id?: string } }).user?.id,
        // Student IPs only when something went wrong (they are a
        // re-identification vector next to typed full names).
        ip: res.statusCode >= 400 ? req.ip : undefined,
        bytes: Number(res.getHeader('content-length')) || undefined,
      })
    })
    next()
  }
}
