/**
 * Load test for the classroom pilot: N students writing SIMULTANEOUSLY for a
 * fixed window, then all submitting in a burst.
 *
 * This exists because no load test had ever been run against this system, and
 * the pilot is a single irreplaceable event. It drives the REAL HTTP API, so it
 * exercises Express, the pg pool, and Postgres — not just the engine.
 *
 *   npx tsx scripts/stress/pilot-load.ts [students] [writeWindowSec] [submitBurstSec]
 *   DRAFTTRACE_SIM_ALLOW_REMOTE=1 API=https://... npx tsx scripts/stress/pilot-load.ts 80 120 30
 *
 * Defaults model the planned pilot compressed in time: 80 students, a 120s
 * write window (real event volume, played faster than the real 15 minutes so
 * the test is quick), then all submits inside 30s.
 *
 * NOTE ON WHAT THIS MEASURES: run against localhost it measures this machine.
 * Point API= at the real deployment to measure the real deployment — and run it
 * from somewhere with more bandwidth than a laptop if you do.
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
const STUDENTS = Number(process.argv[2] ?? 80)
const WRITE_WINDOW_S = Number(process.argv[3] ?? 120)
const SUBMIT_BURST_S = Number(process.argv[4] ?? 30)
const BATCH = 200 // matches the client's MAX_BUFFER_BEFORE_FLUSH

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
    } catch (err) {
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

/** The final document, as the real client would send it at submit time. */
function finalDocFor(events: any[]) {
  const prov = computeProvenance(schema, [], events)
  const doc = prov.finalDoc
  return { content: doc.toJSON(), plainText: doc.textBetween(0, doc.content.size, '\n') }
}

async function oneStudent(i: number, events: any[], doc: { content: unknown; plainText: string }) {
  const c = makeClient()
  // Minute zero: everyone signs in and creates a session at once.
  await c.call(`/api/auth/dev-login?handle=load-${i}&role=student`, { kind: 'login' })
  const created = await c.call('/api/sessions', {
    method: 'POST', body: JSON.stringify({ title: `load-${i}` }), kind: 'create-session',
  })
  const sid = created?.session?.id
  if (!sid) return { i, ok: false, reason: 'no session created' }

  // Spread this student's batches across the write window, as the editor does.
  const nBatches = Math.ceil(events.length / BATCH)
  const gap = (WRITE_WINDOW_S * 1000) / Math.max(1, nBatches)
  for (let b = 0; b < nBatches; b++) {
    await sleep(gap * (0.7 + Math.random() * 0.6)) // jitter, so they don't march in lockstep
    await c.call(`/api/sessions/${sid}/events`, {
      method: 'POST',
      body: JSON.stringify({ events: events.slice(b * BATCH, (b + 1) * BATCH) }),
      kind: 'ingest',
    })
  }

  // The bell: everyone submits inside the burst window.
  await sleep(Math.random() * SUBMIT_BURST_S * 1000)
  const res = await c.call(`/api/sessions/${sid}/submit`, {
    method: 'POST',
    body: JSON.stringify({ content: doc.content, plainText: doc.plainText, disclosure: {} }),
    kind: 'submit',
  })
  return { i, ok: !!res, sid }
}

async function main() {
  console.log(`target: ${API}`)
  console.log(`simulating ${STUDENTS} students · ${WRITE_WINDOW_S}s write window · ${SUBMIT_BURST_S}s submit burst\n`)

  // Pre-generate realistic event streams, trimmed to roughly a one-page answer.
  const recipes = proceduralRecipes(4, 4242)
  const pool = recipes.map((r, i) => buildSession(r, 9000 + i)).filter((b) => b.events.length >= 400)
  const streams: any[][] = []
  for (let i = 0; i < STUDENTS; i++) {
    const b = pool[i % pool.length]
    streams.push(b.events.slice(0, 2200)) // ~one page of writing
  }
  const totalEvents = streams.reduce((s, e) => s + e.length, 0)
  console.log(`event streams ready: ${totalEvents} events total, ~${Math.round(totalEvents / STUDENTS)} per student\n`)

  const t0 = performance.now()
  const docs = streams.map(finalDocFor)
  console.log(`final documents built: median ${Math.round(docs.map((d) => d.plainText.length).sort((a, b) => a - b)[Math.floor(docs.length / 2)])} chars\n`)
  const results = await Promise.all(streams.map((ev, i) => oneStudent(i, ev, docs[i])))
  const wall = (performance.now() - t0) / 1000

  const byKind = new Map<string, Sample[]>()
  for (const s of samples) {
    if (!byKind.has(s.kind)) byKind.set(s.kind, [])
    byKind.get(s.kind)!.push(s)
  }

  console.log('request latency by phase')
  console.log('  phase            n      p50     p95     p99     max   errors')
  console.log('  -------------  ----   -----   -----   -----   -----   ------')
  for (const kind of ['login', 'create-session', 'ingest', 'submit']) {
    const arr = byKind.get(kind) ?? []
    if (!arr.length) continue
    const ms = arr.map((a) => a.ms)
    const errs = arr.filter((a) => !a.ok).length
    console.log(
      `  ${kind.padEnd(13)} ${String(arr.length).padStart(5)}   ${pct(ms, 50).toFixed(0).padStart(5)}   ${pct(ms, 95).toFixed(0).padStart(5)}   ${pct(ms, 99).toFixed(0).padStart(5)}   ${Math.max(...ms).toFixed(0).padStart(5)}   ${String(errs).padStart(6)}`,
    )
  }

  const failed = results.filter((r) => !r.ok)
  const errs = samples.filter((s) => !s.ok)
  console.log(`\nwall clock: ${wall.toFixed(1)}s`)
  console.log(`students completed: ${results.length - failed.length}/${STUDENTS}`)
  console.log(`failed requests: ${errs.length}/${samples.length}`)
  if (errs.length) {
    const byStatus = new Map<number, number>()
    for (const e of errs) byStatus.set(e.status, (byStatus.get(e.status) ?? 0) + 1)
    console.log('  by status:', [...byStatus.entries()].map(([s, n]) => `${s}×${n}`).join(' '))
  }
  console.log(errs.length === 0 && failed.length === 0 ? '\nPASS — no errors' : '\nFAIL — see above')
}

main()
