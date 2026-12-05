/**
 * One reproducible evaluation of both typing advisories (Flag A copy-typing,
 * Flag B scripted typing) on every local cohort, through the SHIPPED
 * computeTypeDetection. Prints aggregate tables only: no ids, names or text.
 *
 *   npx tsx scripts/eval/detectors.ts [--data-root <dir>] [--kupa-dir <dir>]
 *     [--bots-dir <dir>] [--classroom <file>] [--kupa-replay <file>]
 *     [--chrome-release <file>] [--skip-stress] [--candidates] [--json <out.json>]
 *   Run from the repository root (recipe and source-hash paths are relative).
 *   benchmark/detector-eval.md is this script's output with --candidates.
 *
 * Cohorts and where they come from (the recorded ones are gitignored and are
 * not part of the public repository; by
 * default they are looked up under the main checkout, the parent of the git
 * common dir, so the script works from any worktree):
 *   - KUPA-KEYS (Velentzas et al. 2024, CC BY-NC-SA 4.0) through the timing
 *     adapter scripts/audit/extract-kupa-timing.py: task 1 is copying a given
 *     text (the real copy cohort), task 2 an essay (honest composition).
 *     .tmp/typing-study-20260922/kupa-task{1,2}.jsonl. Each line carries the
 *     participant split (development / evaluation) fixed on 2026-09-22.
 *   - KUPA task-2 essays replayed into ProseMirror (scripts/sim/kupa.ts):
 *     scripts/sim/data/kupa-sessions.json (151).
 *   - Classroom pilot export, 81 sessions: .tmp/validation-20260922/live-pilot-raw.json.
 *     Observed behaviour, not verified human-only input.
 *   - Real-Chrome humanizer bots (Markov, personality), 81 each:
 *     .tmp/review-20260909/deliverable/{markov,personality}/raw.json.
 *   - The 2026-09-22 release-gate Chrome runs, 12 Markov + 12 personality
 *     .tmp/validation-20260922/release-raw.json.
 *   Found locally and not included: .tmp/validation-20260922/{browser,interim}-raw.json
 *   (supersets / earlier copies of the release runs plus evasion conditions),
 *   .tmp/october-20261017/*-raw.json and .tmp/review-20260909/canary-raw.json
 *   (4 fresh-Chrome mode checks, mostly abstaining synthetic sessions, one canary).
 *   - Stress cohort, built exactly as scripts/stress/run.ts builds it (same
 *     recipe order and seeds): synthetic composition, copy-typing and
 *     fixed-delay script recipes, adversarial scenarios, LLM-authored recipes.
 *   - Fairness and bot synthetics from scripts/eval/synthetics.ts (test
 *     fixtures, dwell grid, slow input with a slower steady space key,
 *     random-delay bots, offline humanizers).
 * Rule-selection protocol for the --candidates table: select on the KUPA
 * development split, confirm on the evaluation split (scripts/eval/adoption.ts).
 * Roles: `copy` (Flag A should fire), `script` (Flag B should fire), `honest`
 * (neither should). A bot firing Flag A is reported, not counted as an error.
 *
 * Word counts: when the product's provenance word count is known (stress,
 * bots, KUPA replay, classroom final text) it is passed as totalWords; the
 * KUPA adapter has no document, so the net-length/5 estimate is used. The
 * tables say which.
 */
import fs from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { createInterface } from 'node:readline'
import { execSync } from 'node:child_process'
import { computeTypeDetection, TYPE_DETECTION_CONSTANTS as C } from '../../src/lib/typeDetection'
import { computeSessionMetrics, insertedText } from '../../src/lib/sessionMetrics'
import { AUTOMATION_PATTERN_VERSION, AUTOMATION_PATTERN_LIMITS } from '../../src/lib/automationPatterns'
import type { ServerEvent } from '../../src/lib/api'
import { synthetics, SLOW_SPACE_COHORT } from './synthetics'
import { ADOPTION_GROUPS, meetsAdoptionBar, digestLine } from './adoption'

