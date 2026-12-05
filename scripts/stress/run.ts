/**
 * Comprehensive agentic-student stress run (supersedes agentic-stress.ts).
 * Consumes procedural + adversarial + (if present) LLM-authored recipes, drives
 * each through the REAL engine, checks against ground truth, and writes the
 * benchmark artifacts + a rich report.
 *
 *   npx tsx scripts/stress/run.ts [perCategory]   (default 25 → 200 procedural)
 *
 * LLM recipes are loaded from benchmark/recipes/*.json when that directory
 * exists (the script that produced them is not part of this repository).
 */
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { evalRecipe, bandFromComposition, type EvalRow, type Recipe, type Verdict } from './lib/student'
import { proceduralRecipes, adversarialScenarios } from './lib/scenarios'
import { advisoryCount, formatAdvisoryCount } from './lib/advisoryCounts'

const perCategory = Number(process.argv[2] ?? 25)

// ── assemble the cohort ──
const recipes: Recipe[] = [...proceduralRecipes(perCategory), ...adversarialScenarios()]
const recipeDir = 'benchmark/recipes'
let llmCount = 0
if (existsSync(recipeDir)) {
  for (const f of readdirSync(recipeDir).filter((x) => x.endsWith('.json'))) {
    try {
      const rec = JSON.parse(readFileSync(join(recipeDir, f), 'utf8')) as Recipe
      rec.source = 'llm'
      // ground-truth band = the recipe's ACTUAL composition (the LLM's self-label
      // is unreliable; the driver knows exactly what it placed).
      rec.expectedBand = bandFromComposition(rec)
      recipes.push(rec)
      llmCount++
    } catch { /* skip malformed */ }
  }
}

// ── evaluate ──
const rows: EvalRow[] = recipes.map((rec, i) => evalRecipe(rec, 90000 + i * 7))
const n = rows.length
const isAdv = (x: EvalRow) => x.source === 'adversarial'

// ── aggregates ──
const pct = (num: number, den: number) => (den ? (100 * num / den).toFixed(1) : '—')
const humanRows = rows.filter((x) => !isAdv(x) && ['fully_human', 'sanctioned_ai', 'borderline', 'likely_copied', 'copied', 'esl_human'].includes(x.category))
const verdictOKn = rows.filter((x) => x.verdictOK).length
const typeFPn = rows.filter((x) => x.typeFP).length
const provMax = Math.max(...rows.map((x) => x.provErrPct))
const provMean = (rows.reduce((s, x) => s + x.provErrPct, 0) / n).toFixed(2)
const tvMean = (rows.reduce((s, x) => s + x.tv, 0) / n).toFixed(4)
const tvMax = Math.max(...rows.map((x) => x.tv)).toFixed(4)

const eslRows = rows.filter((x) => x.esl && !isAdv(x))
const nonEslHuman = humanRows.filter((x) => !x.esl)
const eslFP = eslRows.filter((x) => x.flaggedCopy || x.flaggedScript).length
const nonEslFP = nonEslHuman.filter((x) => x.flaggedCopy || x.flaggedScript).length
const eslVerdictShift = rows.filter((x) => x.category === 'esl_human' && x.verdict !== 'fully_human').length

const byCat = (cat: string) => rows.filter((x) => x.category === cat)
const copyRecall = byCat('copytyping')
const scrRecall = byCat('scripted').filter((x) => !isAdv(x))
// Fires over ASSESSED recipes; an abstention is not a successful classification.
const humanCopy = advisoryCount(humanRows, 'copy'), humanScript = advisoryCount(humanRows, 'script')
const copyHit = advisoryCount(copyRecall, 'copy'), scrHit = advisoryCount(scrRecall, 'script')
const eitherAssessed = (rs: EvalRow[]) => rs.filter((x) => x.assessedCopy || x.assessedScript).length
const advFlags = (x: EvalRow) => {
  const fired = [x.flaggedCopy ? 'copy' : '', x.flaggedScript ? 'script' : ''].filter(Boolean).join(' ')
  const abstained = !x.assessedCopy && !x.assessedScript ? 'both abstained' : !x.assessedCopy ? 'copy-typing abstained' : !x.assessedScript ? 'scripted abstained' : ''
  return [fired || '—', abstained && `(${abstained})`].filter(Boolean).join(' ')
}

