/**
 * End-to-end LIVE-pipeline evaluation.
 *
 * The offline benchmark (run.ts) drives the provenance engine in-process. This
 * harness instead replays each recipe-generated student session through the
 * REAL running server over HTTP — dev-login -> create session -> POST events
 * (batched, as the editor does) -> POST sources -> submit — then reads the
 * session back through the instructor API and checks two things:
 *
 *   (1) FIDELITY: the event stream round-trips through ingest + Postgres +
 *       retrieval with no loss or corruption, so provenance recomputed from the
 *       stored log is identical to the in-process result.
 *   (2) ACCURACY: that stored-log provenance still matches ground truth
 *       (composition TV distance, verdict band), end to end.
 *
 *   npx tsx scripts/stress/e2e-live.ts [perCategory]     (default 5)
 *   DRAFTTRACE_SIM_ALLOW_REMOTE=1 API=https://<your-host> ... (defaults to http://localhost:3001)
 *
 * Purpose and target: this is a load / end-to-end test of DraftTrace's
 * recording pipeline with synthetic students, for a deployment you operate.
 * It refuses any non-loopback target unless DRAFTTRACE_SIM_ALLOW_REMOTE=1 is
 * set (and then requires https).
 */
import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { schema, buildSession, bandFromComposition, type Recipe, type Origin } from './lib/student'
import { proceduralRecipes, adversarialScenarios } from './lib/scenarios'
import { computeProvenance } from '../../src/lib/provenance'
import { buildInstructorReport } from '../../src/lib/instructorReport'
import { deriveVerdict } from '../../src/lib/verdict'
import { requireSimTarget } from '../sim/targetGuard'

const API = process.env.API ?? 'http://localhost:3001'
requireSimTarget(API) // before any request: loopback only unless DRAFTTRACE_SIM_ALLOW_REMOTE=1
const perCategory = Number(process.argv[2] ?? 5)
const ENGINE_KEYS: Origin[] = ['typed', 'ai', 'cited', 'uncited']
const CAT_KEY: Record<Origin, string> = {
  typed: 'typed', ai: 'internal_ai', cited: 'external_attributed', uncited: 'external_unattributed',
}