// ── arguments ────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2)
const arg = (name: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined }
const flag = (name: string) => argv.includes(name)
function mainCheckout(): string {
  try { return dirname(resolve(execSync('git rev-parse --git-common-dir', { encoding: 'utf8' }).trim())) } catch { return process.cwd() }
}
const root = arg('--data-root') ?? mainCheckout()
const paths = {
  kupa: arg('--kupa-dir') ?? join(root, '.tmp/typing-study-20260922'),
  bots: arg('--bots-dir') ?? join(root, '.tmp/review-20260909/deliverable'),
  classroom: arg('--classroom') ?? join(root, '.tmp/validation-20260922/live-pilot-raw.json'),
  kupaReplay: arg('--kupa-replay') ?? join(root, 'scripts/sim/data/kupa-sessions.json'),
  chromeRelease: arg('--chrome-release') ?? join(root, '.tmp/validation-20260922/release-raw.json'),
}

// ── one measured recording ───────────────────────────────────────────────────
export type Role = 'copy' | 'honest' | 'script'
export type Row = {
  cohort: string; role: Role; split?: string; label?: string; wordsPassed: boolean
  a: { fired: boolean; sup: string | null; f: Record<string, number> }
  votes?: { a1: boolean; a2: boolean; a3: boolean; a4: boolean; a6: boolean; eslLike: boolean; eslHeavy: boolean }
  /** Inputs for alternative pause rules (Flag A recalibration sweep). */
  x?: { typed: number; gaps: number[]; boundary2s: number; planning2s: number }
  b: { fired: boolean; sup: string | null; baseline: boolean; families: number; patterns: string[]; cadenceMotorCV: number | null; patternMotorCV: number | null; cadenceMedian: number | null; patternMedian: number | null }
}

const PAUSE_BREAK = C.PAUSE_BREAK_MS
function measure(cohort: string, role: Role, events: ServerEvent[], totalWords?: number, extra?: { split?: string; label?: string }): Row {
  const d = computeTypeDetection(events, totalWords == null ? undefined : { totalWords })
  const row: Row = {
    cohort, role, wordsPassed: totalWords != null, ...extra,
    a: { fired: d.copyTyping.fired, sup: d.copyTyping.suppressedReason ?? null, f: d.copyTyping.features },
    b: {
      fired: d.scripted.fired, sup: d.scripted.suppressedReason ?? null, baseline: d.scripted.features.baselineFired === 1,
      families: d.scripted.features.families ?? 0, patterns: d.automation?.patterns.map((p) => p.kind) ?? [],
      cadenceMotorCV: (d.scripted.features.motorCV ?? -1) >= 0 ? d.scripted.features.motorCV : null,
      patternMotorCV: d.automation?.features.motorCV ?? null,
      cadenceMedian: (d.scripted.features.motorMedianMs ?? -1) >= 0 ? d.scripted.features.motorMedianMs : null,
      patternMedian: d.automation?.features.medianGapMs ?? null,
    },
  }
  if (!row.a.sup) {
    const sm = computeSessionMetrics(events)
    const f = d.copyTyping.features
    const eslLike = sm.planningPauses > 0 && sm.pauses.withinWord / sm.planningPauses > 0.5
    row.votes = {
      a1: f.longPauseRate < C.A1_LOW_PAUSE_RATE, a2: f.deletionRate < C.A2_LOW_DELETION_RATE, a3: f.productProcessRatio > C.A3_HIGH_PP_RATIO,
      a4: f.burstMeanChars > C.A4_LONG_BURST_CHARS, a6: f.sessionCV > 0 && f.sessionCV < C.A6_LOW_SESSION_CV,
      eslLike, eslHeavy: eslLike && sm.planningPauses >= C.ESL_MIN_PAUSES,
    }
    // the same input-to-input gaps the shipped A1 counts (typeDetection.ts single pass)
    const gaps: number[] = []
    let prev: number | null = null
    for (const e of events.filter((e) => e.source !== 'blur' && e.source !== 'focus').sort((p, q) => p.ts - q.ts)) {
      if (e.source !== 'input') continue
      const ins = (Array.isArray(e.steps) ? (e.steps as unknown[]) : []).map(insertedText).join('')
      if (!ins || e.delta <= 0) continue
      if (prev != null) gaps.push(e.ts - prev)
      prev = e.ts
    }
    row.x = { typed: sm.typedChars, gaps, boundary2s: sm.pauses.beforeWord + sm.pauses.beforeSentence + sm.pauses.beforeParagraph, planning2s: sm.planningPauses }
  }
  return row
}

