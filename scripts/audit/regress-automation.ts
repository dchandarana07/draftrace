/** Local retrospective regression; previously evaluated data is NOT a fresh holdout.
 * npx tsx scripts/audit/regress-automation.ts <KUPA adapter dir> <verified bot dir> <output>
 * Writes only aggregate counts and source/input hashes, never text or person IDs.
 */
import fs from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { createInterface } from 'node:readline'
import { computeTypeDetection } from '../../src/lib/typeDetection'
import { AUTOMATION_PATTERN_VERSION, AUTOMATION_PATTERN_LIMITS } from '../../src/lib/automationPatterns'
import type { ServerEvent } from '../../src/lib/api'
const [kupaDir, botDir, output] = process.argv.slice(2)
if (!output) throw new Error('Expected adapter directory, verified bot directory and output')
const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const cohorts: Record<string, { sessions: number; flags: number; shippedFlags: number; assessable: number; patternEligible: number; localized: number; passageEligible: number; passagesEvaluated: number; abstentions: Record<string, number> }> = {}
const inputs: Record<string, string> = {}, people = new Map<string, { flagged: boolean; eligible: boolean; passageEligible: boolean }>()
function measure(key: string, events: ServerEvent[], words?: number, person?: string) {
  const d = computeTypeDetection(events, { totalWords: words, includeExperimentalPassages: true })
  const r = cohorts[key] ??= { sessions: 0, flags: 0, shippedFlags: 0, assessable: 0, patternEligible: 0, localized: 0, passageEligible: 0, passagesEvaluated: 0, abstentions: {} }
  r.shippedFlags += +computeTypeDetection(events, { totalWords: words }).scripted.fired
  r.sessions++; r.flags += +d.scripted.fired; r.assessable += +!d.scripted.suppressedReason
  r.patternEligible += +(d.automation?.eligible ?? false)
  r.localized += +(d.automation?.patterns.some(p => p.scope === 'passage') ?? false)
  r.passageEligible += +((d.automation?.features.passagesEvaluated ?? 0) > 0)
  r.passagesEvaluated += d.automation?.features.passagesEvaluated ?? 0
  if (d.scripted.suppressedReason) r.abstentions[d.scripted.suppressedReason] = (r.abstentions[d.scripted.suppressedReason] ?? 0) + 1
  if (person) {
    const previous = people.get(person)
    people.set(person, { flagged: Boolean(previous?.flagged || d.scripted.fired), eligible: Boolean(previous?.eligible || d.automation?.eligible), passageEligible: Boolean(previous?.passageEligible || (d.automation?.features.passagesEvaluated ?? 0) > 0) })
  }
}
for (const task of [1, 2]) {
  const path = join(kupaDir, `kupa-task${task}.jsonl`), digest = createHash('sha256')
  for await (const line of createInterface({ input: fs.createReadStream(path) })) {
    digest.update(line + '\n')
    const s = JSON.parse(line)
    const events = s.events.map(([ts, source, delta, text, from]: any[], id: number) => ({ id, sessionId: s.id, ts, source, delta, steps: [{ from, slice: { content: text ? [{ type: 'text', text }] : [] } }] }))
    measure(`kupa_${task === 1 ? 'copying' : 'essay'}_${s.split}`, events, undefined, s.id)
  }
  inputs[`kupa_task${task}_adapter`] = digest.digest('hex')
}
for (const model of ['markov', 'personality']) {
  const bytes = fs.readFileSync(join(botDir, model, 'raw.json')), raw = JSON.parse(bytes.toString())
  const manifest = JSON.parse(fs.readFileSync(join(botDir, model, 'verification.json'), 'utf8'))
  inputs[`${model}_raw`] = hash(bytes)
  if (inputs[`${model}_raw`] !== manifest.summary.rawSha256) throw new Error(`${model} raw hash mismatch`)
  const rows = new Map<string, any>([...manifest.rows, ...(manifest.failures ?? [])].map((r: any) => [r.sessionId, r]))
  if (new Set(raw.sessions.map((s: any) => s.session.id)).size !== rows.size) throw new Error('Unexpected cohort membership')
  for (const s of raw.sessions) {
    const row = rows.get(s.session.id)
    if (!row) throw new Error('Unexpected session')
    measure(`${model}_${row.status === 'passed' ? 'complete' : 'partial'}`, s.events, row.words)
  }
}
const sourceFiles = ['src/lib/automationPatterns.ts', 'src/lib/typingCadence.ts', 'src/lib/typeDetection.ts', 'src/lib/sessionMetrics.ts', 'scripts/audit/regress-automation.ts']
const sourceHashes = Object.fromEntries(sourceFiles.map(path => [path, hash(fs.readFileSync(path))]))
const result = { mode: 'Research-only passage opt-in; shippedFlags separately records default behavior', generatedAt: new Date().toISOString(), version: AUTOMATION_PATTERN_VERSION, limits: AUTOMATION_PATTERN_LIMITS,
  sourceHashes, inputs, cohorts, humans: { people: people.size, withEligibleTask: [...people.values()].filter(x => x.eligible).length, withPassageEligibleTask: [...people.values()].filter(x => x.passageEligible).length, flaggedPeople: [...people.values()].filter(x => x.flagged).length },
  limitations: ['Retrospective regression on previously evaluated participants and known bot families; no fresh holdout.', 'KUPA capture differs from DraftTrace. Classroom human-only ground truth is unavailable.', 'Passage scans create multiple opportunities per person; flag counts are measured per recording and per person, not per window.', 'Non-flags and abstentions do not establish human input; exact human-trace replay remains indistinguishable.'] }
fs.writeFileSync(output, JSON.stringify(result, null, 2) + '\n')
console.log(JSON.stringify({ cohorts, humans: result.humans }, null, 2))