function makeClient() {
  const jar = new Map<string, string>()
  const cookie = () => [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
  async function call(path: string, opts: { method?: string; body?: string; raw?: boolean } = {}) {
    const res = await fetch(API + path, {
      method: opts.method ?? 'GET',
      redirect: 'manual',
      headers: { 'content-type': 'application/json', ...(jar.size ? { cookie: cookie() } : {}) },
      body: opts.body,
    })
    for (const c of res.headers.getSetCookie?.() ?? []) {
      const pair = c.split(';')[0]
      const i = pair.indexOf('=')
      if (i > 0) jar.set(pair.slice(0, i), pair.slice(i + 1))
    }
    if (opts.raw) return res
    const txt = await res.text()
    try { return JSON.parse(txt) } catch { return txt }
  }
  return { call }
}

async function driveOne(rec: Recipe, seed: number) {
  const built = buildSession(rec, seed)
  const stu = makeClient()
  await stu.call(`/api/auth/dev-login?handle=e2e-${rec.id.slice(0, 20)}&role=student`, { raw: true })
  const { session } = await stu.call('/api/sessions', { method: 'POST', body: JSON.stringify({ title: rec.id }) })
  const sid = session.id
  for (let i = 0; i < built.events.length; i += 200) {
    await stu.call(`/api/sessions/${sid}/events`, {
      method: 'POST', body: JSON.stringify({ events: built.events.slice(i, i + 200) }),
    })
  }
  for (const s of built.sources) {
    await stu.call(`/api/sessions/${sid}/sources`, {
      method: 'POST',
      body: JSON.stringify({ pasteTs: Math.trunc((s as any).pasteTs), sourceType: (s as any).sourceType ?? 'paper', usage: (s as any).usage ?? 'quoted', title: 'reference' }),
    })
  }
  await stu.call(`/api/sessions/${sid}/submit`, { method: 'POST', body: JSON.stringify({ disclosure: rec.disclosure ?? {} }) })

  // read back through the instructor API
  const ins = makeClient()
  await ins.call(`/api/auth/dev-login?handle=e2e-instr&role=instructor`, { raw: true })
  const detail = await ins.call(`/api/instructor/sessions/${sid}`)
  const retrEvents = detail.events ?? []
  const retrSources = detail.sources ?? []

  // (1) fidelity: in-process vs live-round-tripped provenance
  const offProv = computeProvenance(schema, [], built.events as any)
  const offRep = buildInstructorReport(offProv, built.sources)
  const liveProv = computeProvenance(schema, [], retrEvents as any)
  const liveRep = buildInstructorReport(liveProv, retrSources)
  const share = (rep: any, o: Origin) => rep.categories.find((c: any) => c.key === CAT_KEY[o])?.pct ?? 0
  const fidelityErr = Math.max(...ENGINE_KEYS.map((o) => Math.abs(share(offRep, o) - share(liveRep, o))))
  const eventsMatch = retrEvents.length === built.events.length

  // (2) accuracy vs ground truth (from the live-stored log)
  const totalTruth = ENGINE_KEYS.reduce((s, k) => s + built.truth[k], 0)
  const shareTruth = (o: Origin) => (totalTruth > 0 ? built.truth[o] / totalTruth : 0)
  const tv = 0.5 * ENGINE_KEYS.reduce((s, o) => s + Math.abs(share(liveRep, o) - shareTruth(o)), 0)
  const provErr = Math.max(...ENGINE_KEYS.map((o) => Math.abs(share(liveRep, o) - shareTruth(o))))
  const v = deriveVerdict(liveRep)
  const bands = rec.expectedBand ?? bandFromComposition(rec) ?? []
  const verdictOK = bands.length === 0 || bands.includes(v.verdict as any)

  return { id: rec.id, source: rec.source ?? 'procedural', sent: built.events.length, got: retrEvents.length, eventsMatch, fidelityErr, tv, provErr, verdict: v.verdict, verdictOK }
}

async function main() {
  const recipes: Recipe[] = [...proceduralRecipes(perCategory), ...adversarialScenarios()]
  const dir = 'benchmark/recipes'
  if (existsSync(dir)) {
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.json'))) {
      try { const r = JSON.parse(readFileSync(join(dir, f), 'utf8')) as Recipe; r.source = 'llm'; r.expectedBand = bandFromComposition(r); recipes.push(r) } catch {}
    }
  }
  console.log(`E2E LIVE against ${API} — ${recipes.length} sessions\n`)
  const rows: any[] = []
  let i = 0
  for (const rec of recipes) {
    try { rows.push(await driveOne(rec, 70000 + i * 13)) }
    catch (e) { rows.push({ id: rec.id, source: rec.source, error: String(e).slice(0, 80) }) }
    i++
    if (i % 20 === 0) console.log(`  ...${i}/${recipes.length}`)
  }
  const ok = rows.filter((r) => !r.error)
  const errs = rows.filter((r) => r.error)
  const fidOK = ok.filter((r) => r.eventsMatch && r.fidelityErr < 1e-9).length
  const verdOK = ok.filter((r) => r.verdictOK).length
  const tvMax = Math.max(...ok.map((r) => r.tv))
  const tvMean = ok.reduce((s, r) => s + r.tv, 0) / ok.length
  console.log(`\n=== E2E LIVE-PIPELINE RESULTS (${ok.length} ok, ${errs.length} errored) ===`)
  console.log(`event-stream fidelity (live == in-process, 0 loss): ${fidOK}/${ok.length}`)
  console.log(`provenance vs ground truth: TV mean ${tvMean.toFixed(4)} / max ${tvMax.toFixed(4)}`)
  console.log(`verdict-band accuracy (end-to-end):                 ${verdOK}/${ok.length}`)
  const mism = ok.filter((r) => !r.eventsMatch || r.fidelityErr >= 1e-9 || !r.verdictOK)
  console.log(`\n--- discrepancies (${mism.length}) ---`)
  for (const r of mism.slice(0, 20)) console.log(`  ${r.id}: sent=${r.sent} got=${r.got} fidErr=${r.fidelityErr?.toFixed(4)} tv=${r.tv?.toFixed(3)} verdict=${r.verdict} ok=${r.verdictOK}`)
  for (const r of errs.slice(0, 10)) console.log(`  ERR ${r.id}: ${r.error}`)
  // machine-readable
  const fs = await import('node:fs')
  fs.mkdirSync('benchmark/e2e', { recursive: true })
  fs.writeFileSync('benchmark/e2e/results.jsonl', rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
  console.log(`\nwrote benchmark/e2e/results.jsonl`)
}
main()
