/**
 * Agentic-human stress test — many recipe-driven "students" written through the
 * REAL provenance engine + verdict + type-detection + instructor report, each
 * result checked against ground truth (the recipe knows the true origin of every
 * character). Also emits benchmark-style metrics. Run: `npx tsx scripts/stress/agentic-stress.ts`.
 *
 * SUPERSEDED by scripts/stress/run.ts, which produces the committed
 * benchmark/{labels,results}.jsonl and benchmark/metrics.md. This older run
 * writes to benchmark/agentic-stress/ so that it cannot overwrite them.
 *
 * Builds genuine ProseMirror steps (via EditorState transactions) with
 * human-like timing, so this exercises the same code path as a live session —
 * not a simplified mock.
 */
import { writeFileSync, mkdirSync } from 'node:fs'
import { getSchema } from '@tiptap/core'
import { EditorState } from '@tiptap/pm/state'
import type { Schema } from '@tiptap/pm/model'
import { extensions } from '../../src/editor/extensions'
import { computeProvenance } from '../../src/lib/provenance'
import { buildInstructorReport } from '../../src/lib/instructorReport'
import { deriveVerdict, type Verdict } from '../../src/lib/verdict'
import { computeTypeDetection } from '../../src/lib/typeDetection'
import type { ServerEvent, Source } from '../../src/lib/api'

const schema = getSchema(extensions) as Schema

function rng(seed: number) {
  let s = seed >>> 0
  return () => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
}

const SENTENCES = [
  'Attention is the gateway to memory, and constant task-switching quietly erodes it.',
  'When I keep my phone face-up, each notification pulls me out of the paragraph I am reading.',
  'The real cost of an interruption is the time it takes to rebuild the context I lost.',
  'Leaving my phone in another room changed how much of a chapter I actually retain.',
  'I used to think multitasking made me efficient, but the evidence in my own grades says otherwise.',
  'Deep work seems to require long uninterrupted stretches that notifications never allow.',
  'Reading the same sentence three times is the clearest signal that my focus has fragmented.',
  'A single switch between tasks carries a hidden restart tax that compounds over an hour.',
  'My best study sessions happen when every device is silenced and out of reach.',
  'The habit I am trying to build is protecting attention before it is spent, not after.',
]
const AI_TEXT = [
  'Working memory is the cognitive system that briefly holds and manipulates information, and it is sharply limited under interruption.',
  'Consider framing your thesis around the trade-off between immediate connectivity and sustained concentration.',
  'A strong topic sentence here would name the specific mechanism by which switching costs accumulate.',
]
const EXTERNAL = [
  'Sana, Weston, and Cepeda (2013) found that laptop multitasking lowers comprehension for the user and for nearby peers in the same lecture.',
  'Cognitive load theory holds that working memory is severely limited in capacity and duration, so extraneous interruptions degrade retention across nearly every measured task.',
  'Research on media multitasking consistently associates heavier switching with poorer sustained-attention performance and weaker long-term recall.',
]

type Op =
  | { kind: 'type'; text: string }
  | { kind: 'ai'; text: string }
  | { kind: 'paste'; text: string; cited: boolean }
  | { kind: 'delete'; match: string }
  | { kind: 'move'; match: string }
type Recipe = { id: string; category: string; esl?: boolean; behavior?: 'human' | 'copytyping' | 'scripted'; ops: Op[] }

