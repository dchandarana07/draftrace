/** Review follow-up (item 41): the report loads only snapshots that differ,
 *  but its "this record" note said "Recorded: N document snapshots" with the
 *  loaded count. It now says how many are stored and how many are loaded. */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { snapshotCountText } from '../src/components/reportEvidence'

describe('snapshot counts in the report', () => {
  it('stored and loaded, when idle copies were left out', () => {
    expect(snapshotCountText(900, 50, 200)).toBe('Recorded: 900 edit events and 200 document snapshots stored; 50 loaded here (150 identical copies left out).')
    expect(snapshotCountText(3, 1, 2)).toContain('(1 identical copy left out)')
  })
  it('one number when nothing was left out', () => {
    expect(snapshotCountText(10, 4, 4)).toBe('Recorded: 10 edit events and 4 document snapshots.')
  })
  it('an older server sends no stored count: says "loaded", never "Recorded" for the loaded count alone', () => {
    expect(snapshotCountText(10, 4, undefined)).toBe('Recorded: 10 edit events and 4 document snapshots loaded.')
  })
  it('the detail route sends the stored count', () => {
    const src = readFileSync(new URL('../server/routes/instructor.ts', import.meta.url), 'utf8')
    expect(src).toContain('snapshotsStored: snapshotMetas.length')
    const page = readFileSync(new URL('../src/pages/InstructorDetail.tsx', import.meta.url), 'utf8')
    // Edit events counted without the "could not be uploaded" markers (they are not writing).
    expect(page).toContain('snapshotCountText(detail.events.length - setAsideCount(detail.events), detail.snapshots.length, detail.snapshotsStored)')
  })
})
