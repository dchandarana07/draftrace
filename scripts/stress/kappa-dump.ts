/**
 * κ-study dump: for each LLM-authored benchmark recipe, emit what an
 * INDEPENDENT adjudicator needs to hand-attribute per-character origin —
 * the final text + the raw external-event evidence (paste texts with
 * cited/uncited status, Ask-AI inserts) in shuffled order — plus the engine's
 * per-character category string (kept OUT of the adjudicator's view; used only
 * afterwards to score agreement).
 *
 *   npx tsx scripts/stress/kappa-dump.ts   →  benchmark/kappa/docs/*.json
 */
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { computeProvenance } from '../../src/lib/provenance'
import { categorize, type Category } from '../../src/lib/categories'
import { buildSession, schema as pmSchema, type Recipe, type Segment } from './lib/student'

const CODE: Record<Category, string> = {
  typed: 'T',
  internal_ai: 'A',
  external_attributed: 'C',
  external_unattributed: 'U',
  residual: 'R',
} as Record<Category, string>

// deterministic shuffle (mulberry32 on a string hash) so runs are reproducible
function shuffled<T>(arr: T[], key: string): T[] {
  let h = 1779033703
  for (const c of key) h = Math.imul(h ^ c.charCodeAt(0), 3432918353)
  const rand = () => {
    h = Math.imul(h ^ (h >>> 16), 2246822507)
    h = Math.imul(h ^ (h >>> 13), 3266489909)
    return ((h ^= h >>> 16) >>> 0) / 4294967296
  }
  const a = [...arr]
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    ;[a[i], a[j]] = [a[j], a[i]]
  }
  return a
}

const recipeDir = 'benchmark/recipes'
if (!existsSync(recipeDir)) throw new Error('benchmark/recipes missing')
const outDir = 'benchmark/kappa/docs'
mkdirSync(outDir, { recursive: true })

let n = 0
for (const f of readdirSync(recipeDir).filter((x) => x.endsWith('.json')).sort()) {
  const rec = JSON.parse(readFileSync(join(recipeDir, f), 'utf8')) as Recipe
  const built = buildSession(rec, 90000 + n * 7)
  const prov = computeProvenance(pmSchema, [], built.events)

  // final text + per-char engine category, walking the doc's text nodes
  let text = ''
  let engine = ''
  prov.finalDoc.descendants((node, pos) => {
    if (!node.isText || !node.text) return
    for (let i = 0; i < node.text.length; i++) {
      const p = pos + i
      const m = prov.liveMetas[p]
      text += node.text[i]
      engine += m ? CODE[categorize(m.origin, m.ts, built.sources)] ?? 'R' : 'R'
    }
    // paragraph breaks: represent as \n so adjudicator offsets stay aligned
    return undefined
  })
  // evidence pack (order shuffled, no positions): what the raw log records
  const evidence: Array<{ kind: string; text: string; cited?: boolean }> = []
  for (const seg of (rec.paragraphs ?? []).flat() as Segment[]) {
    if (seg.origin === 'ai') evidence.push({ kind: 'ai_insert', text: seg.text })
    else if (seg.origin === 'cited') evidence.push({ kind: 'paste', text: seg.text, cited: true })
    else if (seg.origin === 'uncited') evidence.push({ kind: 'paste', text: seg.text, cited: false })
  }

  writeFileSync(join(outDir, rec.id + '.json'), JSON.stringify({
    id: rec.id,
    text,
    engine,           // per-char, same length as text — NOT shown to adjudicators
    evidence: shuffled(evidence, rec.id),
  }, null, 1))
  n++
}
console.log(`wrote ${n} docs to ${outDir}`)
