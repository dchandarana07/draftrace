/** Instructor wording for the late counts must say only what device time and
 *  arrival time can show. The old chip told the instructor a student whose
 *  laptop clock ran 3 minutes fast had "a changed clock or a modified page",
 *  and called every closed-lid drain "late". */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { lateChip } from '../src/lib/recorderTiming'
import { setAsideCopy } from '../src/lib/recorderQuarantine'

const accusing = /modified|doctored|tamper|changed clock|less innocent|cheat/i

describe('late chips', () => {
  it('shows nothing for an on-time attempt', () => {
    expect(lateChip(0, 0, 0)).toBeNull()
  })
  it('a fast device clock (late stamps, nothing arrived late) is neutral and says nothing was written after the cutoff', () => {
    const c = lateChip(12, 0, 0)!
    expect(c.tone).toBe('neutral')
    expect(c.label).toBe('clock ahead')
    expect(c.title).toMatch(/clock was running ahead/)
    // Only what the 2-minute cutoff supports: nothing ARRIVED after it, so
    // nothing was written after it. Events between the deadline and the
    // cutoff (accepted for 15 minutes) are not ruled out.
    expect(c.title).toMatch(/Nothing reached the server more than 2 minutes after the deadline, so nothing was written after then/)
    expect(c.title).not.toMatch(/Nothing was written late/)
    expect(c.title).not.toMatch(accusing)
  })
  it('a closed-lid drain is "arrived late", never "late", and does not claim when it was written', () => {
    const c = lateChip(0, 30, 0)!
    expect(c.label).toBe('30 arrived late')
    expect(c.tone).toBe('caution')
    expect(c.title).toMatch(/does not say when it was written/)
    expect(c.title).not.toMatch(accusing)
  })
  it('both counts: asks for review and names the innocent explanation too', () => {
    const c = lateChip(4, 9, 4)!
    expect(c.tone).toBe('review')
    expect(c.label).toBe('4 late-stamped')
    expect(c.title).toMatch(/device clock running ahead/)
    expect(c.title).not.toMatch(accusing)
  })
  it('a student who only came back to the tab after time was up gets the arrived-late chip, never late-stamped', () => {
    // The late-stamped count leaves attention events out (eventCountSql.ts,
    // as lateCounts does): a closed lid reopened after the bell records one
    // "visible again" event stamped after the deadline, which is not an edit.
    // Its drain still arrives late, so the chip is "arrived late" and names
    // the tab return as an explanation.
    const c = lateChip(0, 31, 0)!
    expect(c.label).toBe('31 arrived late')
    expect(c.title).toMatch(/came back to the tab after time was up/)
    expect(c.title).not.toMatch(/with device times before it/) // the return itself is stamped late
    expect(lateChip(1, 31, 1)!.title).toMatch(/Leaving or returning to the tab is not counted as an edit/)
  })
  it('a fast clock plus a laptop reopened after the bell (only a tab return arrived late) is never the review chip', () => {
    // Challenger repro: device clock 3 min fast, so every edit is stamped
    // late (but arrived in time); the only late arrival is the "visible
    // again" event of a lid reopened after the bell. No edit both carries a
    // late device time and arrived late.
    const c = lateChip(40, 1, 0)!
    expect(c.tone).not.toBe('review')
    expect(c.label).not.toMatch(/late-stamped/)
    expect(c.title).toMatch(/clock was running ahead/)
    expect(c.title).not.toMatch(/Writing after time was up/)
    expect(c.title).not.toMatch(/Nothing reached the server more than 2 minutes after the deadline/)
  })
  it('the review chip needs edits that were both stamped and received after the cutoff, and counts those', () => {
    const c = lateChip(40, 6, 5)!
    expect(c.tone).toBe('review')
    expect(c.label).toBe('5 late-stamped')
    expect(c.title).toMatch(/^5 edits carry a device time more than 2 minutes after the deadline and reached the server after it/)
  })
  it('agrees in number', () => {
    expect(lateChip(1, 0, 0)!.title).toMatch(/^1 edit carries /)
    expect(lateChip(1, 3, 1)!.title).toMatch(/^1 edit carries .*; 3 recorded events reached the server after it in all/)
    expect(lateChip(2, 0, 0)!.title).toMatch(/^2 edits carry /)
    expect(lateChip(0, 1, 0)!.title).toMatch(/^1 recorded event reached /)
  })
  it('the late-stamped count is called edits (attention excluded); the arrived count is recorded events (any kind)', () => {
    expect(lateChip(2, 0, 0)!.title).toMatch(/^2 edits /)
    expect(lateChip(2, 2, 2)!.title).toMatch(/2 recorded events reached/)
    expect(lateChip(0, 2, 0)!.title).toMatch(/^2 recorded events reached/)
  })
  it('the submissions list uses this wording, not its own', () => {
    const page = readFileSync('src/pages/InstructorList.tsx', 'utf8')
    expect(page).toMatch(/lateChip\(r\.lateEvents, r\.lateArrivals, r\.lateStampedArrived \?\? 0\)/)
    expect(page).not.toMatch(/modified page/)
  })
})

describe('set-aside notice for the student', () => {
  const live = (count: number) => ({ count, recovered: false })
  const recovered = (count: number) => ({ count, recovered: true })
  it('is calm and says the change is kept in this browser', () => {
    for (const st of [live(1), live(3), recovered(1), recovered(2)]) {
      for (const surface of ['document', 'quiz'] as const) {
        const s = setAsideCopy(st, surface)
        expect(s).toMatch(/kept in this browser/)
        expect(s).not.toMatch(/error|failed|lost|warning/i)
      }
    }
    expect(setAsideCopy(live(1), 'document')).toMatch(/^One change .* it is kept/)
    expect(setAsideCopy(live(3), 'quiz')).toMatch(/^3 changes .* they are kept/)
  })
  it('live: the change is still on screen and is what Submit sends, but a reload may lose it', () => {
    const s = setAsideCopy(live(1), 'document')
    expect(s).toMatch(/still on your screen/)
    expect(s).toMatch(/submitting sends your document as you see it/)
    expect(s).toMatch(/If you reload before submitting, check your text/)
    expect(s).toMatch(/gap in the history/)
  })
  it('recovered: never claims the loaded document is unaffected; it came from the server without the change', () => {
    // The recovery drain loads the server's replay, which lacks a set-aside
    // event: "your document is not affected" would be false there.
    for (const surface of ['document', 'quiz'] as const) {
      const s = setAsideCopy(recovered(1), surface)
      expect(s).toMatch(/from an earlier visit/)
      expect(s).toMatch(/came from the server without it/)
      expect(s).toMatch(/check your text before you submit/)
      expect(s).not.toMatch(/not affected|still on your screen/)
    }
  })
  it('the quiz version never describes recording (blind-quiz vocabulary)', () => {
    for (const st of [live(1), live(4), recovered(1)]) expect(setAsideCopy(st, 'quiz')).not.toMatch(/record|history|track/i)
  })
})