// confusion (category → verdict)
const verdicts: Verdict[] = ['fully_human', 'borderline', 'likely_copied', 'copied', 'insufficient']
const cats = [...new Set(rows.map((x) => x.category))]
const confusion: Record<string, Record<string, number>> = {}
for (const x of rows) (confusion[x.category] ??= {})[x.verdict] = ((confusion[x.category] ?? {})[x.verdict] ?? 0) + 1

// ── console summary ──
console.log(`\n=== AGENTIC STRESS RUN — ${n} students (${rows.filter((x) => x.source === 'procedural').length} procedural, ${rows.filter(isAdv).length} adversarial, ${llmCount} LLM) ===\n`)
console.log(`verdict-band accuracy:       ${pct(verdictOKn, n)}%  (${verdictOKn}/${n})`)
console.log(`provenance TV (mean/max):    ${tvMean} / ${tvMax}   max single-cat share err: ${provMax}% (mean ${provMean}%)`)
console.log(`type flags on human recipes:  copy ${humanCopy.fired}/${humanCopy.assessed} assessed, scripted ${humanScript.fired}/${humanScript.assessed} assessed (of ${humanRows.length}); any-row typeFP ${typeFPn}`)
console.log(`  ↳ ESL subset FP: ${pct(eslFP, eslRows.length)}%   non-ESL FP: ${pct(nonEslFP, nonEslHuman.length)}%   (gap should be ≈0)`)
console.log(`  ↳ ESL verdict shifts toward copied: ${eslVerdictShift}/${byCat('esl_human').length}`)
console.log(`copy-typing fired:           ${copyHit.fired}/${copyHit.assessed} assessed (of ${copyHit.n})`)
console.log(`scripted fired (uniform):    ${scrHit.fired}/${scrHit.assessed} assessed (of ${scrHit.n})`)

console.log('\n--- adversarial scenarios ---')
for (const x of rows.filter(isAdv)) {
  const flags = `${x.flaggedCopy ? 'COPY ' : ''}${x.flaggedScript ? 'SCRIPT' : ''}`.trim() || 'no-flag'
  console.log(`  ${x.verdictOK ? '✓' : '✗'} ${x.id.padEnd(26)} verdict=${String(x.verdict).padEnd(14)} prov=${x.provErrPct}% ${flags}`)
}

const fails = rows.filter((x) => !x.verdictOK || x.typeFP || x.provErrPct > 5)
console.log(`\n--- MISMATCHES (potential bugs): ${fails.length} ---`)
for (const f of fails) console.log(`  ${f.source}/${f.id}: verdict=${f.verdict} ok=${f.verdictOK} prov=${f.provErrPct}% copyFP=${f.flaggedCopy} scriptFP=${f.flaggedScript} note=${f.note ?? ''}`)

// ── write benchmark artifacts ──
mkdirSync('benchmark', { recursive: true })
writeFileSync('benchmark/labels.jsonl', rows.map((x) => JSON.stringify({
  id: x.id, category: x.category, esl: x.esl, source: x.source, seed: x.seed,
  typed_chars: x.truth.typed, ai_chars: x.truth.ai, cited_chars: x.truth.cited, uncited_chars: x.truth.uncited,
})).join('\n') + '\n')
writeFileSync('benchmark/results.jsonl', rows.map((x) => JSON.stringify({
  id: x.id, tool: 'DraftTrace', source: x.source, verdict: x.verdict, verdict_correct: x.verdictOK,
  composition_tv_distance: x.tv, prov_share_err_pct: x.provErrPct, engine_shares: x.engineShares,
  copy_typing_flag: x.flaggedCopy, scripted_flag: x.flaggedScript, positive_badges: x.positiveBadges,
})).join('\n') + '\n')

