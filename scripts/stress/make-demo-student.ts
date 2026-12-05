/**
 * Seed ONE believable "hero" demo submission that exercises ALL FOUR origins
 * (typed / in-app AI / cited paste / uncited paste) on the real assignment
 * "AI & Learning: A Short Reflection", by driving the REAL API the editor uses
 * (dev-login → session → events → source → submit). The essay is topic-coherent
 * and interleaved so Type Flow reads like an actual student wrote it.
 *
 * Everything here is invented for the demo: the student, the essay and the
 * "pasted" passages. The cited paste is this script's own one-sentence summary
 * attributed to Mollick and Mollick (2023), not a quotation from that paper.
 *
 * Run (server must be up on :3001):  npx tsx scripts/stress/make-demo-student.ts
 * Refuses a non-loopback API_BASE unless DRAFTTRACE_SIM_ALLOW_REMOTE=1.
 */
import { getSchema } from '@tiptap/core'
import { EditorState } from '@tiptap/pm/state'
import type { Schema } from '@tiptap/pm/model'
import { extensions } from '../../src/editor/extensions'
import { requireSimTarget } from '../sim/targetGuard'

const API = process.env.API_BASE ?? 'http://localhost:3001'
requireSimTarget(API) // before any request: loopback only unless DRAFTTRACE_SIM_ALLOW_REMOTE=1
// PROFILE=hero (default) → the AI-reflection with all four origins + deletions.
// PROFILE=prior → a mostly hand-typed earlier piece (gives the student a personal
//   baseline so the Versus "vs own previous work" beat populates). Pass ASSIGNMENT_ID.
const PROFILE = process.env.PROFILE ?? 'hero'
const ASSIGNMENT_ID = process.env.ASSIGNMENT_ID // the assignment to seed (its id in your database)
if (!ASSIGNMENT_ID) throw new Error('Set ASSIGNMENT_ID to the assignment to seed')
const HANDLE = process.env.DEMO_HANDLE ?? 'hannah-cole'
const schema = getSchema(extensions) as Schema

function rng(seed: number) {
  let s = seed >>> 0
  return () => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
}

type Op =
  | { kind: 'type'; text: string }
  | { kind: 'ai'; text: string }
  | { kind: 'paste'; text: string; cited: boolean }
  | { kind: 'delete'; match: string }

// A coherent reflection on AI & learning, interleaved across origins — with two
// genuine revisions (typed lines the student writes, then deletes) so the
// "Show deletions" strikethrough in Type Flow has real line-level content.
const OPS: Op[] = [
  { kind: 'type', text: 'When I first started using AI tools for my coursework, I assumed they would basically do the work for me. What actually happened was more complicated, and honestly a little uncomfortable to admit. ' },
  { kind: 'type', text: 'At first I planned to just let the model write the whole reflection and lightly edit the result. ' },
  { kind: 'delete', match: 'At first I planned to just let the model write the whole reflection and lightly edit the result. ' },
  { kind: 'paste', cited: true, text: 'As Mollick and Mollick (2023) argue, the most effective classroom uses of AI position the tool as a coach and a teammate rather than a substitute for student effort. ' },
  { kind: 'type', text: 'I noticed that when I let the model draft a whole paragraph, I understood the material less, not more. So this semester I tried to use it differently. ' },
  { kind: 'ai', text: 'A useful way to frame this is as a shift from treating AI as an answer engine to treating it as a thinking partner that pressure-tests your reasoning. ' },
  { kind: 'type', text: 'The hardest part was being honest with myself about which ideas were actually mine and which ones I had simply borrowed from somewhere else. ' },
  { kind: 'delete', match: ' and which ones I had simply borrowed from somewhere else' },
  { kind: 'paste', cited: false, text: 'Generative AI can produce fluent, well-structured text on almost any topic within seconds, which is exactly why disclosure matters. ' },
  { kind: 'type', text: 'Looking back, the tool was most useful when it forced me to defend my own thinking, not when it quietly replaced it. ' },
]

// An earlier, mostly hand-typed piece (one cited quote, no AI, no uncited paste) —
// so the student's personal baseline shows a clear shift in process over time.
const PRIOR_OPS: Op[] = [
  { kind: 'type', text: 'This week’s reading on attention matched my own experience studying. I used to keep my phone on the desk and tell myself I could ignore it, which never really worked. ' },
  { kind: 'type', text: 'Once I started leaving it in another room, I could actually hold an idea long enough to question it instead of just reacting to it. ' },
  { kind: 'paste', cited: true, text: 'Sana, Weston, and Cepeda (2013) found that laptop multitasking lowers comprehension for the user and for nearby peers in the same room. ' },
  { kind: 'type', text: 'That stuck with me because it is not only about my own focus but about the people around me. So I have started treating attention as something I protect, not something I spend. ' },
  { kind: 'type', text: 'If anything, the reading made me more deliberate about when I let technology into my study sessions at all. ' },
]

const OPS_FOR = PROFILE === 'prior' ? PRIOR_OPS : OPS

