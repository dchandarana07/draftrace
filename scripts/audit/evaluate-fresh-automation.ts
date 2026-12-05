/** Compare frozen default/experimental modes on independently verified browser
 * recordings. Never tune thresholds, regenerate runs or emit participant text.
 * npx tsx scripts/audit/evaluate-fresh-automation.ts <raw> <verification> <output> [plans]
 */
import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { computeTypeDetection } from '../../src/lib/typeDetection'
import { AUTOMATION_PATTERN_LIMITS, AUTOMATION_PATTERN_VERSION } from '../../src/lib/automationPatterns'
const [rawPath, verificationPath, output, plansPath] = process.argv.slice(2)
if (!output) throw new Error('Expected raw browser export, verification summary, output')
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const bytes = fs.readFileSync(rawPath), raw = JSON.parse(bytes.toString()), verification = JSON.parse(fs.readFileSync(verificationPath, 'utf8'))
if (digest(bytes) !== verification.rawSha256) throw new Error('Raw browser export does not match independent verification')
const planBytes = plansPath ? fs.readFileSync(plansPath) : null
if (planBytes && digest(planBytes) !== verification.plansSha256) throw new Error('Plan hash differs from predeclared verification')
const plans = new Map<string, any>(planBytes ? JSON.parse(planBytes.toString()).map((p: any) => [p.id, p]) : [])
const verified = new Map<string, any>(verification.rows.map((row: any) => [row.id, row]))
if (verified.size !== raw.sessions.length) throw new Error('Unexpected recording membership')
const cohorts: Record<string, { runs: number; verified: number; defaultFlags: number; experimentalFlags: number; passageEligible: number; passagesEvaluated: number }> = {}
const rows: any[] = [], seen = new Set<string>()
for (const session of raw.sessions) {
  const label = String(session.session.title ?? '').replace(/^SYNTHETIC /, '')
  if (seen.has(label)) throw new Error('Duplicate synthetic plan label')
  seen.add(label)
  const v = verified.get(label)
  if (!v || !v.verified) throw new Error('Recording lacks successful independent verification')
  const normal = computeTypeDetection(session.events, { totalWords: v.words })
  const experimental = computeTypeDetection(session.events, { totalWords: v.words, includeExperimentalPassages: true })
  const cohort = cohorts[v.condition] ??= { runs: 0, verified: 0, defaultFlags: 0, experimentalFlags: 0, passageEligible: 0, passagesEvaluated: 0 }
  cohort.runs++; cohort.verified++; cohort.defaultFlags += +normal.scripted.fired; cohort.experimentalFlags += +experimental.scripted.fired
  const passages = experimental.automation?.features.passagesEvaluated ?? 0
  cohort.passageEligible += +(passages > 0); cohort.passagesEvaluated += passages
  const plan = plans.get(v.id)
  if (planBytes && !plan) throw new Error('Verified recording lacks predeclared plan')
  let planned: unknown = null
  if (plan) {
    let position = 1
    const events = plan.keys.map((key: any, id: number) => {
      const deleting = key.kind === 'backspace', from = deleting ? --position : position++
      return { id, sessionId: v.id, ts: Math.round(key.t), source: 'input', delta: deleting ? -1 : 1, steps: [{ from, to: deleting ? from + 1 : from, slice: { content: deleting ? [] : [{ type: 'text', text: key.ch }] } }] }
    })
    const beforeBrowser = computeTypeDetection(events, { totalWords: v.words })
    const beforeBrowserExperimental = computeTypeDetection(events, { totalWords: v.words, includeExperimentalPassages: true })
    planned = { defaultFlagged: beforeBrowser.scripted.fired, experimentalFlagged: beforeBrowserExperimental.scripted.fired, patternFeatures: beforeBrowser.automation?.features }
  }
  rows.push({ planned, id: v.id, condition: v.condition, default: { flagged: normal.scripted.fired, suppressedReason: normal.scripted.suppressedReason ?? null, score: normal.scripted.score, basicFeatures: normal.scripted.features, patternFeatures: normal.automation?.features },
    experimental: { flagged: experimental.scripted.fired, suppressedReason: experimental.scripted.suppressedReason ?? null, passagesEvaluated: passages, patterns: experimental.automation?.patterns ?? [] } })
}
const paths = ['src/lib/automationPatterns.ts', 'src/lib/typingCadence.ts', 'src/lib/typeDetection.ts', 'src/lib/sessionMetrics.ts', 'scripts/audit/evaluate-fresh-automation.ts']
const result = { generatedAt: new Date().toISOString(), version: AUTOMATION_PATTERN_VERSION, thresholdsRetuned: false, limits: AUTOMATION_PATTERN_LIMITS,
  rawSha256: digest(bytes), verificationSha256: digest(fs.readFileSync(verificationPath)), plansSha256: verification.plansSha256,
  sourceHashes: Object.fromEntries(paths.map(path => [path, digest(fs.readFileSync(path))])), cohorts, rows,
  limitations: ['Four predeclared fixed-seed synthetic browser runs, two known families and one shared text; no human validation.', 'Experimental passage scanning remains off by default; its available human-exposure validation gap is unchanged.', 'This is a frozen post-run mode comparison, not threshold selection or permission to discard misses.', 'Browser overhead adds to generated delays; recorded transaction times are the detector input.'] }
fs.writeFileSync(output, JSON.stringify(result, null, 2) + '\n')
console.log(JSON.stringify({ cohorts, rows }, null, 2))