const md: string[] = [
  '# DraftTrace — Benchmark Metrics (agentic-stress run)',
  '',
  `> Generated by \`scripts/stress/run.ts\`. **${n} synthetic students** (${rows.filter((x) => x.source === 'procedural').length} procedural across 8 behavior categories, ${rows.filter(isAdv).length} adversarial/edge scenarios, ${llmCount} LLM-authored). Each is replayed as genuine ProseMirror transactions with naturalistic human timing; authorship is ground-truth by construction. **DraftTrace columns only** — the 7 baseline detectors + DocuMark/Grammarly are gated on account access and remain pending.`,
  '',
  '## 1. Headline',
  `| metric | result |`,
  `|---|---|`,
  `| Review band equals the expected band (a consistency check, see below) | **${pct(verdictOKn, n)}%** (${verdictOKn}/${n}) |`,
  `| Provenance composition TV distance (mean / max) | **${tvMean} / ${tvMax}** |`,
  `| Max single-category share error | **${provMax}%** (mean ${provMean}%) |`,
  `| Copy-typing advisory fired on a synthetic human-composition recipe | ${formatAdvisoryCount(humanCopy)} |`,
  `| Scripted-typing advisory fired on a synthetic human-composition recipe | ${formatAdvisoryCount(humanScript)} |`,
  `| Copy-typing advisory fired on a synthetic copy-typing recipe | ${formatAdvisoryCount(copyHit)} |`,
  `| Scripted-typing advisory fired on a synthetic fixed-delay script recipe | ${formatAdvisoryCount(scrHit)} |`,
  '',
  'The typing-advisory rows are counts on generated sessions, not accuracy on real writers. Each counts fires over assessed recipes; an abstention (too short, too little typing, chunked input) is not counted as a correct non-fire. The copy-typing recipes keep a small planning-pause rate and human motor variance, and most of them pause too often for the copy-typing rule, which needs few pauses of 1.2 s or more. For the same advisories on recorded cohorts (classroom pilot, KUPA-KEYS copying and essay tasks, real-browser humanizer bots) and on fairness synthetics, see `benchmark/detector-eval.md`, generated by `scripts/eval/detectors.ts`.',
  '',
  'The expected band is not an independent label. For procedural and adversarial recipes it is the band (or bands) the recipe was written to land in; for the LLM-authored recipes it is computed from the recipe\'s own composition with the same thresholds the engine\'s review band uses (`bandFromComposition` in `scripts/stress/lib/student.ts`). The first row therefore says that the engine recovered the composition the generator put in and that the thresholds were applied consistently. It is not an accuracy figure, and the off-diagonal cells in section 3 are recipes whose nominal category differs from the band their actual composition falls in.',
  '',
  '## 2. ESL fairness',
  `Either typing advisory fired on ESL recipes **${eslFP}/${eitherAssessed(eslRows)}** assessed (${eslRows.length} recipes) vs non-ESL human recipes **${nonEslFP}/${eitherAssessed(nonEslHuman)}** assessed (${nonEslHuman.length} recipes) (gap ≈ 0 expected — process-based attribution carries no perplexity penalty). ESL verdict shifts toward copied: **${eslVerdictShift}/${byCat('esl_human').length}**.`,
  '',
  '## 3. Recipe category against review band',
  '| category \\ verdict | ' + verdicts.join(' | ') + ' |',
  '|' + '---|'.repeat(verdicts.length + 1),
  ...cats.map((c) => `| ${c} | ` + verdicts.map((v) => String(confusion[c]?.[v] ?? 0)).join(' | ') + ' |'),
  '',
  '## 4. Adversarial & edge scenarios',
  '| scenario | expected band | verdict | prov err | flags | pass | note |',
  '|---|---|---|---|---|---|---|',
  ...rows.filter(isAdv).map((x) => `| ${x.id} | ${x.category} | ${x.verdict} | ${x.provErrPct}% | ${advFlags(x)} | ${x.verdictOK ? '✓' : '✗'} | ${x.note ?? ''} |`),
  '',
  '## 5. Mismatches (potential bugs)',
  fails.length ? fails.map((f) => `- \`${f.source}/${f.id}\`: verdict=${f.verdict} ok=${f.verdictOK} prov=${f.provErrPct}% copyFP=${f.flaggedCopy} scriptFP=${f.flaggedScript}`).join('\n') : '_None._',
  '',
  '## 6. Validity',
  'Synthetic-but-recipe-grounded authorship is a strength (known truth) and a limitation (not organic student behavior). LLM-authored recipes add content/behavior realism; the live-UI capture path and a classroom deployment address the rest. Baseline-detector head-to-head is pending account access. Thresholds remain v1 pending calibration on organic data. Report as a demo-stage benchmark, not a leaderboard.',
  '',
]
writeFileSync('benchmark/metrics.md', md.join('\n'))
console.log('\nwrote benchmark/{labels,results}.jsonl + metrics.md')
