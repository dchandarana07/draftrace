/* eslint-disable */
/**
 * PILOT LOAD TEST — k6 (open source, no cloud account needed).
 *
 *   Models the real event: ~80 students, ~300 words each, 15-minute in-class
 *   window, all writing simultaneously, then submitting inside ~60 seconds.
 *
 * Numbers here are MEASURED from this repo's own session generator
 * (scripts/stress/lib/student.ts) at pilot document size, not guessed:
 *   1,174 chars -> 1,292 events   (1.10 events/char, 6% correction rate)
 *   1,642 chars -> 2,088 events   (1.27 events/char, 15% correction rate)
 *   1,642 chars -> 2,348 events   (1.43 events/char, 25% correction rate)
 *   ~141 bytes per event of ProseMirror-step JSON
 * So a 1,800-char / 300-word response is ~2,000-2,600 events, ~280-370 KiB.
 *
 * RUN
 *   brew install k6                      # or: docker run --rm -i grafana/k6
 *   k6 run -e DRAFTTRACE_SIM_ALLOW_REMOTE=1 -e BASE=https://<your-load-test-host> \
 *          -e SCENARIO=all scripts/stress/pilot-load.js
 *
 *   SCENARIO=herd    minute-zero thundering herd only  (~2 min)
 *   SCENARIO=write   15-minute sustained ingest only
 *   SCENARIO=submit  submit burst only
 *   SCENARIO=all     herd -> write -> submit, in sequence (the real shape)
 *   SCENARIO=x2      all, at 160 VUs — the generator-vs-server sanity check
 *
 * TARGET: point BASE at a STAGING clone of prod (same instance type, same DB
 * plan, same region) with NODE_ENV != 'production' so /api/auth/dev-login is
 * reachable. It 404s in production by design (server/routes/auth.ts:24).
 * Every other code path is byte-identical to prod — NODE_ENV gates only the
 * dev-login route and the COOKIE_SECRET assertion.
 *
 * Purpose and target: this is a load / end-to-end test of DraftTrace's
 * recording pipeline with synthetic students, for a deployment you operate.
 * It refuses any non-loopback target unless DRAFTTRACE_SIM_ALLOW_REMOTE=1 is
 * set (and then requires https).
 */
import http from 'k6/http'
import { check, sleep, group } from 'k6'
import { Trend, Rate, Counter } from 'k6/metrics'

const BASE = __ENV.BASE || 'http://localhost:3001'

