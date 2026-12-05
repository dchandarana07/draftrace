/**
 * Steady assistive input (dwell or switch keyboards) that rarely pauses for
 * 1.2 s can satisfy the copy-typing rule: on synthetic pause-free dwell
 * streams Flag A fires on most runs (benchmark/detector-eval.md). The chip an
 * instructor reads must name that cause beside prepared writing, as the
 * scripted-typing chip already does.
 */
import { describe, expect, it } from 'vitest'
import { deriveVerdict } from '../src/lib/verdict'
import { CATEGORY_ORDER } from '../src/lib/categories'
import type { InstructorReport } from '../src/lib/instructorReport'
import type { TypeDetection } from '../src/lib/typeDetection'

const report = {
  totalWords: 400,
  categories: CATEGORY_ORDER.map((key) => ({ key, label: key, color: '#000', sentences: 0, words: 0, chars: 0, pct: key === 'typed' ? 1 : 0 })),
} as unknown as InstructorReport
const td: TypeDetection = { copyTyping: { score: 0.6, fired: true, features: {} }, scripted: { score: 0, fired: false, features: {} } }

describe('copy-typing chip names assistive input', () => {
  it('lists steady dwell or switch input as a benign cause', () => {
    const body = deriveVerdict(report, td).typeAdvisory!.copyTyping!.body
    expect(body).toMatch(/Prepared writing and transcription of personal notes/)
    expect(body).toMatch(/assistive input/i)
    expect(body).toMatch(/dwell or switch keyboards/)
  })
})