// ── Flag A rule, closed form over its votes (see the module header in typeDetection.ts) ──
export function copyRule(v: NonNullable<Row['votes']>, a1: boolean): boolean {
  return v.eslHeavy ? a1 && v.a2 : a1 && (v.a2 || (v.a3 && (v.a4 || v.a6)))
}
const pauseCount = (r: Row, minMs: number) => r.x!.gaps.filter((g) => g >= minMs && g < PAUSE_BREAK).length
const median = (xs: number[]) => { if (!xs.length) return NaN; const s = [...xs].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2 }

/** Alternative pause votes tried in the recalibration sweep. Each returns the A1 vote. */
export const CANDIDATES: Array<{ name: string; a1: (r: Row) => boolean }> = [
  { name: 'shipped: 1.2 s pauses < 0.6 per 100 chars', a1: (r) => pauseCount(r, 1200) / (r.x!.typed / 100) < 0.6 },
  ...[0.8, 1.0, 1.2, 1.5].map((t) => ({ name: `1.2 s pauses < ${t} per 100`, a1: (r: Row) => pauseCount(r, 1200) / (r.x!.typed / 100) < t })),
  ...[[2000, 0.6], [2000, 0.8], [2000, 1.0], [3000, 0.5], [3000, 0.7]].map(([ms, t]) => ({ name: `${ms / 1000} s pauses < ${t} per 100`, a1: (r: Row) => pauseCount(r, ms) / (r.x!.typed / 100) < t })),
  ...[[6, 0.6], [6, 0.8], [8, 0.6], [8, 0.8], [10, 0.6]].map(([k, t]) => ({
    name: `pauses >= max(1.2 s, ${k}x own median gap) < ${t} per 100`,
    a1: (r: Row) => { const m = median(r.x!.gaps.filter((g) => g > 0 && g < 10_000)); return pauseCount(r, Math.max(1200, k * m)) / (r.x!.typed / 100) < t },
  })),
  ...[0.3, 0.5, 0.7].map((t) => ({ name: `2 s pauses at word/sentence boundaries < ${t} per 100`, a1: (r: Row) => r.x!.boundary2s / (r.x!.typed / 100) < t })),
  // shipped vote OR a looser 1.2 s rate when another reading agrees
  ...([
    ['1.2 s < 1.0 and deleted chars < 1.0 per 100', (r: Row) => pauseCount(r, 1200) / (r.x!.typed / 100) < 1.0 && r.a.f.deletionRate < 1.0],
    ['1.2 s < 1.5 and boundary 2 s pauses < 0.2 per 100', (r: Row) => pauseCount(r, 1200) / (r.x!.typed / 100) < 1.5 && r.x!.boundary2s / (r.x!.typed / 100) < 0.2],
    ['1.2 s < 1.0 and boundary 2 s pauses < 0.3 per 100', (r: Row) => pauseCount(r, 1200) / (r.x!.typed / 100) < 1.0 && r.x!.boundary2s / (r.x!.typed / 100) < 0.3],
    ['1.2 s < 1.0 and own median gap < 250 ms', (r: Row) => pauseCount(r, 1200) / (r.x!.typed / 100) < 1.0 && median(r.x!.gaps.filter((g) => g > 0 && g < 10_000)) < 250],
  ] as Array<[string, (r: Row) => boolean]>).map(([name, extra]) => ({ name: `shipped, or ${name}`, a1: (r: Row) => pauseCount(r, 1200) / (r.x!.typed / 100) < 0.6 || extra(r) })),
]

// ── cohort loaders ───────────────────────────────────────────────────────────
const rows: Row[] = []
const inputs: Record<string, string> = {}
const skipped: string[] = []
const hashFile = (p: string) => createHash('sha256').update(fs.readFileSync(p)).digest('hex')
const kupaEvents = (s: { id: string; events: any[] }): ServerEvent[] =>
  s.events.map(([ts, source, delta, text, from]: any[], id: number) => ({ id, sessionId: 'k', ts, source, delta, steps: [{ from, slice: { content: text ? [{ type: 'text', text }] : [] } }] }) as unknown as ServerEvent)