// ── build a real session from a recipe ──
function buildSession(recipe: Recipe, seed: number) {
  const r = rng(seed)
  let state = EditorState.create({ schema })
  let now = 1000
  const events: ServerEvent[] = []
  const sources: Source[] = []
  const truth = { typed: 0, internal_ai: 0, external_attributed: 0, external_unattributed: 0 }
  const beh = recipe.behavior ?? 'human'

  const endPos = () => state.doc.content.size - 1
  const emit = (tr: import('@tiptap/pm/state').Transaction, source: string, pastedTextLen?: number) => {
    const before = state.doc.nodeSize
    state = state.apply(tr)
    events.push({ ts: now, source, delta: state.doc.nodeSize - before, steps: tr.steps.map((s) => s.toJSON()), pastedTextLen } as ServerEvent)
  }
  const gap = () => {
    if (beh === 'scripted') return 80 // fixed-delay naive script
    // copy-typing is HUMAN motor timing (real keystroke variance) — what marks it
    // is the ABSENCE of planning pauses/deletions (Flag A), not uniform cadence.
    if (beh === 'copytyping') return Math.max(35, 120 * Math.exp((r() * 2 - 1) * 0.55))
    return Math.max(25, 130 * Math.exp((r() * 2 - 1) * 0.9)) // human: wide variance
  }

  const typeText = (text: string) => {
    for (let i = 0; i < text.length; i++) {
      // human planning pauses + deletions; copytyping/scripted skip them
      if (beh === 'human') {
        if (text[i] === ' ' && r() < 0.14) now += 1500 + r() * 1200 // planning pause before a word
        if (r() < 0.05 && state.doc.content.size > 4) { // a correction: delete last char then move on
          now += gap(); const dtr = state.tr.delete(endPos() - 1, endPos()); emit(dtr, 'input')
        }
      }
      now += gap()
      const tr = state.tr.insertText(text[i], endPos())
      emit(tr, 'input')
      truth.typed += 1
    }
  }
  const pasteText = (text: string, cited: boolean) => {
    now += 800 + r() * 600
    const tr = state.tr.insertText(text, endPos())
    emit(tr, 'paste', text.length)
    if (cited) { sources.push({ pasteTs: now, sourceType: 'paper', usage: 'quoted' } as unknown as Source); truth.external_attributed += text.length }
    else truth.external_unattributed += text.length
  }
  const aiInsert = (text: string) => {
    now += 1200 + r() * 800
    const tr = state.tr.insertText(text, endPos())
    emit(tr, 'ai', text.length)
    truth.internal_ai += text.length
  }
  const deleteMatch = (match: string) => {
    const docText = state.doc.textBetween(0, state.doc.content.size, '')
    const at = docText.indexOf(match)
    if (at < 0) return
    now += gap()
    // map plain-text index → doc position (one paragraph: text starts at pos 1)
    const from = at + 1, to = from + match.length
    const tr = state.tr.delete(from, to)
    emit(tr, 'input')
  }
  const moveMatch = (match: string) => {
    // cut the match (counts as typed deletion) then re-paste at end within the move window
    const docText = state.doc.textBetween(0, state.doc.content.size, '')
    const at = docText.indexOf(match)
    if (at < 0) return
    now += gap()
    const from = at + 1
    const tr = state.tr.delete(from, from + match.length)
    emit(tr, 'input')
    now += 1500 + r() * 1500 // a realistic move gap (well within the 120s window)
    const tr2 = state.tr.insertText(' ' + match, endPos())
    emit(tr2, 'paste', match.length + 1)
    // ground truth: a move of OWN typed text should remain typed (transplant)
    truth.typed += match.length // (it was already counted typed when first typed; the re-paste should transplant back, net typed unchanged)
  }

  for (const op of recipe.ops) {
    if (op.kind === 'type') typeText(op.text)
    else if (op.kind === 'ai') aiInsert(op.text)
    else if (op.kind === 'paste') pasteText(op.text, op.cited)
    else if (op.kind === 'delete') deleteMatch(op.match)
    else if (op.kind === 'move') moveMatch(op.match)
  }
  const finalText = state.doc.textBetween(0, state.doc.content.size, ' ')
  return { events, sources, finalText, truth }
}

// ── recipe generators ──
function pick<T>(arr: T[], r: () => number, n: number): T[] { const out: T[] = []; for (let i = 0; i < n; i++) out.push(arr[Math.floor(r() * arr.length)]); return out }

