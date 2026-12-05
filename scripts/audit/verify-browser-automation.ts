/** Independently verify every fresh browser attempt from raw persisted evidence. */
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { schema } from '../sim/replay'
import { answerTexts } from '../sim/supplied-answers'
import { replayFromAnchor, sequenceAudit, receiptAudit } from '../sim/verify-supplied'
import { templateDoc, templatePromptTexts } from '../../src/lib/quizTemplate'
import { computeProvenance } from '../../src/lib/provenance'
import { buildInstructorReport } from '../../src/lib/instructorReport'
import { computeTypeDetection } from '../../src/lib/typeDetection'
import { Step } from '@tiptap/pm/transform'
const [rawPath, planPath, resultsDir, output] = process.argv.slice(2)
assert.ok(output, 'Expected raw, plans, browser results and aggregate output')
const bytes = fs.readFileSync(rawPath), raw = JSON.parse(bytes.toString())
const planBytes = fs.readFileSync(planPath), plans = JSON.parse(planBytes.toString())
assert.equal(raw.sessions.length, plans.length, 'Missing or additional attempts')
assert.equal(new Set(plans.map((p: any) => p.id)).size, plans.length, 'Duplicate plan IDs')
assert.equal(new Set(raw.sessions.map((s: any) => s.session.id)).size, plans.length, 'Duplicate sessions')
const rows: any[] = []
for (const plan of plans) {
  const report = JSON.parse(fs.readFileSync(path.join(resultsDir, plan.id + '.json'), 'utf8'))
  const matches = raw.sessions.filter((s: any) => s.session.id === report.sessionId)
  assert.equal(matches.length, 1, 'Missing or repeated attempt')
  const s = matches[0], errors: string[] = []
  let reconstructedFormattingUndos = 0
  try {
    assert.equal(s.session.assignmentId, raw.assignment.id)
    assert.equal(report.id, plan.id); assert.equal(report.seed, plan.seed); assert.equal(report.condition, plan.condition)
    assert.equal(s.studentName, 'SYNTHETIC ' + plan.id)
    assert.equal(report.pass, true, 'Browser runner failed')
    assert.equal(report.keysTyped, plan.keys.length)
    assert.ok(s.submission && s.session.submittedAt)
    assert.equal(s.submission.autoSubmitted, false)
    assert.equal(s.submission.replayMismatch, false)
    const { ordered } = sequenceAudit(s.events)
    receiptAudit(ordered, s.session.submittedAt)
    const anchor = [...s.snapshots].sort((a: any, b: any) => a.ts - b.ts)[0]
    assert.ok(anchor && anchor.ts < ordered[0].ts)
    assert.deepEqual(schema.nodeFromJSON(anchor.content).toJSON(), schema.nodeFromJSON(templateDoc(raw.assignment.questions)).toJSON())
    const replay = replayFromAnchor(anchor, ordered)
    assert.deepEqual(replay.doc, schema.nodeFromJSON(s.submission.content).toJSON())
    assert.deepEqual(answerTexts(replay.doc), [plan.text])
    // The browser's literal-key helper may undo smart-quote formatting with a
    // real extra Backspace. This batch runner did not store its undo counter.
    // Account for every event against the fixed key plan instead of assuming
    // one planned key equals one edit or silently allowing surplus events.
    const inputs = ordered.filter((e: any) => e.source === 'input')
    assert.ok(ordered.filter((e: any) => e.source !== 'input').every((e: any) => e.steps.length === 0))
    let state = schema.nodeFromJSON(anchor.content), cursor = 0, expected = ''
    const apply = (event: any) => {
      assert.ok(event, 'Missing recorded keyboard edit')
      for (const json of event.steps) {
        const result = Step.fromJSON(schema, json).apply(state)
        assert.ok(result.doc && !result.failed, 'Keyboard-step audit failed')
        state = result.doc!
      }
      return answerTexts(state.toJSON())[0]
    }
    for (const key of plan.keys) {
      expected = key.kind === 'backspace' ? expected.slice(0, -1) : expected + key.ch
      const actual = apply(inputs[cursor++])
      if (actual !== expected) {
        assert.ok(key.kind === 'char' && ['\'', '"'].includes(key.ch), 'Unexplained extra editor action')
        const variants = key.ch === "'" ? ['\u2018', '\u2019'] : ['\u201c', '\u201d']
        assert.ok(variants.some(quote => actual === expected.slice(0, -1) + quote), 'Formatting changed more than the newly inserted quote')
        const undo = inputs[cursor++]
        assert.ok(undo && undo.delta === 0 && undo.steps.length === 2 && undo.steps.every((step: any) => step.stepType === 'replace'), 'Unexpected smart-quote undo structure')
        assert.equal(apply(undo), expected, 'Formatting undo did not restore literal input')
        reconstructedFormattingUndos++
      }
    }
    assert.equal(cursor, inputs.length, 'Unaccounted recorded input edits')
    assert.equal(inputs.length, report.keysTyped + reconstructedFormattingUndos)
    assert.equal(s.sources.length, 0); assert.equal(s.chat.length, 0)
  } catch (error) { errors.push(error instanceof Error ? error.message.split('\n')[0].slice(0, 200) : 'Verification failed') }
  let words: number | null = null, d: ReturnType<typeof computeTypeDetection> | null = null
  try {
    const provenance = computeProvenance(schema, s.snapshots, s.events)
    assert.equal(provenance.stepsSkipped, 0, 'Provenance skipped steps')
    words = buildInstructorReport(provenance, s.sources, { excludeTexts: templatePromptTexts(raw.assignment.questions) }).totalWords
    d = computeTypeDetection(s.events, { totalWords: words })
  } catch (error) { errors.push(error instanceof Error ? error.message.split('\n')[0].slice(0, 200) : 'Report reconstruction failed') }
  const input = s.events.filter((e: any) => e.source === 'input')
  const span = input.length > 1 ? input.at(-1).ts - input[0].ts : null
  rows.push({ id: plan.id, condition: plan.condition, verified: !errors.length, errors,
    words, events: s.events.length, recordedEditDurationMs: span, plannedKeyDurationMs: plan.keys.at(-1).t,
    observedFinalWordsPerElapsedMinute: words != null && span != null && span > 0 ? words / (span / 60000) : null, nominalGeneratorWpm: plan.wpm,
    plannedBackspacesPerformed: report.backspaces, reconstructedFormattingUndos,
    flagged: d?.scripted.fired ?? false,
    suppression: d ? d.scripted.suppressedReason ?? null : 'assessment_failed', addedRulesEligible: d?.automation?.eligible ?? false,
    patterns: d?.automation?.patterns.map(p => p.kind) ?? [], features: d?.automation?.features ?? null })
}
const conditions = Object.fromEntries([...new Set(rows.map(r => r.condition))].map(condition => {
  const group = rows.filter(r => r.condition === condition)
  return [condition, { runs: group.length, verified: group.filter(r => r.verified).length,
    flags: group.filter(r => r.flagged).length, assessable: group.filter(r => !r.suppression).length,
    addedRulesEligible: group.filter(r => r.addedRulesEligible).length }]
}))
fs.writeFileSync(output, JSON.stringify({ generatedAt: new Date().toISOString(),
  rawSha256: createHash('sha256').update(bytes).digest('hex'), plansSha256: createHash('sha256').update(planBytes).digest('hex'),
  conditions, rows, limitations: ['Synthetic fixed passages; not independent texts or human participants.',
    'Real browser overhead and concurrent scheduling add to planned delays; observed timing is the detection input.',
    'Only the declared conditions were tested; not universal sensitivity or probability calibration.'] }, null, 2) + '\n')
console.log(JSON.stringify(conditions, null, 2))
if (rows.some(r => !r.verified)) process.exitCode = 1