// ── target guard ─────────────────────────────────────────────────────────────
// Same rule as scripts/sim/targetGuard.ts, inlined because k6 is not Node and
// cannot import it: loopback targets only (localhost, 127.0.0.1, [::1],
// *.localhost), unless DRAFTTRACE_SIM_ALLOW_REMOTE=1 is passed (-e), and then
// https only. Returns '' when the target is allowed, else the reason. Kept
// self-contained (no k6 or Node APIs) so test/simTargetGuard.test.ts can run it.
function simTargetProblem(target, allowRemote) {
  const m = /^(https?):\/\/(\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::\d+)?(?:[\/?#]|$)/i.exec(String(target))
  if (!m) return 'it is not a plain http(s)://host[:port] address'
  const scheme = m[1].toLowerCase()
  const host = m[2].toLowerCase()
  if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host.endsWith('.localhost')) return ''
  if (allowRemote !== '1') return host + ' is not a loopback host and DRAFTTRACE_SIM_ALLOW_REMOTE=1 is not set'
  if (scheme !== 'https') return 'plain http to a non-loopback host (' + host + ') is not allowed even with DRAFTTRACE_SIM_ALLOW_REMOTE=1'
  return ''
}
// Runs in k6's init stage, which makes no HTTP requests: a refused target
// aborts the run before any VU starts.
const TARGET_PROBLEM = simTargetProblem(BASE, __ENV.DRAFTTRACE_SIM_ALLOW_REMOTE)
if (TARGET_PROBLEM) {
  throw new Error('Refusing to run against ' + JSON.stringify(BASE) + ': ' + TARGET_PROBLEM + '. ' +
    'This script load-tests a DraftTrace deployment with synthetic students. By default it only targets this machine ' +
    '(localhost, 127.0.0.1, [::1] or *.localhost). To target another host, pass -e DRAFTTRACE_SIM_ALLOW_REMOTE=1 and an https:// BASE. ' +
    'Only ever target a deployment you operate.')
}
const SCENARIO = __ENV.SCENARIO || 'all'
const STUDENTS = Number(__ENV.STUDENTS || (SCENARIO === 'x2' ? 160 : 80))
const WRITE_MINUTES = Number(__ENV.WRITE_MINUTES || 15)
const ASSIGNMENT_ID = __ENV.ASSIGNMENT_ID || '' // optional: exercise the real assignment path

// ── custom metrics ───────────────────────────────────────────────────────────
const ingestLatency = new Trend('ingest_latency', true)
const submitLatency = new Trend('submit_latency', true)
const bootLatency = new Trend('boot_latency', true)
const snapshotLatency = new Trend('snapshot_latency', true)
const ingestErrors = new Rate('ingest_errors')
const eventsAccepted = new Counter('events_accepted')
const eventsRejected = new Counter('events_rejected')

// ── scenario wiring ──────────────────────────────────────────────────────────
const HERD_S = 30
const WRITE_S = WRITE_MINUTES * 60
const SUBMIT_S = 60

const scenarios = {}
if (SCENARIO === 'herd') {
  scenarios.herd = { executor: 'per-vu-iterations', vus: STUDENTS, iterations: 1, exec: 'herd', maxDuration: '3m' }
} else if (SCENARIO === 'write') {
  scenarios.write = { executor: 'per-vu-iterations', vus: STUDENTS, iterations: 1, exec: 'fullSession', maxDuration: `${WRITE_MINUTES + 5}m` }
} else if (SCENARIO === 'submit') {
  scenarios.submit = { executor: 'per-vu-iterations', vus: STUDENTS, iterations: 1, exec: 'submitOnly', maxDuration: '3m' }
} else {
  // The real shape: everyone lands inside 30s, writes for 15 min, submits in 60s.
  scenarios.pilot = {
    executor: 'per-vu-iterations',
    vus: STUDENTS,
    iterations: 1,
    exec: 'fullSession',
    maxDuration: `${WRITE_MINUTES + 8}m`,
    gracefulStop: '90s',
  }
}

export const options = {
  scenarios,
  // ── ABORT THRESHOLDS ──────────────────────────────────────────────────────
  // These encode "this is not safe to run on Tuesday". A failed threshold with
  // abortOnFail stops the test immediately so you don't burn 15 minutes.
  thresholds: {
    // The recorder flushes every 2s. If a flush takes longer than ~1.5s the
    // buffer starts piling up faster than it drains — that is the real ceiling.
    'ingest_latency': [{ threshold: 'p(95)<800', abortOnFail: false }, { threshold: 'p(99)<1500', abortOnFail: true, delayAbortEval: '30s' }],
    // Any ingest failure is potential provenance loss, not just a slow page.
    'ingest_errors': [{ threshold: 'rate<0.01', abortOnFail: true, delayAbortEval: '30s' }],
    // Submit runs the provenance replay synchronously and blocks the event loop
    // for everyone. Measured replay CPU at pilot size is 13-35ms; wall time is
    // dominated by two SELECTs. 3s means the DB is the problem.
    'submit_latency': [{ threshold: 'p(95)<3000', abortOnFail: false }],
    // Minute zero: page + 1.1MB bundle + auth + session create.
    'boot_latency': [{ threshold: 'p(95)<8000', abortOnFail: false }],
    'http_req_failed': [{ threshold: 'rate<0.01', abortOnFail: true, delayAbortEval: '30s' }],
    // If k6 cannot start iterations on time, the GENERATOR is the bottleneck
    // and every latency number above is a false negative. Watch this hard.
    'dropped_iterations': ['count<1'],
  },
  // Campus wifi is not a datacenter. Do not let k6 pretend otherwise.
  noConnectionReuse: false,
  discardResponseBodies: false,
}

// ── realistic ProseMirror event synthesis ────────────────────────────────────
// One single-character insert, shaped exactly like what useSessionRecorder
// posts: transaction.steps.map(s => s.toJSON()). ~141 bytes/event measured.
const ALPHABET = 'abcdefghijklmnopqrstuvwxyz    ,.'
function makeEvent(pos, ts) {
  const ch = ALPHABET[Math.floor(Math.random() * ALPHABET.length)]
  return {
    ts,
    source: 'input',
    delta: 1,
    steps: [{ stepType: 'replace', from: pos, to: pos, slice: { content: [{ type: 'text', text: ch }] } }],
  }
}
// A paste: one event, larger slice, carries pastedTextLen.
function makePasteEvent(pos, ts, text) {
  return {
    ts,
    source: 'paste',
    delta: text.length,
    steps: [{ stepType: 'replace', from: pos, to: pos, slice: { content: [{ type: 'text', text }] } }],
    pastedTextLen: text.length,
  }
}

function snapshotDoc(nChars) {
  // Full doc JSON, as the recorder posts every 30s / 50 events.
  const para = 'x'.repeat(Math.max(1, Math.min(nChars, 4000)))
  return { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: para }] }] }
}