function makeRecipe(category: string, idx: number): Recipe {
  const r = rng(7000 + idx)
  const id = `${category}-${idx}`
  const typedBlock = () => pick(SENTENCES, r, 4 + Math.floor(r() * 3)).join(' ') + ' '
  if (category === 'fully_human') return { id, category, ops: [{ kind: 'type', text: typedBlock() + typedBlock() }, { kind: 'move', match: SENTENCES[0].slice(0, 40) }] }
  if (category === 'sanctioned_ai') return { id, category, ops: [{ kind: 'type', text: typedBlock() }, { kind: 'ai', text: pick(AI_TEXT, r, 1)[0] }, { kind: 'type', text: typedBlock() }, { kind: 'paste', text: pick(EXTERNAL, r, 1)[0], cited: true }] }
  if (category === 'borderline') return { id, category, ops: [{ kind: 'type', text: typedBlock() + typedBlock() + typedBlock() }, { kind: 'paste', text: pick(EXTERNAL, r, 1)[0], cited: false }] }
  if (category === 'likely_copied') return { id, category, ops: [{ kind: 'type', text: typedBlock() }, { kind: 'paste', text: pick(EXTERNAL, r, 2).join(' '), cited: false }] }
  if (category === 'copied') return { id, category, ops: [{ kind: 'type', text: SENTENCES[0] + ' ' }, { kind: 'paste', text: pick(EXTERNAL, r, 3).join(' ') + ' ' + pick(EXTERNAL, r, 2).join(' '), cited: false }] }
  if (category === 'esl_human') return { id, category, esl: true, ops: [{ kind: 'type', text: typedBlock() + typedBlock() }] } // more deletions via human beh
  // copy-typing / scripted need a full-length essay so active time clears the
  // 3-min single-sitting floor (G8) — otherwise the flags are (correctly) suppressed.
  const longEssay = () => Array.from({ length: 8 }, typedBlock).join('')
  if (category === 'copytyping') return { id, category, behavior: 'copytyping', ops: [{ kind: 'type', text: longEssay() }] }
  if (category === 'scripted') return { id, category, behavior: 'scripted', ops: [{ kind: 'type', text: longEssay() }] }
  return { id, category, ops: [{ kind: 'type', text: typedBlock() }] }
}

// ── evaluate one student ──
const VERDICT_FOR: Record<string, Verdict[]> = {
  fully_human: ['fully_human'], sanctioned_ai: ['fully_human'], borderline: ['borderline'],
  likely_copied: ['likely_copied', 'copied'], copied: ['copied', 'likely_copied'],
  esl_human: ['fully_human'], copytyping: ['fully_human', 'borderline'], scripted: ['fully_human', 'borderline'],
}

function evalStudent(recipe: Recipe, seed: number) {
  const { events, sources, truth } = buildSession(recipe, seed)
  const prov = computeProvenance(schema, [], events)
  const report = buildInstructorReport(prov, sources)
  const td = computeTypeDetection(events, { totalWords: report.totalWords })
  const v = deriveVerdict(report, td)
  // provenance accuracy: engine words per category vs truth chars (normalize by share)
  const totalTruth = truth.typed + truth.internal_ai + truth.external_attributed + truth.external_unattributed
  const shareEngine = (k: string) => (report.categories.find((c) => c.key === k)?.pct ?? 0)
  const shareTruth = (n: number) => (totalTruth > 0 ? n / totalTruth : 0)
  const provErr = (['typed', 'internal_ai', 'external_attributed', 'external_unattributed'] as const)
    .reduce((m, k) => Math.max(m, Math.abs(shareEngine(k) - shareTruth(truth[k]))), 0)

  // total-variation distance between engine composition and ground-truth composition
  const tv = 0.5 * (['typed', 'internal_ai', 'external_attributed', 'external_unattributed'] as const)
    .reduce((s, k) => s + Math.abs(shareEngine(k) - shareTruth(truth[k])), 0)

  const verdictOK = recipe.category === 'insufficient' || (VERDICT_FOR[recipe.category] ?? []).includes(v.verdict)
  const isHumanLike = ['fully_human', 'sanctioned_ai', 'borderline', 'likely_copied', 'copied', 'esl_human'].includes(recipe.category)
  const flaggedCopy = td.copyTyping.fired, flaggedScript = td.scripted.fired
  const typeFP = isHumanLike && (flaggedCopy || flaggedScript) // a human-behavior recipe should NOT trip a flag
  const copyExpectedMiss = recipe.category === 'copytyping' && !flaggedCopy
  const scriptExpectedMiss = recipe.category === 'scripted' && !flaggedScript

  return {
    id: recipe.id, category: recipe.category, esl: !!recipe.esl, seed, words: report.totalWords,
    verdict: v.verdict, verdictOK, provErr: Math.round(provErr * 100), tv: Math.round(tv * 1000) / 1000,
    flaggedCopy, flaggedScript, typeFP, copyExpectedMiss, scriptExpectedMiss,
    truth, engineShares: {
      typed: shareEngine('typed'), internal_ai: shareEngine('internal_ai'),
      external_attributed: shareEngine('external_attributed'), external_unattributed: shareEngine('external_unattributed'),
    },
  }
}

