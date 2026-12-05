/** A set-aside marker (contract C5: source 'set_aside:<reason>', no steps,
 *  delta 0) changes nothing in the replay: the same document, the same
 *  origins and no skipped steps. A nonzero stepsSkipped would make the
 *  deadline sweeper hold an honest attempt for review. */
import { describe, expect, it } from 'vitest'
import { EditSim, schema, S1, S2, S3 } from './helpers/editSim'
import { computeProvenance } from '../src/lib/provenance'
import { computeDocAt } from '../src/lib/replay'
import { detectChapters } from '../src/lib/chapters'
import { computeWritingProcess } from '../src/lib/writingProcess'
import type { ServerEvent } from '../src/lib/api'

function stream() {
  const s = new EditSim()
  s.type(S1)
  s.paste(S2)
  s.type(S3)
  s.backspace(4)
  return s.events as unknown as ServerEvent[]
}

/** The same stream with a marker after every `every`-th event, at that
 *  event's time, as the recorder puts one in the queue slot of a change it
 *  set aside. The marker keeps the set-aside change's own clientSeq, which
 *  sits between its neighbours', so sequence numbers are renumbered in
 *  stream order (the plain stream's order is unchanged by that). */
function withMarkers(events: ServerEvent[], every: number): ServerEvent[] {
  const out: ServerEvent[] = []
  let id = 10_000
  events.forEach((e, i) => {
    out.push(e)
    if (i % every === every - 1) {
      out.push({ ...e, id: id++, source: i % 2 ? 'set_aside:too_large' : 'set_aside:invalid', delta: 0, steps: [], pastedTextLen: undefined } as ServerEvent)
    }
  })
  return out.map((e, i) => ({ ...e, clientSeq: i + 1 }) as ServerEvent)
}

describe('set-aside markers in the replay', { timeout: 60_000 }, () => {
  const plain = stream()
  const marked = withMarkers(plain, 7)
  it('leave the document, the origins and stepsSkipped unchanged', () => {
    expect(marked.length).toBeGreaterThan(plain.length)
    const a = computeProvenance(schema, [], plain)
    const b = computeProvenance(schema, [], marked)
    expect(b.finalDoc.toJSON()).toEqual(a.finalDoc.toJSON())
    expect(b.stepsSkipped).toBe(0)
    expect(a.stepsSkipped).toBe(0)
    expect(b.totals).toEqual(a.totals)
  })
  it('leave the scrubber document unchanged', () => {
    const a = computeDocAt(schema, [], plain, plain.length - 1)
    const b = computeDocAt(schema, [], marked, marked.length - 1)
    expect(b.doc.toJSON()).toEqual(a.doc.toJSON())
  })
  it('add no chapter and do not break the revision replay', () => {
    expect(detectChapters(marked).map((c) => c.type)).toEqual(detectChapters(plain).map((c) => c.type))
    const wa = computeWritingProcess(schema, plain)
    const wb = computeWritingProcess(schema, marked)
    expect(wa.reason).toBeUndefined()
    expect(wa.insertedChars).toBeGreaterThan(0)
    expect(wb.reason).toBe(wa.reason)
    expect(wb.insertedChars).toBe(wa.insertedChars)
    expect(wb.removedChars).toBe(wa.removedChars)
  })
})
