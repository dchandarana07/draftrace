import 'dotenv/config'
import path from 'node:path'
import express from 'express'
import cookieParser from 'cookie-parser'
import { log, requestLogger } from './lib/log'
import helmet from 'helmet'
import rateLimit, { ipKeyGenerator } from 'express-rate-limit'
import { sql } from 'drizzle-orm'
import { db, pool } from './db/client'
import { refuseCrossSite } from './middleware/sameOrigin'
import { attachUser } from './middleware/currentUser'
import authRouter from './routes/auth'
import chatRouter, { askAiQueueDepth } from './routes/chat'
import sessionsRouter from './routes/sessions'
import instructorRouter from './routes/instructor'
import ltiRouter from './routes/lti'
import { frameAncestors } from './lib/frameAncestors'
import assignmentsRouter from './routes/assignments'
import prefsRouter from './routes/prefs'
import demoRouter, { demoEnabled } from './routes/demo'
import quizRouter from './routes/quiz'
import codeRouter from './routes/code'
import { codeBundleStatus, mountCodeStatic } from './lib/codeStatic'
import { startCodeSweeper } from './lib/codeAttempts'
import noticeRouter from './routes/notice'
import dataControlsRouter from './routes/dataControls'
import { startDeadlineSweeper, stopDeadlineSweeper } from './lib/deadlineSweeper'
import { stopMetricsQueue, metricsQueueDepth, repairMissingMetrics } from './lib/metricsQueue'
import { stopHeavy, startHeavy, heavyStatus, HeavyUnavailableError } from './lib/heavy'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { recorderBodyParser, smallBodyParser } from './lib/recorderBody'
import { stampArrival } from './lib/arrival'
import { canSeeReadinessDetail } from './lib/readiness'

// Event-loop lag: the one number that says "the server is CPU-bound in JS"
// (metrics replays, big JSON) as opposed to waiting on the database. Logged
// when bad, reported by /api/readiness.
const loopDelay = monitorEventLoopDelay({ resolution: 20 })
loopDelay.enable()
let loopLagP99Ms = 0
let loopLagMaxMs = 0 // worst 5-s window since boot — the number to report, not one probe's window
setInterval(() => {
  loopLagP99Ms = Math.round(loopDelay.percentile(99) / 1e6)
  loopLagMaxMs = Math.max(loopLagMaxMs, Math.round(loopDelay.max / 1e6))
  if (loopLagP99Ms > 500) console.warn(`[loop] event-loop lag p99 ${loopLagP99Ms} ms over the last 5 s — metrics ${JSON.stringify(metricsQueueDepth())} heavy ${JSON.stringify(heavyStatus())}`)
  loopDelay.reset()
}, 5000).unref()

const PROD = process.env.NODE_ENV === 'production'
// PILOT_MODE=1: this host is the neutral quiz link and nothing else. The
// meeting's most repeated instruction was that the tool's name appears
// nowhere students can see — yet trimming /q/<token> to / used to show the
// DraftTrace landing page (and mint demo sessions into the pilot data). In
// pilot mode every non-quiz page is a plain "nothing here"; the instructor
// pages stay (they require the instructor cookie); the SPA shell is served
// with a neutral title and no branded icon.
const PILOT_MODE = process.env.PILOT_MODE === '1'
const PILOT_TITLE = process.env.PILOT_TITLE || 'Quiz'
const PORT = Number(process.env.PORT ?? 3001)
const COOKIE_SECRET = process.env.COOKIE_SECRET
if (!COOKIE_SECRET) {
  if (PROD) {
    // A predictable signing key lets anyone forge a session cookie — never in prod.
    throw new Error('[server] COOKIE_SECRET is required in production')
  }
  console.warn('[server] COOKIE_SECRET not set — using insecure dev fallback')
}

