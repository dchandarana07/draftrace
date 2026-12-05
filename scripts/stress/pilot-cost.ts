/**
 * Measure the ACTUAL cost of the provenance replay as a function of document
 * size, so the 80-student / 300-word pilot can be planned on measurements
 * instead of extrapolation.
 *
 * The replay is the expensive, CPU-bound step that runs synchronously inside
 * POST /submit, so its cost at the pilot's real document size determines
 * whether a submit burst is a problem or a non-event.
 *
 *   npx tsx scripts/stress/pilot-cost.ts
 */
import { schema, buildSession } from './lib/student'
import { proceduralRecipes } from './lib/scenarios'
import { computeProvenance } from '../../src/lib/provenance'

// Build a spread of sessions and keep the longest, so the cost curve extends
// past the pilot's ~1,800 characters and can show whether it stays linear.
const recipes = proceduralRecipes(4, 31337)
const built = recipes
  .map((r, i) => buildSession(r, 7000 + i))
  .sort((a, b) => b.events.length - a.events.length)
  .slice(0, 8)
console.log(`generated ${recipes.length} sessions; longest has ${built[0].events.length} events\n`)

/** Characters in the document produced by replaying the first `n` events. */
function measure(events: any[], n: number) {
  const slice = events.slice(0, n)
  if (slice.length === 0) return null
  // Warm the JIT so the first sample isn't an outlier.
  computeProvenance(schema, [], slice)
  const runs: number[] = []
  for (let k = 0; k < 5; k++) {
    const t0 = performance.now()
    const res = computeProvenance(schema, [], slice)
    runs.push(performance.now() - t0)
    if (k === 4) {
      const chars = res.finalDoc.textBetween(0, res.finalDoc.content.size, '\n').length
      runs.sort((a, b) => a - b)
      return { events: slice.length, chars, median: runs[2], max: runs[4] }
    }
  }
  return null
}

const STEPS = [250, 500, 1000, 1500, 2000, 3000, 4000, 6000, 8000]

console.log('Provenance replay cost vs document size')
console.log('(median of 5 runs, single thread, this machine)\n')
console.log('  events   chars   median ms   max ms')
console.log('  ------   -----   ---------   ------')

const byChars: { chars: number; ms: number }[] = []
for (const n of STEPS) {
  for (const b of built) {
    if (b.events.length < n) continue
    const m = measure(b.events, n)
    if (!m) continue
    console.log(
      `  ${String(m.events).padStart(6)}  ${String(m.chars).padStart(6)}   ${m.median.toFixed(1).padStart(9)}   ${m.max.toFixed(1).padStart(6)}`,
    )
    byChars.push({ chars: m.chars, ms: m.median })
    break
  }
}

// The pilot: two questions, ~300 words, ~1800 characters.
const target = 1800
const near = byChars
  .slice()
  .sort((a, b) => Math.abs(a.chars - target) - Math.abs(b.chars - target))[0]

console.log('\n--- pilot projection -------------------------------------------')
if (near) {
  console.log(`closest measured point to a ~${target}-char answer: ${near.chars} chars -> ${near.ms.toFixed(1)} ms`)
  const eighty = (near.ms * 80) / 1000
  console.log(`80 students submitting, replay serialized on one thread: ${eighty.toFixed(1)} s of CPU total`)
  console.log(`if that burst arrives over 60 s, the last student waits roughly ${Math.max(0, eighty - 60).toFixed(1)} s beyond normal`)
}
console.log('\nNOTE: measured on the dev machine. A shared-vCPU cloud instance is')
console.log('typically 2-4x slower, so multiply accordingly before deciding.')
