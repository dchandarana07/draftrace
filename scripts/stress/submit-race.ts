/**
 * Submit-vs-ingest race probe. For N students: start a quiz attempt, then
 * fire an event batch and the submit at the SAME instant, many times over.
 * Invariant under test: no event row may carry received_at later than the
 * session's submitted_at — a batch either lands before the seal (and is in
 * the record) or is refused with 409. Reports how many batches were refused
 * (expected: some) and, via the DB check the operator runs afterwards, how
 * many leaked (expected: zero).
 *
 *   API=http://localhost:8088 npx tsx scripts/stress/submit-race.ts <entryToken> [students=30]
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
const N = Number(process.argv[3] ?? 30)
if (!TOKEN) { console.error('usage: submit-race.ts <entryToken> [students]'); process.exit(2) }

function client() {
  const jar = new Map<string, string>()
  return async (path: string, init: { method?: string; body?: string } = {}) => {
    const res = await fetch(API + path, {
      method: init.method ?? 'GET', redirect: 'manual', body: init.body,
      headers: { 'content-type': 'application/json', ...(jar.size ? { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') } : {}) },
    })
    for (const c of res.headers.getSetCookie?.() ?? []) { const p = c.split(';')[0]; const i = p.indexOf('='); if (i > 0) jar.set(p.slice(0, i), p.slice(i + 1)) }
    const txt = await res.text()
    let json: unknown = null; try { json = JSON.parse(txt) } catch { /* text */ }
    return { status: res.status, json: json as Record<string, unknown> | null }
  }
}

async function main() {
  const recipe = proceduralRecipes(1, 777)[0]
  const built = buildSession(recipe, 9999)
  const events = built.events.slice(0, 600) as Array<Record<string, unknown>>
  const prov = computeProvenance(schema, [], events as never)
  const doc = { content: prov.finalDoc.toJSON(), plainText: prov.finalDoc.textBetween(0, prov.finalDoc.content.size, '\n') }

  let refused = 0, landedBeforeSeal = 0, submitted = 0, weird = 0
  const sessions: string[] = []
  await Promise.all(Array.from({ length: N }, async (_, i) => {
    const call = client()
    await call(`/api/quiz/${TOKEN}/enter`, { method: 'POST', body: '{}' })
    const st = await call(`/api/quiz/${TOKEN}/start`, { method: 'POST', body: JSON.stringify({ name: `Race Student ${i}` }) })
    const sid = (st.json?.session as { id?: string } | undefined)?.id
    if (!sid) { weird++; return }
    sessions.push(sid)
    const seqBase = Date.now() * 1000 + i * 1000
    // A first batch that definitely lands before any submit.
    await call(`/api/sessions/${sid}/events`, { method: 'POST', body: JSON.stringify({ events: events.slice(0, 300).map((e, j) => ({ ...e, clientSeq: seqBase + j })) }) })
    // Now: the race. Batch 2 and submit fired in the same tick.
    const batch2 = events.slice(300).map((e, j) => ({ ...e, clientSeq: seqBase + 300 + j }))
    const [ev, sub] = await Promise.all([
      call(`/api/sessions/${sid}/events`, { method: 'POST', body: JSON.stringify({ events: batch2 }) }),
      call(`/api/sessions/${sid}/submit`, { method: 'POST', body: JSON.stringify(doc) }),
    ])
    if (sub.status === 200) submitted++
    if (ev.status === 409) refused++
    else if (ev.status === 200) landedBeforeSeal++
    else weird++
  }))
  console.log(`students=${N} submitted=${submitted} batch2-landed-before-seal=${landedBeforeSeal} batch2-refused-409=${refused} other=${weird}`)
  console.log('Now verify on the box (must print 0):')
  console.log(`  select count(*) from events e join sessions s on s.id=e.session_id where s.submitted_at is not null and e.received_at > s.submitted_at;`)
  console.log('sessions:', sessions.length)
}
main()