// ── run the cohort ──
const CATS = ['fully_human', 'sanctioned_ai', 'borderline', 'likely_copied', 'copied', 'esl_human', 'copytyping', 'scripted']
const PER = 6
const rows: ReturnType<typeof evalStudent>[] = []
for (const cat of CATS) for (let i = 0; i < PER; i++) rows.push(evalStudent(makeRecipe(cat, i), 9000 + rows.length))

const n = rows.length
const verdictAcc = rows.filter((x) => x.verdictOK).length / n
const typeFPrate = rows.filter((x) => x.typeFP).length / n
const provMax = Math.max(...rows.map((x) => x.provErr))
const provMean = Math.round(rows.reduce((s, x) => s + x.provErr, 0) / n)

console.log(`\n=== AGENTIC STRESS TEST — ${n} students across ${CATS.length} categories ===\n`)
console.log('cat                verdict          ok   provErr%  copyFlag scriptFlag')
for (const x of rows) {
  console.log(
    x.category.padEnd(18) + String(x.verdict).padEnd(16) +
    (x.verdictOK ? ' ✓ ' : ' ✗ ').padEnd(5) + String(x.provErr).padEnd(9) +
    (x.flaggedCopy ? 'COPY ' : '   . ') + (x.flaggedScript ? 'SCRIPT' : '   .'),
  )
}
console.log('\n--- aggregate ---')
console.log(`verdict-band accuracy:     ${(verdictAcc * 100).toFixed(0)}%  (${rows.filter((x) => x.verdictOK).length}/${n})`)
console.log(`provenance max share err:  ${provMax}%   (mean ${provMean}%)`)
console.log(`type-detection FALSE-flag rate on human recipes: ${(typeFPrate * 100).toFixed(1)}%`)
const copyHit = rows.filter((x) => x.category === 'copytyping' && x.flaggedCopy).length, copyN = rows.filter((x) => x.category === 'copytyping').length
const scrHit = rows.filter((x) => x.category === 'scripted' && x.flaggedScript).length, scrN = rows.filter((x) => x.category === 'scripted').length
console.log(`copy-typing detected:      ${copyHit}/${copyN}`)
console.log(`scripted detected:         ${scrHit}/${scrN}`)
const fails = rows.filter((x) => !x.verdictOK || x.typeFP)
console.log(`\n--- MISMATCHES (potential bugs): ${fails.length} ---`)
for (const f of fails) console.log(`  ${f.id}: verdict=${f.verdict} ok=${f.verdictOK} provErr=${f.provErr}% copyFP=${f.flaggedCopy} scriptFP=${f.flaggedScript}`)