async function loadKupa() {
  for (const task of [1, 2]) {
    const p = join(paths.kupa, `kupa-task${task}.jsonl`)
    if (!fs.existsSync(p)) { skipped.push(`KUPA task ${task} adapter (${p})`); continue }
    const digest = createHash('sha256')
    for await (const line of createInterface({ input: fs.createReadStream(p) })) {
      digest.update(line + '\n')
      const s = JSON.parse(line)
      rows.push(measure(task === 1 ? 'KUPA copying task (adapter)' : 'KUPA essay task (adapter)', task === 1 ? 'copy' : 'honest', kupaEvents(s), undefined, { split: s.split }))
    }
    inputs[`kupa_task${task}`] = digest.digest('hex')
  }
}
function loadKupaReplay() {
  if (!fs.existsSync(paths.kupaReplay)) { skipped.push(`KUPA essays replayed (${paths.kupaReplay})`); return }
  inputs.kupa_replay = hashFile(paths.kupaReplay)
  for (const s of JSON.parse(fs.readFileSync(paths.kupaReplay, 'utf8'))) rows.push(measure('KUPA essays, ProseMirror replay', 'honest', s.events, s.finalText.trim().split(/\s+/).filter(Boolean).length))
}
function loadClassroom() {
  if (!fs.existsSync(paths.classroom)) { skipped.push(`classroom pilot (${paths.classroom})`); return }
  inputs.classroom = hashFile(paths.classroom)
  for (const s of JSON.parse(fs.readFileSync(paths.classroom, 'utf8')).sessions) {
    const text: string | undefined = s.submission?.plainText
    rows.push(measure('classroom pilot', 'honest', s.events, text ? text.trim().split(/\s+/).filter(Boolean).length : undefined))
  }
}
function loadBots() {
  for (const model of ['markov', 'personality']) {
    const raw = join(paths.bots, model, 'raw.json'), ver = join(paths.bots, model, 'verification.json')
    if (!fs.existsSync(raw) || !fs.existsSync(ver)) { skipped.push(`Chrome ${model} bots (${raw})`); continue }
    inputs[`chrome_${model}`] = hashFile(raw)
    const manifest = JSON.parse(fs.readFileSync(ver, 'utf8'))
    const byId = new Map<string, any>([...manifest.rows, ...(manifest.failures ?? [])].map((r: any) => [r.sessionId, r]))
    for (const s of JSON.parse(fs.readFileSync(raw, 'utf8')).sessions) rows.push(measure(`Chrome ${model} humanizer`, 'script', s.events, byId.get(s.session.id)?.words))
  }
}
function loadChromeRelease() {
  if (!fs.existsSync(paths.chromeRelease)) { skipped.push(`2026-09-22 Chrome release runs (${paths.chromeRelease})`); return }
  inputs.chrome_release = hashFile(paths.chromeRelease)
  for (const s of JSON.parse(fs.readFileSync(paths.chromeRelease, 'utf8')).sessions) {
    const text: string | undefined = s.submission?.plainText
    rows.push(measure('Chrome 2026-09-22 release runs (12 Markov + 12 personality)', 'script', s.events, text ? text.trim().split(/\s+/).filter(Boolean).length : undefined))
  }
}
async function loadStress() {
  const { buildSession, bandFromComposition, schema } = await import('../stress/lib/student')
  const { proceduralRecipes, adversarialScenarios } = await import('../stress/lib/scenarios')
  const { computeProvenance } = await import('../../src/lib/provenance')
  const { buildInstructorReport } = await import('../../src/lib/instructorReport')
  const recipes: any[] = [...proceduralRecipes(25), ...adversarialScenarios()]
  const dir = 'benchmark/recipes'
  if (fs.existsSync(dir)) for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json'))) {
    try { const r = JSON.parse(fs.readFileSync(join(dir, f), 'utf8')); r.source = 'llm'; r.expectedBand = bandFromComposition(r); recipes.push(r) } catch { /* as run.ts */ }
  }
  const HUMAN = ['fully_human', 'sanctioned_ai', 'borderline', 'likely_copied', 'copied', 'esl_human']
  recipes.forEach((rec, i) => {
    const built = buildSession(rec, 90000 + i * 7) // the seeds scripts/stress/run.ts uses
    const words = buildInstructorReport(computeProvenance(schema, [], built.events), built.sources).totalWords
    const adv = rec.source === 'adversarial'
    let cohort: string, role: Role
    if (rec.category === 'copytyping') { cohort = 'stress: copy-typing recipes'; role = 'copy' }
    else if (rec.category === 'scripted') { cohort = adv ? 'stress: adversarial humanized jittered bot' : 'stress: fixed-delay script recipes'; role = 'script' }
    else if (!adv && HUMAN.includes(rec.category)) { cohort = 'stress: human composition recipes (procedural + LLM)'; role = 'honest' }
    else { cohort = 'stress: adversarial human scenarios'; role = 'honest' }
    rows.push(measure(cohort, role, built.events, words))
  })
}