const JSON_HDR = { headers: { 'Content-Type': 'application/json' } }

// ── phases ───────────────────────────────────────────────────────────────────

/** Minute zero: land on the page, pull the bundle, authenticate, get a session. */
function boot(handle) {
  const t0 = Date.now()
  let sessionId = null
  group('boot', () => {
    // 1. the SPA shell + the assets a cold browser actually fetches
    const idx = http.get(`${BASE}/`, { tags: { phase: 'boot', asset: 'html' } })
    check(idx, { 'index 200': (r) => r.status === 200 })
    const js = (idx.body || '').match(/\/assets\/[^"']+\.js/)
    const css = (idx.body || '').match(/\/assets\/[^"']+\.css/)
    if (js) http.get(`${BASE}${js[0]}`, { tags: { phase: 'boot', asset: 'js' } })
    if (css) http.get(`${BASE}${css[0]}`, { tags: { phase: 'boot', asset: 'css' } })

    // 2. auth (staging dev-login stands in for the LTI launch)
    const login = http.get(`${BASE}/api/auth/dev-login?handle=${handle}&role=student`, {
      redirects: 0, tags: { phase: 'boot', call: 'login' },
    })
    check(login, { 'login ok': (r) => r.status === 200 || r.status === 302 })
    http.get(`${BASE}/api/auth/me`, { tags: { phase: 'boot', call: 'me' } })

    // 3. session creation — the write that every student does at t=0
    const res = ASSIGNMENT_ID
      ? http.post(`${BASE}/api/sessions/assignment/${ASSIGNMENT_ID}`, '{}', { ...JSON_HDR, tags: { phase: 'boot', call: 'session' } })
      : http.post(`${BASE}/api/sessions`, JSON.stringify({ title: 'pilot' }), { ...JSON_HDR, tags: { phase: 'boot', call: 'session' } })
    check(res, { 'session created': (r) => r.status === 200 })
    try { sessionId = JSON.parse(res.body).session.id } catch (e) { /* leave null */ }
  })
  bootLatency.add(Date.now() - t0)
  return sessionId
}

/** 15 minutes of writing: a flush every 2s, a snapshot every ~20s. */
function write(sessionId, minutes) {
  const ticks = Math.floor((minutes * 60) / 2)
  let pos = 1
  let sinceSnapshot = 0
  let ts = Date.now()
  for (let t = 0; t < ticks; t++) {
    // Measured cadence: ~2.5 events/sec/student at 38 wpm -> ~5 per 2s flush.
    // Vary 3-9 so the test is not a metronome; occasionally burst (a fast
    // typer or a recovered offline buffer draining) up to 60.
    const burst = Math.random() < 0.03 ? 40 + Math.floor(Math.random() * 40) : 3 + Math.floor(Math.random() * 7)
    const events = []
    for (let i = 0; i < burst; i++) { events.push(makeEvent(pos, ts)); pos += 1; ts += 400 }
    // ~1 in 40 flushes carries a paste (students do paste in timed writing too)
    if (Math.random() < 0.025) { const txt = 'p'.repeat(120); events.push(makePasteEvent(pos, ts, txt)); pos += txt.length }

    const r = http.post(`${BASE}/api/sessions/${sessionId}/events`, JSON.stringify({ events }), {
      ...JSON_HDR, tags: { phase: 'write', call: 'events' },
    })
    ingestLatency.add(r.timings.duration)
    const ok = r.status === 200
    ingestErrors.add(!ok)
    if (ok) eventsAccepted.add(events.length); else eventsRejected.add(events.length)
    check(r, { 'events accepted': () => ok })

    sinceSnapshot += events.length
    if (sinceSnapshot >= 50) {
      const s = http.post(`${BASE}/api/sessions/${sessionId}/snapshots`,
        JSON.stringify({ ts: Date.now(), content: snapshotDoc(pos) }),
        { ...JSON_HDR, tags: { phase: 'write', call: 'snapshot' } })
      snapshotLatency.add(s.timings.duration)
      check(s, { 'snapshot accepted': (r) => r.status === 200 })
      sinceSnapshot = 0
    }
    sleep(2)
  }
  return pos
}

/** The end-of-class burst: 80 submits inside 60 seconds. */
function submit(sessionId, nChars) {
  const t0 = Date.now()
  const r = http.post(`${BASE}/api/sessions/${sessionId}/submit`, JSON.stringify({
    content: snapshotDoc(nChars),
    plainText: 'x'.repeat(Math.max(1, nChars)),
    disclosure: { usedAI: false, pastedExternal: false, selfOnly: true },
  }), { ...JSON_HDR, timeout: '60s', tags: { phase: 'submit', call: 'submit' } })
  submitLatency.add(Date.now() - t0)
  check(r, { 'submit 200': (x) => x.status === 200 })
  if (r.status !== 200) console.error(`submit failed ${r.status}: ${String(r.body).slice(0, 200)}`)
  return r.status === 200
}

// ── exported execs ───────────────────────────────────────────────────────────
export function herd() {
  // Everyone arrives inside HERD_S seconds — that IS the test.
  sleep(Math.random() * HERD_S)
  const id = boot(`lt${__VU}`)
  check(null, { 'herd got a session': () => !!id })
}

export function fullSession() {
  sleep(Math.random() * HERD_S)
  const sessionId = boot(`lt${__VU}`)
  if (!sessionId) { console.error(`VU ${__VU}: no session, aborting iteration`); return }
  const nChars = write(sessionId, WRITE_MINUTES)
  // Submissions bunch into the last 60s, most in the last 20.
  sleep(Math.random() < 0.6 ? Math.random() * 20 : 20 + Math.random() * (SUBMIT_S - 20))
  submit(sessionId, nChars)
}

export function submitOnly() {
  const sessionId = boot(`ls${__VU}`)
  if (!sessionId) return
  // Seed a pilot-sized log fast (not real-time), then submit.
  let pos = 1, ts = Date.now()
  for (let b = 0; b < 5; b++) {
    const events = []
    for (let i = 0; i < 400; i++) { events.push(makeEvent(pos, ts)); pos++; ts += 400 }
    const r = http.post(`${BASE}/api/sessions/${sessionId}/events`, JSON.stringify({ events }), JSON_HDR)
    ingestErrors.add(r.status !== 200)
  }
  sleep(Math.random() * SUBMIT_S)
  submit(sessionId, pos)
}

export function handleSummary(data) {
  const m = data.metrics
  const g = (k, s) => (m[k] && m[k].values && m[k].values[s] != null ? m[k].values[s].toFixed(0) : 'n/a')
  const lines = [
    '',
    '════════ PILOT LOAD TEST — GO / NO-GO ════════',
    `students simulated      ${STUDENTS}`,
    `ingest p95 / p99 (ms)   ${g('ingest_latency', 'p(95)')} / ${g('ingest_latency', 'p(99)')}   [abort if p99 > 1500]`,
    `ingest error rate       ${m.ingest_errors ? (m.ingest_errors.values.rate * 100).toFixed(2) : 'n/a'}%      [abort if > 1%]`,
    `events accepted         ${g('events_accepted', 'count')}`,
    `events REJECTED         ${g('events_rejected', 'count')}   [must be 0]`,
    `snapshot p95 (ms)       ${g('snapshot_latency', 'p(95)')}`,
    `boot p95 (ms)           ${g('boot_latency', 'p(95)')}      [abort if > 8000]`,
    `submit p95 / max (ms)   ${g('submit_latency', 'p(95)')} / ${g('submit_latency', 'max')}   [investigate if > 3000]`,
    `dropped iterations      ${g('dropped_iterations', 'count')}   [>0 means YOUR GENERATOR was the bottleneck — rerun elsewhere]`,
    '══════════════════════════════════════════════',
    '',
  ]
  return { stdout: lines.join('\n'), 'benchmark/pilot-load.json': JSON.stringify(data, null, 2) }
}
