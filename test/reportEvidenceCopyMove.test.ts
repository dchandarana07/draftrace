/**
 * Moving the student's own paragraph by copy, paste, then deleting the
 * original (src/components/reportEvidence.ts pasteOutcomes). The provenance
 * engine hands the copy the original's origin, so the final text is typed;
 * the report's per-paste wording must say the same, not "Uncited paste" or
 * "Pasted, then deleted. None of it is in the final text."
 */
import { describe, expect, it } from 'vitest'
import { EditSim, schema, S1, S2, S3 } from './helpers/editSim'
import { computeProvenance } from '../src/lib/provenance'
import { pasteMarkerLabel, pasteOutcomes } from '../src/components/reportEvidence'

const OUTSIDE = 'When the flood finally came in the night the people of the town moved their things to the roof. '

function outcomes(s: EditSim) {
  const prov = computeProvenance(schema, [], s.events)
  return { prov, map: pasteOutcomes(schema, [], s.events, prov) }
}
const pasteIds = (s: EditSim) => s.events.filter((e) => e.source === 'paste' || e.source === 'drop').map((e) => e.id)

/** Type two sentences, copy them, paste the copy at the end. */
function copyToEnd() {
  const s = new EditSim()
  s.type(S1 + S2)
  s.type('\nOk. ')
  const p = s.find(S1)
  const slice = s.copySlice(p, p + S1.length + S2.length)
  s.sel(s.end())
  s.pasteSlice(slice)
  return { s, p }
}

describe('copy, paste, delete the original (a move of own text)', () => {
  it('is "own" when the original is then cut', { timeout: 30_000 }, () => {
    const { s, p } = copyToEnd()
    s.cut(p, p + S1.length + S2.length)
    const { prov, map } = outcomes(s)
    expect(prov.totals.paste).toBe(0)
    const outcome = map.get(pasteIds(s)[0])
    expect(outcome).toBe('own')
    expect(pasteMarkerLabel(outcome, false, 193)).not.toMatch(/Uncited/)
  })

  it('is "own" when the copy was trimmed first, then the original cut', { timeout: 30_000 }, () => {
    const { s, p } = copyToEnd()
    s.backspace(5)
    s.cut(p, p + S1.length + S2.length)
    const { prov, map } = outcomes(s)
    expect(prov.totals.paste).toBe(0)
    expect(prov.totals.typed).toBeGreaterThan(180)
    expect(map.get(pasteIds(s)[0])).toBe('own')
  })

  it('is "own" with a single backspace in the copy before the original is cut', { timeout: 30_000 }, () => {
    const { s, p } = copyToEnd()
    s.backspace(1)
    s.cut(p, p + S1.length + S2.length)
    expect(outcomes(s).map.get(pasteIds(s)[0])).toBe('own')
  })

  it('a copy that stays next to its original is still counted as paste ("kept")', { timeout: 30_000 }, () => {
    const { s } = copyToEnd()
    const { prov, map } = outcomes(s)
    expect(prov.totals.paste).toBeGreaterThan(0)
    expect(map.get(pasteIds(s)[0])).toBe('kept')
  })

  it('a copy deleted in full while its original stays is "deleted" (nothing of it is in the final text)', { timeout: 30_000 }, () => {
    const { s } = copyToEnd()
    s.selectDelete(S1.length + S2.length)
    s.type(S3)
    expect(outcomes(s).map.get(pasteIds(s)[0])).toBe('deleted')
  })

  it('an outside paste deleted in full is still "deleted"', { timeout: 30_000 }, () => {
    const s = new EditSim()
    s.type(S1)
    s.paste(OUTSIDE)
    s.selectDelete(OUTSIDE.length)
    s.type(S3)
    expect(outcomes(s).map.get(pasteIds(s)[0])).toBe('deleted')
  })
})
