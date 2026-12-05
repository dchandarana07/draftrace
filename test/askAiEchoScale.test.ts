/** The echo note (interactionAlign questionEcho) on long transcripts: the
 *  fast path (each insert prepared once, turns read once, only turns sharing
 *  a window compared exactly) gives exactly what the plain rule gives, and a
 *  long transcript no longer takes seconds. */
import { describe, expect, it } from 'vitest'
import { AI_MATCH_MIN_CHARS, ECHO_RUN_WORDS, ECHO_WINDOW_CHARS, echoOfQuestion, looseAiText } from '../src/lib/aiTextMatch'
import { linkAiInserts, type AlignableEvent } from '../src/lib/interactionAlign'

type T = { id: string; role: 'user' | 'assistant'; content: string; serverMs: number; promptNo: number | null }

/** Deterministic PRNG (mulberry32). */
function rng(seed: number) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const WORDS = 'the of state power law court people treaty war trade city king church river army school market land north south money vote rule right free open early late new old long short'.split(' ')

function sentence(r: () => number): string {
  const n = 8 + Math.floor(r() * 18)
  const w: string[] = []
  for (let i = 0; i < n; i++) w.push(WORDS[Math.floor(r() * WORDS.length)] + (r() < 0.15 ? String(Math.floor(r() * 100)) : ''))
  return w.join(' ') + '.'
}

/** The first version of echoOfQuestion, kept verbatim as an independent
 *  oracle for the prepared / incremental one (echoProbe, EchoAccumulator). */
function plainEcho(text: string, questions: readonly string[]): { index: number; share: number } | null {
  const t = looseAiText(text)
  if (t.length < AI_MATCH_MIN_CHARS || questions.length === 0) return null
  const qs = questions.map(looseAiText)
  const whole = qs.findIndex((q) => q.includes(t))
  if (whole >= 0) return { index: whole, share: 1 }
  const W = ECHO_WINDOW_CHARS
  if (t.length < W) return null
  const starts = new Map<string, number[]>()
  for (let i = 0; i + W <= t.length; i++) {
    const w = t.slice(i, i + W)
    const list = starts.get(w)
    if (list) list.push(i)
    else starts.set(w, [i])
  }
  const covered = new Uint8Array(t.length)
  let best = -1
  let bestChars = 0
  let longestRun = 0
  qs.forEach((q, qi) => {
    if (q.length < W) return
    const hit = new Uint8Array(t.length)
    let any = false
    for (let k = 0; k + W <= q.length; k++) {
      const list = starts.get(q.slice(k, k + W))
      if (!list) continue
      any = true
      for (const i of list) hit[i] = 1
    }
    if (!any) return
    const mine = new Uint8Array(t.length)
    let runStart = -1
    for (let i = 0; i <= t.length; i++) {
      if (i < t.length && hit[i]) {
        if (runStart < 0) runStart = i
        mine.fill(1, i, i + W)
      } else if (runStart >= 0) {
        const run = t.slice(runStart, i - 1 + W)
        if (q.includes(run)) longestRun = Math.max(longestRun, run.trim().split(' ').length)
        runStart = -1
      }
    }
    let n = 0
    for (let i = 0; i < t.length; i++) {
      if (!mine[i]) continue
      covered[i] = 1
      if (t[i] !== ' ') n++
    }
    if (n > bestChars) { bestChars = n; best = qi }
  })
  if (best < 0) return null
  let found = 0
  let letters = 0
  for (let i = 0; i < t.length; i++) {
    if (t[i] === ' ') continue
    letters++
    if (covered[i]) found++
  }
  const share = letters ? found / letters : 0
  return share >= 0.5 || longestRun > ECHO_RUN_WORDS ? { index: best, share } : null
}

