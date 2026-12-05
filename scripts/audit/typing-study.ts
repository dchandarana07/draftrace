/** Local-only descriptive audit. No raw text or participant identifiers in output.
 * npx tsx scripts/audit/typing-study.ts <class-raw.json> <experiment-dir> <kupa.json> <output.json>
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { computeTypeDetection } from '../../src/lib/typeDetection'
import { computeSessionMetrics, insertedText } from '../../src/lib/sessionMetrics'
import { typingCadence } from '../../src/lib/typingCadence'
import type { ServerEvent } from '../../src/lib/api'

const [classPath, experimentDir, kupaPath, outputPath] = process.argv.slice(2)
if (!outputPath) throw new Error('Expected class export, experiment directory, KUPA file, output path')
const inputs: Record<string, string> = {}
function load(path: string, key: string) {
  const bytes = readFileSync(path)
  inputs[key] = createHash('sha256').update(bytes).digest('hex')
  return JSON.parse(bytes.toString())
}
const average = (xs: number[]) => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null
function quantile(xs: number[], p: number) {
  if (!xs.length) return null
  const ordered = [...xs].sort((a, b) => a - b), x = (xs.length - 1) * p, i = Math.floor(x)
  return ordered[i] + (ordered[Math.min(i + 1, ordered.length - 1)] - ordered[i]) * (x - i)
}
function cv(xs: number[]) {
  const mean = average(xs)
  return mean && xs.length >= 2 ? Math.sqrt(average(xs.map(x => (x - mean) ** 2))!) / mean : null
}
function features(events: ServerEvent[], words?: number) {
  const sm = computeSessionMetrics(events), cadence = typingCadence(events)
  const detection = computeTypeDetection(events, words == null ? undefined : { totalWords: words })
  const motor = cadence.gaps.filter(g => g < 1000)
  const correctionDelays: number[] = []
  let deletionTs: number | null = null
  for (const e of [...events].sort((a, b) => a.ts - b.ts)) {
    if (e.source !== 'input') { deletionTs = null; continue }
    const text = (Array.isArray(e.steps) ? e.steps : []).map(insertedText).join('')
    if (deletionTs != null && text.length === 1 && e.delta === 1) {
      const delay = e.ts - deletionTs
      if (delay > 0 && delay <= 10_000) correctionDelays.push(delay)
    }
    deletionTs = e.delta < 0 && !text ? e.ts : null
  }
  return {
    measurable: sm.measurable, scripted: detection.scripted.fired,
    suppressed: detection.scripted.suppressedReason ?? null,
    copyTyping: detection.copyTyping.fired,
    features: {
      validIntervals: cadence.gaps.length,
      motorCV: motor.length >= 150 ? cv(motor) : null,
      intervalP10Ms: quantile(cadence.gaps, .1), intervalMedianMs: quantile(cadence.gaps, .5), intervalP90Ms: quantile(cadence.gaps, .9),
      burstMeanChars: sm.pBurstMeanChars, pauses: sm.planningPauses,
      pausesPer100Chars: sm.typedChars ? sm.planningPauses / sm.typedChars * 100 : null,
      deletionEdits: sm.revisions,
      deletionsPer100Chars: sm.typedChars ? sm.revisions / sm.typedChars * 100 : null,
      positionJumps: sm.nonLinearEdits,
      jumpsPer100Chars: sm.typedChars ? sm.nonLinearEdits / sm.typedChars * 100 : null,
      correctionDelayMedianMs: quantile(correctionDelays, .5),
      correctionPairs: correctionDelays.length,
    },
  }
}
function summarize(rows: ReturnType<typeof features>[]) {
  const measurable = rows.filter(r => r.measurable)
  return {
    sessions: rows.length, measurable: measurable.length,
    scriptedFlags: rows.filter(r => r.scripted).length,
    copyTypingFlags: rows.filter(r => r.copyTyping).length,
    suppressed: rows.reduce((out, r) => { if (r.suppressed) out[r.suppressed] = (out[r.suppressed] ?? 0) + 1; return out }, {} as Record<string, number>),
    summaryPopulation: 'measurable sessions; unavailable feature values omitted, n reported per feature',
    features: Object.fromEntries(Object.keys(rows[0]?.features ?? {}).map(key => {
      const values = measurable.map(r => r.features[key as keyof typeof r.features]).filter((v): v is number => v != null && Number.isFinite(v))
      return [key, { n: values.length, median: quantile(values, .5), p25: quantile(values, .25), p75: quantile(values, .75), min: values.length ? Math.min(...values) : null, max: values.length ? Math.max(...values) : null }]
    })),
  }
}
const classData = load(classPath, 'class')
const cohorts: Record<string, unknown> = {
  classroom_observed: summarize(classData.sessions.map((s: { events: ServerEvent[] }) => features(s.events))),
}
for (const model of ['markov', 'personality']) {
  const raw = load(join(experimentDir, model, 'raw.json'), `${model}_raw`)
  const verification = load(join(experimentDir, model, 'verification.json'), `${model}_verification`)
  if (verification.summary.rawSha256 !== inputs[`${model}_raw`]) throw new Error(`${model} raw export hash mismatch`)
  const passed = new Map<string, { words: number }>(verification.rows.filter((r: any) => r.status === 'passed').map((r: any) => [r.sessionId, r]))
  const complete = raw.sessions.filter((s: any) => passed.has(s.session.id))
  if (complete.length !== passed.size || new Set(complete.map((s: any) => s.session.id)).size !== passed.size) throw new Error('Complete cohort does not match verified sessions')
  cohorts[model] = {
    ...summarize(complete.map((s: any) => features(s.events, passed.get(s.session.id)!.words))),
    historicalScriptedFlags: verification.summary.scriptedFlags,
    retainedPartialAttempts: summarize(raw.sessions.filter((s: any) => !passed.has(s.session.id)).map((s: any) => features(s.events))),
  }
}
const kupa = load(kupaPath, 'kupa_reconstructed')
cohorts.kupa_reconstructed = summarize(kupa.map((s: any) => features(s.events, s.finalText.trim().split(/\s+/).length)))
const result = {
  generatedAt: new Date().toISOString(), inputs,
  limitations: [
    'Descriptive exploration, not a trained classifier or held-out evaluation. No thresholds fitted.',
    'Classroom is observed behavior, not verified human-only input or authorship ground truth.',
    'Bot conditions contain paired answers and participants; they are not independent samples.',
    'Different content lengths, deadlines, tasks, browser/OS and capture paths confound differences.',
    'KUPA traces are reconstructed through an adapter; prior thresholds used this corpus, so it is not a holdout.',
    'Intervals are document edits, not keydown/keyup. Corrections, chunks, structural edits and focus transitions break interval continuity.',
    'Classroom word floor uses the existing net-length approximation; bot word floors use verified answer counts.',
    'Position jumps include forward movement and transitions between answers; not necessarily semantic revision.',
    'Deletion counts include all history (undo/redo) events as well as negative-delta input edits; not Backspace counts.',
    'Pause counts cover input-ending gaps from 2 seconds to under 3 minutes, including reading/inactivity.',
  ], cohorts,
}
writeFileSync(outputPath, JSON.stringify(result, null, 2) + '\n', { mode: 0o600 })
console.log(JSON.stringify(Object.fromEntries(Object.entries(cohorts).map(([k, v]: [string, any]) => [k, { sessions: v.sessions, measurable: v.measurable, scriptedFlags: v.scriptedFlags, suppressed: v.suppressed }]))))
