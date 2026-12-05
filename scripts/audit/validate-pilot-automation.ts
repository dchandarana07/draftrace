/** Complete pilot compatibility audit, using the instructor's word-count path.
 * Raw input and detailed output belong in ignored/private storage.
 * npx tsx scripts/audit/validate-pilot-automation.ts <raw.json> <private-output.json>
 */
import fs from 'node:fs'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { schema } from '../sim/replay'
import { replayFromAnchor } from '../sim/verify-supplied'
import { computeProvenance } from '../../src/lib/provenance'
import { buildInstructorReport } from '../../src/lib/instructorReport'
import { templatePromptTexts, templateDoc } from '../../src/lib/quizTemplate'
import { computeTypeDetection } from '../../src/lib/typeDetection'
import { typingAutomationStatus } from '../../src/lib/typingCadence'

const [input, output] = process.argv.slice(2)
assert.ok(input && output, 'Expected raw input and private output')
const bytes = fs.readFileSync(input), raw = JSON.parse(bytes.toString())
// The export must be the cohort this validation was written for: name its
// assignment id in PILOT_ASSIGNMENT_ID.
const expectedAssignment = process.env.PILOT_ASSIGNMENT_ID
assert.ok(expectedAssignment, 'Set PILOT_ASSIGNMENT_ID to the pilot assignment id')
assert.equal(raw.assignment.id, expectedAssignment, 'Wrong pilot assignment')
assert.equal(raw.sessions.length, 81, 'Incomplete pilot cohort')
assert.equal(new Set(raw.sessions.map((s: any) => s.session.id)).size, 81)
const rows = raw.sessions.map((s: any, ordinal: number) => {
  assert.equal(s.session.assignmentId, raw.assignment.id)
  assert.ok(s.submission && s.session.submittedAt, 'Unsealed original attempt')
  const provenance = computeProvenance(schema, s.snapshots, s.events)
  const report = buildInstructorReport(provenance, s.sources, { excludeTexts: templatePromptTexts(raw.assignment.questions) })
  const detection = computeTypeDetection(s.events, { totalWords: report.totalWords })
  const anchor = [...s.snapshots].sort((a, b) => a.ts - b.ts)[0]
  let eventOnlyReplayExact = false
  try {
    assert.ok(anchor && s.events.every((e: any) => e.ts > anchor.ts))
    assert.deepEqual(schema.nodeFromJSON(anchor.content).toJSON(), schema.nodeFromJSON(templateDoc(raw.assignment.questions)).toJSON(), 'Initial anchor must be the empty quiz template')
    const events = [...s.events].sort((a, b) => a.ts - b.ts || a.id - b.id)
    assert.deepEqual(replayFromAnchor(anchor, events).doc, schema.nodeFromJSON(s.submission.content).toJSON())
    eventOnlyReplayExact = true
  } catch { /* Report a failure; never repair or discard the recording. */ }
  return { ordinal, sessionId: s.session.id, events: s.events.length, snapshots: s.snapshots.length,
    words: report.totalWords, categories: report.categories.map(({ key, words }) => ({ key, words })),
    provenanceStepsSkipped: provenance.stepsSkipped, eventOnlyReplayExact,
    flagged: detection.scripted.fired, suppression: detection.scripted.suppressedReason ?? null,
    addedRulesEligible: detection.automation?.eligible ?? false,
    patterns: detection.automation?.patterns.map(p => p.kind) ?? [],
    // The panel's own headline helper, so this file cannot drift from the UI.
    status: typingAutomationStatus(detection.scripted) }
})
const summary = { recordings: rows.length, events: rows.reduce((n: number, r: any) => n + r.events, 0),
  snapshots: rows.reduce((n: number, r: any) => n + r.snapshots, 0),
  flagged: rows.filter((r: any) => r.flagged).length, assessable: rows.filter((r: any) => !r.suppression).length,
  addedRulesEligible: rows.filter((r: any) => r.addedRulesEligible).length,
  exactEventOnlyReplays: rows.filter((r: any) => r.eventOnlyReplayExact).length,
  provenanceStepsSkipped: rows.reduce((n: number, r: any) => n + r.provenanceStepsSkipped, 0),
  suppressions: Object.fromEntries([...new Set(rows.map((r: any) => r.suppression).filter(Boolean))].map(reason => [String(reason), rows.filter((r: any) => r.suppression === reason).length])),
  sessionsWithRecordedNonTypedWords: rows.filter((r: any) => r.categories.some((c: any) => c.key !== 'typed' && c.key !== 'residual' && c.words > 0)).length }
const result = { generatedAt: new Date().toISOString(), inputSha256: createHash('sha256').update(bytes).digest('hex'),
  context: 'In-class quiz; no typing automation was known to be in use. Observational compatibility cohort; paste was permitted, prior aggregates informed development, and this is not independent human-only ground truth.',
  summary, rows }
fs.writeFileSync(output, JSON.stringify(result, null, 2) + '\n', { mode: 0o600 })
console.log(JSON.stringify(summary, null, 2))