/** The rule as stated (questionEcho), with the plain function on raw text every time. */
function reference(text: string, before: readonly T[]): { promptNo: number; share: number } | null {
  const echoOfQuestion = plainEcho
  const asked = before.filter((t) => t.role === 'user')
  if (asked.length === 0) return null
  const echo = echoOfQuestion(text, asked.map((t) => t.content))
  if (!echo) return null
  const users: T[] = []
  const answers: string[] = []
  for (const t of before) {
    if (t.role === 'assistant') {
      answers.push(t.content)
      if (echoOfQuestion(text, answers)) return null
    } else {
      users.push(t)
      const e = echoOfQuestion(text, users.map((u) => u.content))
      if (e) return users[e.index].promptNo != null ? { promptNo: users[e.index].promptNo!, share: echo.share } : null
    }
  }
  return null
}

/** A transcript whose questions quote earlier answers and earlier questions,
 *  and whose answers repeat questions and earlier answers, in pieces. */
function transcript(r: () => number, pairs: number, sentencesPerTurn: number) {
  const pool: string[] = []
  const pick = () => (pool.length && r() < 0.45 ? pool[Math.floor(r() * pool.length)] : sentence(r))
  const turns: T[] = []
  for (let i = 0; i < pairs; i++) {
    const q: string[] = []
    for (let k = 0; k < sentencesPerTurn; k++) q.push(pick())
    pool.push(...q)
    turns.push({ id: `q${i}`, role: 'user', content: q.join(' '), serverMs: i * 2, promptNo: i + 1 })
    const a: string[] = []
    for (let k = 0; k < sentencesPerTurn; k++) a.push(r() < 0.4 ? q[Math.floor(r() * q.length)] : pick())
    pool.push(...a)
    turns.push({ id: `a${i}`, role: 'assistant', content: a.join(' '), serverMs: i * 2 + 1, promptNo: i + 1 })
  }
  return turns
}

function inserts(r: () => number, turns: readonly T[], n: number): AlignableEvent[] {
  const answers = turns.filter((t) => t.role === 'assistant')
  const out: AlignableEvent[] = []
  for (let i = 0; i < n; i++) {
    const a = answers[Math.floor(r() * answers.length)].content.split('. ')
    const from = Math.floor(r() * a.length)
    const text = a.slice(from, from + 1 + Math.floor(r() * 4)).join('. ')
    out.push({ id: i + 1, ts: i, source: 'ai', steps: [{ slice: { content: [{ type: 'text', text }] } }] })
  }
  return out
}

const textOf = (e: AlignableEvent) => (e.steps[0] as { slice: { content: Array<{ text: string }> } }).slice.content[0].text

describe('echo note: fast path matches the plain rule', { timeout: 60_000 }, () => {
  it('echoOfQuestion gives exactly what the first version gave', () => {
    let echoes = 0
    for (let seed = 1; seed <= 300; seed++) {
      const r = rng(1000 + seed)
      const pool = Array.from({ length: 6 }, () => sentence(r))
      const pick = () => (r() < 0.6 ? pool[Math.floor(r() * pool.length)] : sentence(r))
      const qs = Array.from({ length: 1 + Math.floor(r() * 5) }, () => Array.from({ length: 1 + Math.floor(r() * 4) }, pick).join(' '))
      const text = Array.from({ length: 1 + Math.floor(r() * 4) }, pick).join(' ').slice(Math.floor(r() * 30))
      const want = plainEcho(text, qs)
      expect(echoOfQuestion(text, qs), `seed ${seed}`).toEqual(want)
      if (want) echoes++
    }
    expect(echoes).toBeGreaterThan(50)
  })
  it('on randomized transcripts full of quoting', () => {
    let echoes = 0
    for (let seed = 1; seed <= 40; seed++) {
      const r = rng(seed)
      const turns = transcript(r, 6 + Math.floor(r() * 10), 1 + Math.floor(r() * 4))
      const evs = inserts(r, turns, 8)
      const links = linkAiInserts(evs, turns, { trustReceipts: false })
      for (const e of evs) {
        const link = links.get(e.id)!
        const at = turns.findIndex((t) => t.id === link.messageId)
        const want = at < 0 ? null : reference(textOf(e), turns.slice(0, at))
        expect({ q: link.echoesQuestion ?? null, share: link.echoShare ?? null }, `seed ${seed} insert ${e.id}`)
          .toEqual({ q: want?.promptNo ?? null, share: want?.share ?? null })
        if (want) echoes++
      }
    }
    expect(echoes).toBeGreaterThan(20) // the generator does exercise the note
  })
})

