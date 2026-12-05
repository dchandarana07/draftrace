/**
 * Sentences the coding pages tell students that rest on facts elsewhere in the code:
 *  - the automatic submit at the time limit stays true of the server's sweeper
 *    (sealExpiredCodeAttempts): it seals no earlier than the ingest grace plus its margin after
 *    the limit. The workspace states no time of its own; if one is ever written there, it must
 *    not be sooner than the sweeper can seal.
 *  - the entry page and the workspace name the same browsers (RUN_BROWSERS).
 */
import { describe, expect, it } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { RUN_BROWSERS } from '../src/code/runnerProbe'
import { DEADLINE_INGEST_GRACE_MS, LATE_WRITE_GRACE_MS } from '../server/lib/assignmentGate'

const sources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
  d.isDirectory() ? sources(`${dir}/${d.name}`) : /\.(ts|tsx)$/.test(d.name) ? [`${dir}/${d.name}`] : [])

describe('automatic submit wording in the coding workspace', () => {
  it('names no time sooner than the sweeper can seal', () => {
    // The margin sealExpiredCodeAttempts adds: 15 s plus a student's submit wait (read from the
    // source: importing server/lib/codeAttempts.ts needs a database).
    const sweeper = readFileSync('server/lib/codeAttempts.ts', 'utf8')
    expect(sweeper).toMatch(/const margin = 15_000 \+ WARM\.submitWaitMs/)
    const submitWaitMs = Number(/WARM_DEFAULTS = Object\.freeze\(\{[^}]*submitWaitMs: ([\d_]+)/.exec(sweeper)![1].replace(/_/g, ''))
    expect(submitWaitMs).toBeGreaterThan(0)
    const earliest = Math.min(DEADLINE_INGEST_GRACE_MS, LATE_WRITE_GRACE_MS) + 15_000 + submitWaitMs
    const claims: string[] = []
    for (const f of sources('ide/src')) {
      const text = readFileSync(f, 'utf8')
      for (const m of text.matchAll(/submitted automatically[^'`"]*?(\d+)\s*minutes?/g)) {
        claims.push(`${f}: ${m[0]}`)
        expect(Number(m[1]) * 60_000, `${f}: "${m[0]}"`).toBeGreaterThanOrEqual(earliest)
      }
    }
    // Today the workspace says it will be submitted automatically, with no time.
    expect(claims).toEqual([])
    expect(readFileSync('ide/src/session/session.ts', 'utf8')).toMatch(/will be submitted automatically\./)
  })
})

describe('browsers named to students', () => {
  it('the entry page and the workspace name the same ones', () => {
    const entryPage = readFileSync('src/pages/CodeEntry.tsx', 'utf8')
    expect(entryPage).toMatch(/Works in an up-to-date \{RUN_BROWSERS\} on a laptop or desktop\./)
    expect(entryPage).not.toMatch(/Chrome or Edge|Works best/)
    expect(readFileSync('ide/src/entry.ts', 'utf8')).toMatch(/const BROWSERS = RUN_BROWSERS/)
    // ide/index.html runs before any module loads, so it holds the words itself.
    expect(readFileSync('ide/index.html', 'utf8')).toContain(`up-to-date ${RUN_BROWSERS}.`)
    // runModel.ts names only Chrome and Edge on purpose: typed input to Python needs JSPI (NO_TYPED_INPUT_WORDS).
    for (const f of sources('ide/src').filter((f) => !f.endsWith('/runModel.ts'))) {
      for (const m of readFileSync(f, 'utf8').matchAll(/(?:in|try) an up-to-date ([A-Z][^.,]*(?:, [A-Z][^.,]*)* or [A-Z]\w+)/g)) {
        expect(m[1], `${f}: ${m[0]}`).toBe(RUN_BROWSERS)
      }
    }
  })
})