function buildSession(seed: number) {
  const r = rng(seed)
  let state = EditorState.create({ schema })
  let now = 1000
  const events: Array<{ ts: number; source: string; delta: number; steps: unknown[]; pastedTextLen?: number }> = []
  let citedPasteTs: number | null = null

  const endPos = () => state.doc.content.size - 1
  const emit = (tr: import('@tiptap/pm/state').Transaction, source: string, pastedTextLen?: number) => {
    const before = state.doc.nodeSize
    state = state.apply(tr)
    events.push({ ts: now, source, delta: state.doc.nodeSize - before, steps: tr.steps.map((s) => s.toJSON()), pastedTextLen })
  }
  const gap = () => Math.max(28, 130 * Math.exp((r() * 2 - 1) * 0.9)) // human keystroke variance
  const typeText = (text: string) => {
    for (let i = 0; i < text.length; i++) {
      if (text[i] === ' ' && r() < 0.13) now += 1400 + r() * 1300       // planning pause before a word
      // realistic correction: type a stray char, then delete it (net text UNCHANGED — clean final doc, real deletion in history)
      if (r() < 0.05 && i > 2 && text[i] !== ' ') {
        const stray = 'etaoinshrdlu'[Math.floor(r() * 12)]
        now += gap(); emit(state.tr.insertText(stray, endPos()), 'input')
        now += gap() + 70; emit(state.tr.delete(endPos() - 1, endPos()), 'input')
      }
      now += gap()
      emit(state.tr.insertText(text[i], endPos()), 'input')
    }
  }
  const pasteText = (text: string, cited: boolean) => {
    now += 900 + r() * 700
    emit(state.tr.insertText(text, endPos()), 'paste', text.length)
    if (cited) citedPasteTs = now
  }
  const aiInsert = (text: string) => {
    now += 1300 + r() * 900
    emit(state.tr.insertText(text, endPos()), 'ai', text.length)
  }
  const deleteMatch = (match: string) => {
    const docText = state.doc.textBetween(0, state.doc.content.size, '')
    const at = docText.indexOf(match)
    if (at < 0) { console.warn('delete: no match for', JSON.stringify(match.slice(0, 30))); return }
    now += 700 + r() * 1100 // a beat of reconsidering before revising
    const from = at + 1, to = from + match.length // +1: text starts at pos 1 in a single paragraph
    emit(state.tr.delete(from, to), 'input')
  }

  for (const op of OPS_FOR) {
    if (op.kind === 'type') typeText(op.text)
    else if (op.kind === 'ai') aiInsert(op.text)
    else if (op.kind === 'paste') pasteText(op.text, op.cited)
    else if (op.kind === 'delete') deleteMatch(op.match)
  }
  const plainText = state.doc.textBetween(0, state.doc.content.size, '\n')
  return { events, content: state.doc.toJSON(), plainText, citedPasteTs }
}

// ── tiny cookie-aware fetch ──
let COOKIE = ''
async function call(path: string, init?: RequestInit & { raw?: boolean }) {
  const res = await fetch(API + path, {
    redirect: 'manual',
    headers: { 'Content-Type': 'application/json', ...(COOKIE ? { Cookie: COOKIE } : {}), ...(init?.headers ?? {}) },
    ...init,
  })
  const sc = (res.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie?.() ?? []
  if (sc.length) COOKIE = sc.map((c) => c.split(';')[0]).join('; ')
  if (res.status >= 400) throw new Error(`${path} → ${res.status} ${await res.text().catch(() => '')}`)
  if (init?.raw) return res
  const txt = await res.text()
  try { return txt ? JSON.parse(txt) : {} } catch { return txt }
}

async function main() {
  const { events, content, plainText, citedPasteTs } = buildSession(4242)
  console.log(`built session: ${events.length} events, ${plainText.length} chars, citedPasteTs=${citedPasteTs}`)

  await call(`/api/auth/dev-login?handle=${HANDLE}&role=student`, { raw: true })
  console.log('logged in as', HANDLE, '· cookie len', COOKIE.length)

  const { session } = await call(`/api/sessions/assignment/${ASSIGNMENT_ID}`, { method: 'POST', body: '{}' })
  const sid = session.id
  console.log('session:', sid)

  for (let i = 0; i < events.length; i += 400) {
    const batch = events.slice(i, i + 400)
    const r = await call(`/api/sessions/${sid}/events`, { method: 'POST', body: JSON.stringify({ events: batch }) })
    console.log(`  posted events ${i}..${i + batch.length} → ingested ${r.ingested}`)
  }

  if (citedPasteTs != null) {
    await call(`/api/sessions/${sid}/sources`, {
      method: 'POST',
      body: JSON.stringify({
        pasteTs: Math.trunc(citedPasteTs), sourceType: 'paper', usage: 'paraphrased',
        title: 'Assigning AI: Seven Approaches for Students, with Prompts',
        authors: 'Mollick, E. & Mollick, L.', publishedAt: '2023',
        note: 'Paraphrased in paragraph 1.',
      }),
    })
    console.log('  attached cited source')
  }

  const sub = await call(`/api/sessions/${sid}/submit`, {
    method: 'POST',
    body: JSON.stringify({
      content, plainText,
      disclosure: { usedAI: true, aiDetails: 'Used the in-app assistant to reframe one point.', pastedExternal: true, pasteDetails: 'One cited quote; one sentence I pasted and forgot to attribute.', selfOnly: false, skipped: false, answeredAt: new Date(0).toISOString() },
    }),
  })
  console.log('submitted. metricsReady =', sub.metricsReady, '· session', sid)
  console.log('SESSION_ID=' + sid)
}

main().catch((e) => { console.error(e); process.exit(1) })