// ── tables ───────────────────────────────────────────────────────────────────
function cohortsOf(rs: Row[]) { const m = new Map<string, Row[]>(); for (const r of rs) (m.get(r.cohort) ?? m.set(r.cohort, []).get(r.cohort)!).push(r); return m }
const frac = (n: number, d: number) => `${n}/${d}`
function flagATable(rs: Row[]) {
  const out = ['| Cohort | Role | Words | n | Assessed | Flag A fired | Reading |', '|---|---|---|---|---|---|---|']
  for (const [name, g] of cohortsOf(rs)) {
    const assessed = g.filter((r) => !r.a.sup), fired = g.filter((r) => r.a.fired).length
    const reading = g[0].role === 'copy' ? `recall ${(100 * fired / Math.max(1, assessed.length)).toFixed(1)}% of assessed` : g[0].role === 'honest' ? (fired ? `**${fired} false**` : 'no false fires') : 'bot (not a copy target)'
    out.push(`| ${name} | ${g[0].role} | ${g[0].wordsPassed ? 'passed' : 'estimated'} | ${g.length} | ${assessed.length} | ${frac(fired, assessed.length)} | ${reading} |`)
  }
  return out.join('\n')
}
function flagBTable(rs: Row[]) {
  const out = ['| Cohort | Role | n | Assessed | Flag B fired | via cadence score | via pattern only (kinds) |', '|---|---|---|---|---|---|---|']
  for (const [name, g] of cohortsOf(rs)) {
    const assessed = g.filter((r) => !r.b.sup), fired = g.filter((r) => r.b.fired)
    const viaPattern = fired.filter((r) => !r.b.baseline)
    const kinds = new Map<string, number>(); for (const r of viaPattern) for (const k of r.b.patterns) kinds.set(k, (kinds.get(k) ?? 0) + 1)
    out.push(`| ${name} | ${g[0].role} | ${g.length} | ${assessed.length} | ${frac(fired.length, assessed.length)}${g[0].role === 'honest' && fired.length ? ' **false**' : ''} | ${fired.length - viaPattern.length} | ${viaPattern.length}${kinds.size ? ` (${[...kinds].map(([k, n]) => `${k} ${n}`).join(', ')})` : ''} |`)
  }
  return out.join('\n')
}
function dwellGrid(rs: Row[]) {
  const out: string[] = []
  for (const [name, g] of cohortsOf(rs.filter((r) => r.cohort.startsWith('dwell')))) {
    const labels = [...new Set(g.map((r) => r.label!))]
    out.push(`\n${name}: Flag B fired / Flag A fired (10 seeds per cell)\n`, '| mean \\ spread | ' + [...new Set(labels.map((l) => l.split(' ')[2]))].join(' | ') + ' |', '|---|' + '---|'.repeat(6))
    for (const mean of [...new Set(labels.map((l) => l.split(' ')[0]))]) {
      const cells = labels.filter((l) => l.startsWith(mean + ' ')).map((l) => { const c = g.filter((r) => r.label === l); return `${c.filter((r) => r.b.fired).length} / ${c.filter((r) => r.a.fired).length}` })
      out.push(`| ${mean} ms | ${cells.join(' | ')} |`)
    }
  }
  return out.join('\n')
}
function slowSpaceGrid(rs: Row[]) {
  const g = rs.filter((r) => r.cohort === SLOW_SPACE_COHORT)
  if (!g.length) return ''
  const labels = [...new Set(g.map((r) => r.label!))]
  const cols = [...new Set(labels.map((l) => l.split('|')[1]))], means = [...new Set(labels.map((l) => l.split('|')[0]))]
  const out = [`\n${SLOW_SPACE_COHORT} (letters ±35%, 6 s pause before each sentence): Flag B fired (of which by the space-delay pattern alone) / Flag A fired (10 seeds per cell). Letter means where the space interval nears 1 s lose space intervals from the pattern sample (it drops gaps over 1 s), so their zeros are not protection.\n`,
    '| letter mean \\ space key | ' + cols.join(' | ') + ' |', '|---|' + '---|'.repeat(cols.length)]
  for (const mean of means) {
    out.push(`| ${mean} | ` + cols.map((c) => { const cell = g.filter((r) => r.label === `${mean}|${c}`); const b = cell.filter((r) => r.b.fired); return `${b.length} (${b.filter((r) => !r.b.baseline && r.b.patterns.includes('repeated_space_delay')).length}) / ${cell.filter((r) => r.a.fired).length}` }).join(' | ') + ' |')
  }
  return out.join('\n')
}
/** What a speed bound on the space-delay pattern would cost: its pattern-only fires by pattern-sample median. */
function spaceDelaySpeedTable(rs: Row[]) {
  const bound = AUTOMATION_PATTERN_LIMITS.wordRhythmMaxMedianMs
  const out = [`| Cohort | Role | Flag B fired by the space-delay pattern alone | of which pattern-sample median >= ${bound} ms | median range (ms) |`, '|---|---|---|---|---|']
  for (const [name, g] of cohortsOf(rs)) {
    const only = g.filter((r) => r.b.fired && !r.b.baseline && r.b.patterns.includes('repeated_space_delay') && !r.b.patterns.includes('uniform_word_rhythm'))
    if (!only.length) continue
    const meds = only.map((r) => r.b.patternMedian!).filter((m) => m != null)
    out.push(`| ${name} | ${g[0].role} | ${only.length} | ${meds.filter((m) => m >= bound).length} | ${Math.round(Math.min(...meds))}-${Math.round(Math.max(...meds))} |`)
  }
  return out.join('\n')
}
function estimatorTable(rs: Row[]) {
  const out = ['| Cohort | n with both | max abs difference | median abs difference |', '|---|---|---|---|']
  for (const [name, g] of cohortsOf(rs)) {
    const d = g.filter((r) => r.b.cadenceMotorCV != null && r.b.patternMotorCV != null).map((r) => Math.abs(r.b.cadenceMotorCV! - r.b.patternMotorCV!))
    if (d.length) out.push(`| ${name} | ${d.length} | ${Math.max(...d).toFixed(3)} | ${median(d).toFixed(3)} |`)
  }
  return out.join('\n')
}
function candidateTable(rs: Row[]) {
  const assessed = rs.filter((r) => r.votes)
  // the closed form must reproduce the shipped decision on every assessed recording
  const mismatch = assessed.filter((r) => copyRule(r.votes!, r.votes!.a1) !== r.a.fired).length
  const groups = ADOPTION_GROUPS
  // A mismatch can only come from a feature that sits on a threshold: the
  // shipped features are rounded to 3 decimals, the shipped votes are not.
  const out = [`Closed form vs shipped decision: ${mismatch} mismatch(es) over ${assessed.length} assessed recordings (rounding of the reported features at a threshold).\n`,
    '| A1 pause vote | ' + groups.map((g) => g.kind === 'confirm' ? `${g.name} (confirmation)` : g.name).join(' | ') + ' | meets the bar |', '|---|' + '---|'.repeat(groups.length + 1)]
  const count = (c: (typeof CANDIDATES)[number], sel: (r: Row) => boolean) => assessed.filter(sel).filter((r) => copyRule(r.votes!, c.a1(r))).length
  const shipped = CANDIDATES[0]
  const adopted: string[] = []
  for (const c of CANDIDATES) {
    // the adoption bar (scripts/eval/adoption.ts): evaluation-split groups are not part of it
    const meets = c !== shipped && meetsAdoptionBar(groups.map((g) => ({ kind: g.kind, candidate: count(c, g.sel), shipped: count(shipped, g.sel) })))
    if (meets) adopted.push(c.name)
    out.push(`| ${c.name} | ` + groups.map((g) => `${count(c, g.sel)}/${assessed.filter(g.sel).length}`).join(' | ') + ` | ${c === shipped ? '(shipped)' : meets ? '**yes**' : 'no'} |`)
  }
  out.push('', `Adoption bar: more recall on the KUPA copying development split, and no honest development-split or synthetic group (${groups.filter((g) => g.kind === 'guard').map((g) => g.name).join(', ')}) fired more often than under the shipped vote. The evaluation-split columns are not part of the bar; they confirm an adopted vote, measured after selection. Alternatives meeting it: ${adopted.length ? adopted.join('; ') : 'none, so the shipped rule is kept'}.`)
  return out.join('\n')
}

