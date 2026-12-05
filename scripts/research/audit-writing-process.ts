/** Aggregate-only compatibility check, not ground-truth copying evaluation.
 * npx tsx scripts/research/audit-writing-process.ts <quiz raw JSON> <aggregate output>
 */
import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { getSchema } from '@tiptap/core'
import { extensions } from '../../src/editor/extensions'
import { computeWritingProcess } from '../../src/lib/writingProcess'
import { templateDoc } from '../../src/lib/quizTemplate'
const [input, output] = process.argv.slice(2)
if (!input || !output) throw new Error('Expected raw quiz JSON and aggregate output path')
const bytes = fs.readFileSync(input)
const raw = JSON.parse(bytes.toString())
if (!Array.isArray(raw.assignment?.questions) || !raw.assignment.questions.length) throw new Error('Expected known quiz template')
const initialDoc = templateDoc(raw.assignment.questions)
const schema = getSchema(extensions)
const statuses: Record<string, number> = {}, reasons: Record<string, number> = {}
let events = 0, replayedEvents = 0, inputs = 0, replayedInputs = 0, withVerifiedFinal = 0
for (const session of raw.sessions) {
  const finalDoc = session.submission?.content
  if (!finalDoc) { reasons.missing_submission = (reasons.missing_submission ?? 0) + 1; continue }
  const result = computeWritingProcess(schema, session.events, { initialDoc, finalDoc })
  statuses[result.status] = (statuses[result.status] ?? 0) + 1
  if (result.reason) reasons[result.reason] = (reasons[result.reason] ?? 0) + 1
  if (result.status === 'observed') withVerifiedFinal++
  events += result.coverage.events; replayedEvents += result.coverage.replayedEvents
  inputs += result.coverage.inputEvents; replayedInputs += result.coverage.replayedInputEvents
}
const result = { rawSha256: createHash('sha256').update(bytes).digest('hex'),
  featureSourceSha256: createHash('sha256').update(fs.readFileSync('src/lib/writingProcess.ts')).digest('hex'),
  sessions: raw.sessions.length, statuses, reasons, withVerifiedFinal,
  coverage: { events, replayedEvents, inputTransactions: inputs, replayedInputTransactions: replayedInputs },
  limitations: ['Classroom compatibility only; no copying or composition ground-truth labels.', 'Final document equality includes structure and marks.', 'Aggregate report contains no student text or identifiers.'] }
fs.writeFileSync(output, JSON.stringify(result, null, 2) + '\n')
console.log(JSON.stringify(result, null, 2))
