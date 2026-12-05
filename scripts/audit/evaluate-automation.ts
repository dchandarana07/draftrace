/** Reproduce the frozen advisory evaluation without exporting text/identifiers.
 * npx tsx scripts/audit/evaluate-automation.ts <KUPA adapter dir> <bot dir> <class raw> <output>
 */
import fs from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { createInterface } from 'node:readline'
import { computeTypeDetection } from '../../src/lib/typeDetection'
import type { ServerEvent } from '../../src/lib/api'
const [kupaDir, botDir, classPath, output] = process.argv.slice(2)
if (!output) throw new Error('Expected adapter directory, bot directory, class export, output path')
const hash = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')
const freeze = JSON.parse(fs.readFileSync('scripts/audit/frozen-rules.json', 'utf8'))
if (hash(fs.readFileSync('src/lib/automationPatterns.ts')) !== freeze.featureAndRuleSourceSha256) throw new Error('Rule source changed after freeze; evaluation is no longer the frozen experiment')
const cohorts: Record<string, any> = {}, inputs: Record<string, string> = {}
const individual = new Map<string, { flagged: boolean; eligible: boolean }>()
function empty() { return { sessions: 0, assessable: 0, patternEligible: 0, flags: 0, uniformWordRhythm: 0, repeatedSpaceDelay: 0, legacyOnlyFlags: 0, abstentions: {} as Record<string, number> } }
function measure(key: string, events: ServerEvent[], words?: number, person?: string) {
  const d = computeTypeDetection(events, words == null ? undefined : { totalWords: words }), r = cohorts[key] ??= empty()
  r.sessions++; r.assessable += !d.scripted.suppressedReason ? 1 : 0
  r.patternEligible += d.automation?.eligible ? 1 : 0
  r.flags += d.scripted.fired ? 1 : 0
  r.uniformWordRhythm += d.automation?.patterns.some(p => p.kind === 'uniform_word_rhythm') ? 1 : 0
  r.repeatedSpaceDelay += d.automation?.patterns.some(p => p.kind === 'repeated_space_delay') ? 1 : 0
  r.legacyOnlyFlags += d.scripted.fired && !d.automation?.patterns.length ? 1 : 0
  if (d.scripted.suppressedReason) r.abstentions[d.scripted.suppressedReason] = (r.abstentions[d.scripted.suppressedReason] ?? 0) + 1
  else if (d.automation && !d.automation.eligible) r.abstentions.extended_pattern_sample_too_small = (r.abstentions.extended_pattern_sample_too_small ?? 0) + 1
  if (person) { const prev = individual.get(person); individual.set(person, { flagged: Boolean(prev?.flagged || d.scripted.fired), eligible: Boolean(prev?.eligible || d.automation?.eligible) }) }
}
for (const task of [1, 2]) {
  const path = join(kupaDir, `kupa-task${task}.jsonl`), digest = createHash('sha256')
  for await (const line of createInterface({ input: fs.createReadStream(path) })) {
    digest.update(line + '\n')
    const s = JSON.parse(line)
    const events = s.events.map(([ts, source, delta, text, from]: any[], id: number) => ({ id, sessionId: s.id, ts, source, delta, steps: [{ from, slice: { content: text ? [{ type: 'text', text }] : [] } }] }))
    measure(`kupa_${task === 1 ? 'transcription' : 'composition'}_${s.split}`, events, undefined, s.split === 'evaluation' ? s.id : undefined)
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
    measure(`${model}_${row.status === 'passed' ? 'complete_development' : 'partial'}`, s.events, row.words)
  }
}
const classBytes = fs.readFileSync(classPath)
inputs.classroom = hash(classBytes)
for (const s of JSON.parse(classBytes.toString()).sessions) measure('classroom_observed', s.events)
const people = [...individual.values()]
const result = { version: freeze, generatedAt: new Date().toISOString(), inputs, cohorts,
  heldOutHumans: { people: people.length, withAnyEligibleTask: people.filter(p => p.eligible).length, flaggedOnEitherTask: people.filter(p => p.flagged).length },
  limitations: ['Bot results are retrospective development evaluation of two known families, not unseen-family accuracy.', 'Human evaluation is a participant-held-out partition of KUPA, with both tasks grouped; capture differs from DraftTrace.', 'Classroom ground truth is unknown.', 'No probability calibration. Abstentions are reported separately; a non-flag is not human verification.', 'Adapter uses input timestamps and deletion/navigation boundary markers; not exact document reconstruction.'] }
fs.writeFileSync(output, JSON.stringify(result, null, 2) + '\n')
console.log(JSON.stringify({ cohorts, heldOutHumans: result.heldOutHumans }, null, 2))
