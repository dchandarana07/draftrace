/** One wording for the replay flag in the class CSV and the per-session package. */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { replayMismatchCell, sealedFromIncompleteReplay } from '../server/lib/replayFlags'

describe('replay_mismatch export cell', () => {
  it.each([
    [null, ''],
    [{ autoSubmitted: null, replayMismatch: null }, ''], // no submission row (left join)
    [{ autoSubmitted: false, replayMismatch: null }, ''],
    [{ autoSubmitted: false, replayMismatch: false }, 'no'],
    [{ autoSubmitted: false, replayMismatch: true }, 'yes'],
    [{ autoSubmitted: true, replayMismatch: null }, 'n/a (auto-sealed)'],
    // The forced seal of an incomplete replay must not read as an ordinary auto-seal.
    [{ autoSubmitted: true, replayMismatch: true }, 'yes (auto-sealed from an incomplete replay)'],
  ])('%j -> %s', (row, cell) => {
    expect(replayMismatchCell(row)).toBe(cell)
  })
  it('flags only an auto-seal from an incomplete replay', () => {
    expect(sealedFromIncompleteReplay({ autoSubmitted: true, replayMismatch: true })).toBe(true)
    expect(sealedFromIncompleteReplay({ autoSubmitted: false, replayMismatch: true })).toBe(false)
    expect(sealedFromIncompleteReplay({ autoSubmitted: true, replayMismatch: null })).toBe(false)
    expect(sealedFromIncompleteReplay(null)).toBe(false)
  })
  it('is the one implementation both exports use', () => {
    // export.csv is DB-backed (no PostgreSQL here), so pin the wiring instead:
    // neither export may carry its own copy of the branch again.
    // summary.csv: the route reads the rows and hands them to summaryCsv().
    const route = readFileSync('server/routes/instructor.ts', 'utf8')
    expect(route).toContain('summaryCsv(rows')
    expect(route).not.toMatch(/'n\/a \(auto-sealed\)'/)
    // Both renderers (summaryCsv and the per-session package) live in
    // exportPackage.ts and call the shared cell.
    const pkg = readFileSync('server/lib/exportPackage.ts', 'utf8')
    expect(pkg).not.toMatch(/'n\/a \(auto-sealed\)'/)
    const summary = pkg.slice(pkg.indexOf('export function summaryCsv('))
    expect(summary.slice(0, summary.indexOf('\n}\n'))).toContain('replayMismatchCell(')
    expect(pkg.match(/replayMismatchCell\(/g)?.length).toBeGreaterThanOrEqual(2)
  })
  it('reaches the instructor list as replayMismatch next to autoSubmitted', () => {
    // GET /sessions (the list) selects it explicitly; GET /sessions/:id returns
    // the whole submission row, which carries it as submission.replayMismatch.
    const src = readFileSync('server/routes/instructor.ts', 'utf8')
    const list = src.slice(src.indexOf("router.get('/sessions',"), src.indexOf('async function summaryCsvFor'))
    expect(list).toMatch(/autoSubmitted: schema\.submissions\.autoSubmitted,[\s\S]*replayMismatch: schema\.submissions\.replayMismatch,/)
    const detail = src.slice(src.indexOf("router.get('/sessions/:id',"))
    expect(detail).toMatch(/\.select\(\)\s*\.from\(schema\.submissions\)/)
  })
})