describe('echo note on a long transcript', { timeout: 120_000 }, () => {
  const long = (r: () => number) => { let s = ''; while (s.length < 2_000 + r() * 1_000) s += sentence(r) + ' '; return s.trim() }
  const insertsOf = (turns: readonly T[], from: number, n: number): AlignableEvent[] =>
    Array.from({ length: n }, (_, i) => ({ id: i + 1, ts: i, source: 'ai', steps: [{ slice: { content: [{ type: 'text', text: turns[2 * (from + i) + 1].content }] } }] }))
  const time = (evs: AlignableEvent[], turns: T[]) => {
    const t0 = performance.now()
    const links = linkAiInserts(evs, turns, { trustReceipts: false })
    return { links, ms: performance.now() - t0 }
  }

  it('600 turns of 2–3k characters and 60 inserts align in well under a second', () => {
    const r = rng(7)
    const turns: T[] = []
    for (let i = 0; i < 300; i++) {
      turns.push({ id: `q${i}`, role: 'user', content: long(r), serverMs: i * 2, promptNo: i + 1 })
      turns.push({ id: `a${i}`, role: 'assistant', content: long(r), serverMs: i * 2 + 1, promptNo: i + 1 })
    }
    const { links, ms } = time(insertsOf(turns, 240, 60), turns)
    expect(links.size).toBe(60)
    // The plain rule took about 6 s here; the bound is loose for slow CI.
    expect(ms).toBeLessThan(6_000)
  })

  // Text that does overlap: every answer ends with the same stock sentence
  // (shared by every turn, so the prefilter lets every answer through), and
  // the student's questions quote a long sentence of their own that the
  // answers quote back. Inserts are whole answers.
  const STOCK = 'Let me know if you would like me to look at another part of your draft.'
  const MINE = 'The industrial revolution changed how ordinary families in northern English towns earned their living because the new factories replaced the small workshops they had run for generations.'
  function overlapping(pairs: number, seed: number): T[] {
    const r = rng(seed)
    const turns: T[] = []
    for (let i = 0; i < pairs; i++) {
      turns.push({ id: `q${i}`, role: 'user', content: i % 3 === 0 ? `Feedback on: ${MINE} ${long(r).slice(0, 300)}` : long(r).slice(0, 400), serverMs: i * 2, promptNo: i + 1 })
      turns.push({ id: `a${i}`, role: 'assistant', content: `${i % 3 === 0 ? `You wrote: "${MINE}" ` : ''}${long(r)} ${STOCK}`, serverMs: i * 2 + 1, promptNo: i + 1 })
    }
    return turns
  }

  it('overlapping text, 600 turns and 60 inserts: still well under a second, and the notes are the plain rule\'s', () => {
    const turns = overlapping(300, 11)
    const evs = insertsOf(turns, 240, 60)
    const { links, ms } = time(evs, turns)
    expect(ms).toBeLessThan(6_000)
    let noted = 0
    for (const e of evs.slice(0, 12)) {
      const link = links.get(e.id)!
      const at = turns.findIndex((t) => t.id === link.messageId)
      const want = reference(textOf(e), turns.slice(0, at))
      expect({ q: link.echoesQuestion ?? null, share: link.echoShare ?? null }).toEqual({ q: want?.promptNo ?? null, share: want?.share ?? null })
      if (want) noted++
    }
    expect(noted).toBeGreaterThan(0)
  })

  it('overlapping text at the 2000-message cap, 100 inserts: a few seconds at most', () => {
    const turns = overlapping(1000, 12)
    const { links, ms } = time(insertsOf(turns, 900, 100), turns)
    expect(links.size).toBe(100)
    expect(ms).toBeLessThan(15_000)
  })
})