// Backstop handlers: log instead of dying. Individual subsystems (pg pool,
// SSE) have their own handlers; these catch anything that slips through.
process.on('unhandledRejection', (reason) => {
  log.error('unhandled_rejection', { err: reason })
})
// An uncaught exception means state we cannot reason about: log it loudly
// and exit non-zero so Docker restarts a clean process (restart:
// unless-stopped) and the alarm on `level=error` fires — never limp on.
process.on('uncaughtException', (err) => {
  log.error('uncaught_exception', { err })
  // Drain in-flight requests (a class's 2-second flushes) before dying;
  // shutdown() has its own 10 s force-exit. Docker restarts the process.
  try { shutdown('uncaughtException') } catch { process.exit(1) }
  setTimeout(() => process.exit(1), 5_000).unref()
})

const app = express()
app.set('trust proxy', 1) // behind the tunnel/load balancer — needed for rate-limit IPs

// Security headers. The tool is EMBEDDED in Canvas via an iframe, so we must
// NOT send X-Frame-Options (which would block the embed); instead a CSP
// frame-ancestors directive whitelists the LMS. Full CSP for scripts/styles is
// left off here (it would need careful per-asset nonces with the SPA); the
// frame-ancestors directive is the security-critical one for an LTI tool.
// Allowed embedders: lib/frameAncestors.ts (CANVAS_BASE_URL, LTI_FRAME_ANCESTORS).
const frameAncestorsCsp = frameAncestors(process.env, (bad) =>
  console.error(`[server] ignoring frame ancestor ${JSON.stringify(bad)}: not an https origin`))
// helmet's safe defaults (noSniff, Referrer-Policy, HSTS, …) MINUS the framing
// controls: the tool is embedded in Canvas, so X-Frame-Options must be off and
// a script/style CSP would need SPA nonces. We set only the security-critical
// frame-ancestors directive ourselves.
app.use(helmet({ frameguard: false, contentSecurityPolicy: false }))
app.use((_req, res, next) => {
  res.setHeader(
    'Content-Security-Policy',
    frameAncestorsCsp,
  )
  next()
})

// Request bodies: see lib/recorderBody.ts (small everywhere, large only for
// an identified caller's recorder uploads).
app.use(smallBodyParser)
// When the request arrived: once its body has been read, before its caller is looked up (lib/arrival.ts).
app.use(stampArrival)
app.use(cookieParser(COOKIE_SECRET || 'dev-fallback'))
// Scoped to /api deliberately. Mounted globally it also ran for every static
// asset, and each request with a user cookie costs one SELECT on users — so a
// class of 80 laptops loading the SPA at the same moment turned one page load
// each into a burst of hundreds of pointless queries at the worst possible
// time. Nothing outside /api reads req.user (static files and the SPA
// fallback don't), so this changes no behaviour.
app.use('/api', requestLogger())
app.use('/api', attachUser)
app.use('/api', refuseCrossSite)
app.use(recorderBodyParser)

// Liveness: is the process up. Deliberately touches nothing else, so a restart
// loop is distinguishable from a dependency outage.
app.get('/api/health', (_req, res) => {
  res.json({ ok: true, ts: Date.now() })
})

// Readiness: can this instance actually serve a request end to end. The database
// is the dependency that matters, and it must be checked here rather than in
// /api/health — if the database goes away underneath a running container, a
// health check that never queries it keeps every monitor green while every
// real route returns 500 (this has happened to a deployment of this app). Point uptime checks
// and any deploy gate at THIS route.
// Public body: status code + {ok, db}. Queue and worker detail only for the
// admin and in-container probes (lib/readiness.ts).
app.get('/api/readiness', async (req, res) => {
  const started = Date.now()
  try {
    await db.execute(sql`select 1`)
    const heavy = heavyStatus()
    const ok = heavy.mode === 'worker'
    if (!ok) void startHeavy() // supervised backoff; a future probe observes recovery
    res.setHeader('Cache-Control', 'no-store')
    res.status(ok ? 200 : 503).json(canSeeReadinessDetail(req)
      ? { ok, db: 'up', ms: Date.now() - started, loopLagP99Ms, loopLagMaxMs, heavy, metrics: metricsQueueDepth(), askAi: askAiQueueDepth(), codeBundles: codeBundleStatus() }
      : { ok, db: 'up' })
  } catch (err) {
    // Only the allowlisted error class and code reach the log: this route is
    // public, and driver errors can carry host names, roles and query text.
    // warn, like the probe's own 503 line in requestLogger: the probe repeats
    // every 30 s, and real outages page through the routes that then fail.
    log.warn('readiness_db_failed', { err })
    res.setHeader('Cache-Control', 'no-store')
    res.status(503).json(canSeeReadinessDetail(req) ? { ok: false, db: 'down', ms: Date.now() - started } : { ok: false, db: 'down' })
  }
})

