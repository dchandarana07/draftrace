/**
 * Load test for the ACTUAL pilot path — the anonymous quiz flow, not dev-login.
 * (The older pilot-load.ts exercises dev-login + unbound sessions; dev-login is
 * 404 in production, so it can't rehearse the real deployment. This can.)
 *
 * Each simulated student: enter (mint identity) → start (typed name, deadline
 * fixed) → event batches with clientSeq spread across the write window →
 * submit in the final burst → download the export. Verifies every event sent
 * was acknowledged and re-sends one batch to prove idempotency end to end.
 *
 *   npx tsx scripts/stress/quiz-load.ts <entryToken> [students] [writeWindowSec] [submitBurstSec]
 *   DRAFTTRACE_SIM_ALLOW_REMOTE=1 API=https://<host> npx tsx scripts/stress/quiz-load.ts Ab3dEf9hIjKl 80 120 30
 *
 * Purpose and target: this is a load / end-to-end test of DraftTrace's
 * recording pipeline with synthetic students, for a deployment you operate.
 * It refuses any non-loopback target unless DRAFTTRACE_SIM_ALLOW_REMOTE=1 is
 * set (and then requires https).
 */
import { schema, buildSession } from './lib/student'
import { proceduralRecipes } from './lib/scenarios'
import { computeProvenance } from '../../src/lib/provenance'
import { requireSimTarget } from '../sim/targetGuard'

const API = process.env.API ?? 'http://localhost:3001'
requireSimTarget(API) // before any request: loopback only unless DRAFTTRACE_SIM_ALLOW_REMOTE=1
const TOKEN = process.argv[2]
const STUDENTS = Number(process.argv[3] ?? 80)
const WRITE_WINDOW_S = Number(process.argv[4] ?? 120)
const SUBMIT_BURST_S = Number(process.argv[5] ?? 30)
const BATCH = 200

if (!TOKEN) {
  console.error('usage: quiz-load.ts <entryToken> [students] [writeWindowSec] [submitBurstSec]')
  process.exit(2)
}

type Sample = { ms: number; ok: boolean; status: number; kind: string }
const samples: Sample[] = []