// ── run ──────────────────────────────────────────────────────────────────────
await loadKupa()
loadKupaReplay()
loadClassroom()
loadBots()
loadChromeRelease()
if (!flag('--skip-stress')) await loadStress()
for (const s of synthetics()) rows.push(measure(s.cohort, s.role, s.events, s.totalWords, { label: s.label }))

const sources = ['src/lib/typeDetection.ts', 'src/lib/typingCadence.ts', 'src/lib/automationPatterns.ts', 'src/lib/sessionMetrics.ts', 'scripts/eval/detectors.ts', 'scripts/eval/synthetics.ts', 'scripts/eval/adoption.ts']
const sourceHashes = Object.fromEntries(sources.map((p) => [p, hashFile(p).slice(0, 12)]))
const report = [
  `# Typing advisories: evaluation on local cohorts`,
  ``,
  `Generated ${new Date().toISOString().slice(0, 10)} by \`npx tsx scripts/eval/detectors.ts${flag('--candidates') ? ' --candidates' : ''}\`. Pattern rules: ${AUTOMATION_PATTERN_VERSION}.`,
  digestLine('Source hashes', sourceHashes),
  digestLine('Input digests', inputs) + ' A different or edited copy of a recorded cohort gives a different digest here.',
  ``,
  `How to read this. Every count is a number of recordings, through the shipped computeTypeDetection. "Assessed" means the advisory was not withheld by an abstention rule (too short, too little typing, paste-heavy, chunked input, clock problems). Role says what each cohort is: \`copy\` recordings are someone typing a text they were given (Flag A should fire), \`script\` recordings are bots (Flag B should fire), \`honest\` recordings are composition or honest synthetic input (neither should fire). Recorded cohorts: KUPA-KEYS (Velentzas et al. 2024; English learners in a browser textarea, timing adapter without document replay), the 81-session classroom pilot (observed behaviour, not verified human-only), and 162 real-Chrome humanizer-bot sessions. Everything else is generated: the stress recipes of scripts/stress/run.ts and the fixtures of scripts/eval/synthetics.ts. Synthetic results show how a rule behaves on a constructed stream, not how often it is right about real students. None of the recorded human cohorts includes assistive-technology input. What is in-sample: the Chrome humanizer cohorts are the bot recordings the pattern rules were built against, and the timing-patterns-v3 speed bound was chosen with them and the 2026-09-22 release runs in view, so their Flag B counts are development figures, not detection accuracy on unseen scripts. The classroom pilot also informed development.`,
  skipped.length ? `\n**SKIPPED (input not found): ${skipped.join('; ')}.**` : `\nAll recorded cohorts found.`,
  ``, `## Flag A (copy-typing)`, ``, flagATable(rows),
  ``, `## Flag B (scripted typing)`, ``, flagBTable(rows),
  ``, `## Steady dwell input grid`, dwellGrid(rows), slowSpaceGrid(rows),
  ``, `## Space-delay pattern and speed`, ``,
  `Only the word-rhythm pattern is bounded by speed (under ${AUTOMATION_PATTERN_LIMITS.wordRhythmMaxMedianMs} ms). The space-delay pattern applies at any speed and raises Flag B alone. This table shows the recordings it flagged alone and how many of them a bound at the same speed would no longer flag (a recall cost on bots, a protection on honest input).`, ``,
  spaceDelaySpeedTable(rows),
  ``, `## Motor-CV estimators: cadence (Flag B score) vs pattern check`, ``, estimatorTable(rows),
]
if (flag('--candidates')) report.push('', '## Flag A pause-vote alternatives (count fired / assessed)', '', candidateTable(rows))
console.log(report.join('\n'))
const jsonOut = arg('--json')
if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify({ sourceHashes, inputs, skipped, report: report.join('\n') }, null, 2) + '\n')