// Ask AI proxies to OpenRouter (an abuse surface). This is the coarse flood
// guard over the whole chat router, transcript reads included; limit PER USER
// so a shared institutional NAT can't lock a whole class out (IP limits
// would). The share of the provider budget one user may spend on new
// questions is enforced separately, in routes/chat.ts (askAiUserGate).
const chatLimiter = rateLimit({
  windowMs: 60_000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  // req.ip is already the real client behind our own proxy (trust proxy 1);
  // parsing X-Forwarded-For by hand would let a client choose its own bucket.
  // ipKeyGenerator collapses IPv6 to a /56 so one address can't rotate
  // through a whole subnet.
  keyGenerator: (req) => req.user?.id ?? (req.ip ? ipKeyGenerator(req.ip) : 'anon'),
  message: { error: 'Too many Ask AI requests — give it a moment.' },
})

app.use('/api/auth', authRouter)
app.use('/api/chat', chatLimiter, chatRouter)
app.use('/api/sessions', sessionsRouter)
app.use('/api/assignments', assignmentsRouter)
app.use('/api/prefs', prefsRouter)
// Staff delete controls (DELETE routes only) sit beside the instructor router.
app.use('/api/instructor', dataControlsRouter)
app.use('/api/instructor', instructorRouter)
app.use('/api/notice', noticeRouter)
app.use('/api/lti', ltiRouter)
// The public demo ("Try it") mints guest sessions. Off unless DEMO_ENABLED=1,
// and never on the pilot host (demoEnabled, routes/demo.ts), so strangers
// cannot create guest accounts in a school's database by default.
if (demoEnabled()) app.use('/api/demo', demoRouter)
else console.log('[server] public demo off (/api/demo not mounted)')
app.use('/api/quiz', quizRouter)
app.use('/api/code', codeRouter)

// LTI 1.3 / Advantage — dormant until a Canvas Developer Key exists. Mounted
// only behind the flag so it cannot affect the working LTI 1.1 path. See
// LTI13_RUNBOOK.md.
if (process.env.LTI13_ENABLED === '1') {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  import('./routes/lti13').then(({ default: lti13Router }) => {
    app.use('/api/lti13', lti13Router)
    console.log('[server] LTI 1.3 routes mounted (/api/lti13)')
  })
}

// In production (single-container deploy) serve the built SPA and let client-side
// routing handle any non-/api path. In dev the SPA is served by Vite, so Express
// never sees these routes — this is inert there.
const distDir = path.resolve(process.cwd(), 'dist')
import { readFileSync } from 'node:fs'
let shellCache: string | null = null
function pilotShell(): string {
  if (shellCache) return shellCache
  const raw = readFileSync(path.join(distDir, 'index.html'), 'utf8')
  shellCache = raw
    .replace(/<title>[^<]*<\/title>/, `<title>${PILOT_TITLE.replace(/[<>&]/g, '')}</title>`)
    .replace(/<link rel="icon"[^>]*>/, '<link rel="icon" href="data:,">')
  return shellCache
}
const NOTHING_HERE = '<!doctype html><meta charset="utf-8"><title>Not found</title><body style="font-family:system-ui;padding:3rem;color:#334155"><p>Nothing here.</p></body>'
// Vite emits content-hashed filenames under /assets, so those are safe to
// cache forever; a re-deploy changes the hash. index.html must NOT be cached
// (it is what points at the current hashes) — a stale shell after a re-deploy
// would request assets that no longer exist. With 80 laptops reloading a
// 1 MB bundle on classroom Wi-Fi, the difference is real.
// Coding assignments: the workspace page and the sandboxed runner (see codeStatic.ts).
mountCodeStatic(app, { frameAncestors: frameAncestorsCsp.replace(/^frame-ancestors\s+/, '') })
app.use(
  '/assets',
  express.static(path.join(distDir, 'assets'), {
    immutable: true,
    maxAge: '1y',
    index: false,
    fallthrough: false,
  }),
)
app.use(express.static(distDir, { index: false, maxAge: '1h' }))
app.get(/^(?!\/api\/).*/, (req, res) => {
  res.setHeader('Cache-Control', 'no-cache')
  if (PILOT_MODE) {
    const p = req.path
    const allowed = p.startsWith('/q/') || p.startsWith('/c/') || p.startsWith('/instructor')
    if (!allowed) { res.status(404).type('html').send(NOTHING_HERE); return }
    res.type('html').send(pilotShell())
    return
  }
  // `root` form: an absolute path is refused when any folder above it starts with a dot.
  res.sendFile('index.html', { root: distDir })
})