function makeClient() {
  const jar = new Map<string, string>()
  const cookie = () => [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
  async function call(path: string, opts: { method?: string; body?: string; kind?: string } = {}) {
    const t0 = performance.now()
    let status = 0
    try {
      const res = await fetch(API + path, {
        method: opts.method ?? 'GET',
        redirect: 'manual',
        headers: { 'content-type': 'application/json', ...(jar.size ? { cookie: cookie() } : {}) },
        body: opts.body,
      })
      status = res.status
      for (const c of res.headers.getSetCookie?.() ?? []) {
        const pair = c.split(';')[0]
        const i = pair.indexOf('=')
        if (i > 0) jar.set(pair.slice(0, i), pair.slice(i + 1))
      }
      const txt = await res.text()
      samples.push({ ms: performance.now() - t0, ok: status < 400, status, kind: opts.kind ?? path })
      try { return JSON.parse(txt) } catch { return txt }
    } catch {
      samples.push({ ms: performance.now() - t0, ok: false, status: status || -1, kind: opts.kind ?? path })
      return null
    }
  }
  return { call }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const pct = (arr: number[], p: number) => {
  if (!arr.length) return 0
  const s = arr.slice().sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]
}

function finalDocFor(events: unknown[]) {
  const prov = computeProvenance(schema, [], events as never)
  const doc = prov.finalDoc
  return { content: doc.toJSON(), plainText: doc.textBetween(0, doc.content.size, '\n') }
}

const FIRST = ['Alex', 'Sam', 'Jordan', 'Riley', 'Casey', 'Morgan', 'Avery', 'Quinn', 'Dana', 'Reese']
const LAST = ['Nguyen', 'Patel', 'Garcia', 'Kim', 'Okafor', 'Smith', 'Chen', 'Lopez', 'Haddad', 'Ivanov']

async function oneStudent(i: number, events: Array<Record<string, unknown>>, doc: { content: unknown; plainText: string }) {
  const c = makeClient()
  const name = `${FIRST[i % 10]} ${LAST[Math.floor(i / 10) % 10]} ${i}`

  await c.call(`/api/quiz/${TOKEN}/enter`, { method: 'POST', body: '{}', kind: 'enter' })
  const started = await c.call(`/api/quiz/${TOKEN}/start`, {
    method: 'POST', body: JSON.stringify({ name }), kind: 'start',
  })
  const sid = started?.session?.id
  if (!sid) return { i, ok: false, reason: 'no session' }
  if (!started?.session?.deadlineAt) return { i, ok: false, reason: 'no deadline set' }

  // clientSeq exactly like the real recorder: time-based base + counter.
  const seqBase = Date.now() * 1000 + i
  const withSeq = events.map((e, j) => ({ ...e, clientSeq: seqBase + j }))

  let acked = 0
  const nBatches = Math.ceil(withSeq.length / BATCH)
  const gap = (WRITE_WINDOW_S * 1000) / Math.max(1, nBatches)
  let retriedOnce = false
  for (let b = 0; b < nBatches; b++) {
    await sleep(gap * (0.7 + Math.random() * 0.6))
    const chunk = withSeq.slice(b * BATCH, (b + 1) * BATCH)
    const r = await c.call(`/api/sessions/${sid}/events`, {
      method: 'POST', body: JSON.stringify({ events: chunk }), kind: 'ingest',
    })
    acked += r?.ingested ?? 0
    // One student in ~10 re-sends a batch verbatim — the retry a flaky network
    // produces. The server must ack 0 new rows (idempotency, end to end).
    if (!retriedOnce && i % 10 === 0 && b === 1) {
      retriedOnce = true
      const rr = await c.call(`/api/sessions/${sid}/events`, {
        method: 'POST', body: JSON.stringify({ events: chunk }), kind: 'retry',
      })
      if ((rr?.ingested ?? -1) !== 0) {
        console.error(`  !! idempotency broken for student ${i}: retry ingested ${rr?.ingested}`)
      }
    }
  }

  await sleep(Math.random() * SUBMIT_BURST_S * 1000)
  const sub = await c.call(`/api/sessions/${sid}/submit`, {
    method: 'POST',
    body: JSON.stringify({ content: doc.content, plainText: doc.plainText }),
    kind: 'submit',
  })
  const exp = await c.call(`/api/sessions/${sid}/export?format=txt`, { kind: 'export' })
  return {
    i, sid,
    ok: !!sub?.submission && typeof exp === 'string' && exp.includes(name.split(' ')[0]),
    acked, sent: withSeq.length,
  }
}

async function main() {
  console.log(`target: ${API} · token: ${TOKEN}`)
  console.log(`${STUDENTS} students · ${WRITE_WINDOW_S}s write window · ${SUBMIT_BURST_S}s submit burst\n`)

  const recipes = proceduralRecipes(4, 4242)
  const pool = recipes.map((r, i) => buildSession(r, 9000 + i)).filter((b) => b.events.length >= 400)
  const streams: Array<Array<Record<string, unknown>>> = []
  for (let i = 0; i < STUDENTS; i++) {
    streams.push(pool[i % pool.length].events.slice(0, 2200) as never)
  }
  const docs = streams.map(finalDocFor)
  console.log(`event streams ready: ${streams.reduce((s, e) => s + e.length, 0)} events total\n`)

  const t0 = performance.now()
  const results = await Promise.all(streams.map((ev, i) => oneStudent(i, ev, docs[i])))
  const wall = (performance.now() - t0) / 1000

  console.log('request latency by phase')
  console.log('  phase     n      p50     p95     p99     max   errors')
  const byKind = new Map<string, Sample[]>()
  for (const s of samples) {
    if (!byKind.has(s.kind)) byKind.set(s.kind, [])
    byKind.get(s.kind)!.push(s)
  }
  for (const kind of ['enter', 'start', 'ingest', 'retry', 'submit', 'export']) {
    const arr = byKind.get(kind) ?? []
    if (!arr.length) continue
    const ms = arr.map((a) => a.ms)
    const errs = arr.filter((a) => !a.ok).length
    console.log(
      `  ${kind.padEnd(7)} ${String(arr.length).padStart(4)}   ${pct(ms, 50).toFixed(0).padStart(5)}   ${pct(ms, 95).toFixed(0).padStart(5)}   ${pct(ms, 99).toFixed(0).padStart(5)}   ${Math.max(...ms).toFixed(0).padStart(5)}   ${String(errs).padStart(6)}`,
    )
  }

  const failed = results.filter((r) => !r.ok)
  const ackMismatch = results.filter((r) => r.ok && r.acked !== r.sent)
  console.log(`\nwall clock: ${wall.toFixed(1)}s`)
  console.log(`students completed (submit + export verified): ${results.length - failed.length}/${STUDENTS}`)
  console.log(`students with acked != sent: ${ackMismatch.length}`)
  if (failed.length) console.log('failures:', failed.slice(0, 5))
  const errs = samples.filter((s) => !s.ok)
  if (errs.length) {
    const byStatus = new Map<number, number>()
    for (const e of errs) byStatus.set(e.status, (byStatus.get(e.status) ?? 0) + 1)
    console.log('failed requests by status:', [...byStatus.entries()].map(([s, n]) => `${s}×${n}`).join(' '))
  }
  console.log(errs.length === 0 && failed.length === 0 && ackMismatch.length === 0 ? '\nPASS — no errors, all events acknowledged' : '\nFAIL — see above')
}

main()