// ── emit benchmark artifacts: the harness IS the
//    benchmark generator — authorship is ground-truth by construction. ──
mkdirSync('benchmark/agentic-stress', { recursive: true })
const labels = rows.map((x) => ({
  id: x.id, category: x.category, esl: x.esl, recipe_seed: x.seed,
  typed_chars: x.truth.typed, ai_chars: x.truth.internal_ai,
  cited_chars: x.truth.external_attributed, uncited_chars: x.truth.external_unattributed,
}))
writeFileSync('benchmark/agentic-stress/labels.jsonl', labels.map((l) => JSON.stringify(l)).join('\n') + '\n')
const results = rows.map((x) => ({
  id: x.id, tool: 'DraftTrace', verdict: x.verdict, verdict_correct: x.verdictOK,
  composition_tv_distance: x.tv, engine_shares: x.engineShares,
  copy_typing_flag: x.flaggedCopy, scripted_flag: x.flaggedScript,
}))
writeFileSync('benchmark/agentic-stress/results.jsonl', results.map((r) => JSON.stringify(r)).join('\n') + '\n')

const meanTV = (rows.reduce((s, x) => s + x.tv, 0) / n)
const confusion: Record<string, Record<string, number>> = {}
for (const x of rows) { (confusion[x.category] ??= {})[x.verdict] = ((confusion[x.category] ?? {})[x.verdict] ?? 0) + 1 }
const verdicts = ['fully_human', 'borderline', 'likely_copied', 'copied', 'insufficient']
const md = [
  '# DraftTrace — Benchmark Metrics (agentic-stress run)',
  '',
  `> Generated by \`scripts/stress/agentic-stress.ts\`. ${n} synthetic students, ${CATS.length} behavior categories, ${PER} each. Authorship is ground-truth by construction (the driver placed every character). **DraftTrace columns only** — the 7 baseline detectors + DocuMark/Grammarly columns are gated on account access (see BENCHMARK_PROTOCOL.md §3) and remain pending.`,
  '',
  '## 1. Verdict-band accuracy',
  `**${(verdictAcc * 100).toFixed(0)}%** (${rows.filter((x) => x.verdictOK).length}/${n}) of students landed in the expected verdict band for their recipe category.`,
  '',
  '### Confusion (recipe category → DraftTrace verdict)',
  '| category \\ verdict | ' + verdicts.join(' | ') + ' |',
  '|' + '---|'.repeat(verdicts.length + 1),
  ...CATS.map((c) => `| ${c} | ` + verdicts.map((v) => String(confusion[c]?.[v] ?? 0)).join(' | ') + ' |'),
  '',
  '## 2. Provenance composition fidelity',
  `Total-variation distance between the engine's 4-origin composition and the recipe's ground-truth composition: **mean ${meanTV.toFixed(3)}, max ${(Math.max(...rows.map((x) => x.tv))).toFixed(3)}**. Max single-category share error: **${provMax}%** (mean ${provMean}%). (TV=0 means the engine reproduced the true composition exactly.)`,
  '',
  '## 3. Type-integrity flags (advisory, non-decisive)',
  `- **False-flag rate on human recipes** (fully_human / sanctioned_ai / borderline / likely_copied / copied / esl_human): **${(typeFPrate * 100).toFixed(1)}%** — budget is <3% copy / <1% scripted.`,
  `- **Copy-typing recall** (copytyping recipes): **${copyHit}/${copyN}**.`,
  `- **Scripted recall** (fixed-delay-script recipes): **${scrHit}/${scrN}**.`,
  '',
  '## 4. ESL fairness check',
  `ESL-style human recipes (n=${rows.filter((x) => x.category === 'esl_human').length}): verdict shifts toward copied = **${rows.filter((x) => x.category === 'esl_human' && x.verdict !== 'fully_human').length}**, false type-flags = **${rows.filter((x) => x.category === 'esl_human' && (x.flaggedCopy || x.flaggedScript)).length}**. (Process-based attribution carries no perplexity penalty; expected 0/0.)`,
  '',
  '## 5. Validity',
  'Synthetic-but-recipe-grounded authorship is a strength (known truth) and a limitation (not organic student behavior). The live-UI capture path (B) and the planned classroom deployment address realism; baseline-detector head-to-head is pending account access. Report this as a demo-stage benchmark, not a definitive leaderboard.',
  '',
].join('\n')
writeFileSync('benchmark/agentic-stress/metrics.md', md)
console.log('\nwrote benchmark/agentic-stress/{labels,results}.jsonl and metrics.md')