app.use((err: Error & { type?: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  // Error messages may contain query parameters or malformed request bodies.
  // The structured logger retains safe classification without copying content.
  log.error('request_failed', { err })
  if (res.headersSent) return
  if (err instanceof HeavyUnavailableError) {
    res.setHeader('Retry-After', '5')
    res.status(503).json({ error: err.message, code: 'processing_unavailable' })
    return
  }
  // Body-parser errors deserve real statuses, not opaque 500s: an over-limit
  // snapshot should read as "too large", malformed JSON as a bad request.
  if (err.type === 'entity.too.large') { res.status(413).json({ error: 'payload too large' }); return }
  if (err.type === 'entity.parse.failed') { res.status(400).json({ error: 'malformed JSON body' }); return }
  if (err.type === 'encoding.unsupported') { res.status(415).json({ error: 'compressed request bodies are not accepted' }); return }
  res.status(500).json({ error: 'internal server error' })
})

const server = app.listen(PORT, () => {
  console.log(`[server] http://localhost:${PORT} (pid ${process.pid})`)
  // The auto-seal backstop for timed quizzes. Off only when explicitly
  // disabled (tests, one-off scripts).
  // The heavy worker pays its cold start now, on an idle box — not at the bell.
  startHeavy().catch((err) => log.warn('heavy_start_failed', { err }))
  if (process.env.DISABLE_SWEEPER !== '1') {
    startDeadlineSweeper()
    startCodeSweeper()
    // Metrics jobs lost to a restart are re-queued from the database.
    repairMissingMetrics().catch((err) => log.error('metrics_boot_repair_failed', { err }))
  }
})
// Node closes idle keep-alive sockets after 5s by default — shorter than any
// reverse proxy's upstream idle timeout, which produces spurious 502s under
// load when the proxy reuses a socket Node has just closed. Make Node the
// patient side.
server.keepAliveTimeout = 65_000
server.headersTimeout = 66_000

// Graceful shutdown: `docker stop` / a re-deploy sends SIGTERM. Stop taking
// new connections, let in-flight event batches finish their transactions,
// then close the pool. Without this Node just dies and whatever batch was
// mid-write is retried by the client — correct thanks to client_seq, but a
// clean drain is cheaper for everyone. Hard exit after 10s regardless.
let shuttingDown = false
function shutdown(signal: string) {
  if (shuttingDown) return
  shuttingDown = true
  console.log(`[server] ${signal} received — draining`)
  stopDeadlineSweeper()
  stopMetricsQueue()
  stopHeavy()
  const force = setTimeout(() => {
    console.error('[server] drain timed out — exiting')
    process.exit(1)
  }, 10_000)
  force.unref()
  server.close(() => {
    pool.end().catch(() => {}).finally(() => {
      console.log('[server] drained, bye')
      process.exit(0)
    })
  })
  server.closeIdleConnections?.()
}
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))


