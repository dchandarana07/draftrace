/** An event or document over the storage budget keeps its steps and text and
 *  loses only image bytes, so the server's replay of the record is unchanged. */
import { describe, expect, it } from 'vitest'
import { Slice, Fragment } from '@tiptap/pm/model'
import { EditSim, schema, S1, S2 } from './helpers/editSim'
import { computeProvenance } from '../src/lib/provenance'
import { IMAGE_NOT_STORED_SRC_PREFIX, imageNotStoredSrc, omitOversizedImages } from '../server/lib/oversizeImages'
import { parseDocument } from '../server/lib/snapshotValidation'

const png = (bytes: number, fill = 'A') => 'data:image/png;base64,' + fill.repeat(bytes)
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v))

function session() {
  const s = new EditSim()
  s.type(S1)
  // Three screenshots in one transaction, as an image-only paste inserts them.
  s.t += 500
  const imgs = [png(200_000, 'A'), png(150_000, 'B'), png(120_000, 'C')].map((src) => schema.nodes.image.create({ src }))
  const tr = s.state.tr.replaceSelection(new Slice(Fragment.from(imgs), 0, 0))
  const before = s.state.doc
  s.state = s.state.apply(tr)
  s.events.push({ id: s.events.length + 1, sessionId: 's', ts: s.t, source: 'image', delta: s.state.doc.nodeSize - before.nodeSize, steps: tr.steps.map((x) => x.toJSON()), clientSeq: s.seq++ } as never)
  s.type(S2)
  // Cut the whole body (text and all three images) and paste it back after a
  // new sentence: ONE ReplaceStep carrying every image, the case that used to
  // exceed the cap.
  const slice = s.cutSlice(1, s.end())
  s.type('Intro. ')
  s.pasteSlice(slice)
  s.undo()
  s.redo()
  s.type(' End.')
  return s
}

describe('omitOversizedImages', () => {
  it('leaves anything within budget byte for byte', () => {
    const steps = [{ stepType: 'replace', from: 1, to: 1, slice: { content: [{ type: 'image', attrs: { src: png(1000) } }] } }]
    const before = JSON.stringify(steps)
    expect(omitOversizedImages(steps, 10_000)).toMatchObject({ imagesOmitted: 0 })
    expect(JSON.stringify(steps)).toBe(before)
  })

  it('replaces the largest images first and only as many as needed', () => {
    const steps = [{ stepType: 'replace', from: 1, to: 1, slice: { content: [
      { type: 'image', attrs: { src: png(50_000, 'S') } },
      { type: 'paragraph', content: [{ type: 'image', attrs: { src: png(300_000, 'L') } }, { type: 'text', text: 'data:image/png;base64,AAAA typed as text' }] },
    ] } }, { stepType: 'attr', pos: 3, attr: 'src', value: png(200_000, 'M') }]
    const r = omitOversizedImages(steps, 150_000)
    expect(r.imagesOmitted).toBe(2)
    const json = JSON.stringify(steps)
    expect(json).toContain(png(50_000, 'S'))
    expect(json).not.toContain('LLLL')
    expect(json).not.toContain('MMMM')
    // Text that merely looks like a data URL is text, and is never touched.
    expect(json).toContain('data:image/png;base64,AAAA typed as text')
    expect(r.storedBytes).toBe(Buffer.byteLength(json))
    expect(r.storedBytes).toBeLessThanOrEqual(150_000)
  })

  it('never alters text, even when that leaves the value over budget', () => {
    const steps = [{ stepType: 'replace', from: 1, to: 1, slice: { content: [{ type: 'text', text: 'z'.repeat(5000) }] } }]
    const r = omitOversizedImages(steps, 1000)
    expect(r).toMatchObject({ imagesOmitted: 0 })
    expect(r.storedBytes).toBeGreaterThan(5000)
    expect(JSON.stringify(steps)).toContain('z'.repeat(5000))
  })

  it('produces a placeholder that is a valid image source and marks itself', () => {
    const src = imageNotStoredSrc(9_400_000)
    expect(src.startsWith(IMAGE_NOT_STORED_SRC_PREFIX)).toBe(true)
    expect(decodeURIComponent(src)).toContain('Image not stored: too large (9.0 MB)')
    const doc = { type: 'doc', content: [{ type: 'image', attrs: { src, alt: null, title: null } }] }
    expect(() => parseDocument(doc)).not.toThrow()
  })

  it('leaves the replay complete and its text and origins identical', () => {
    const s = session()
    const full = computeProvenance(schema, [], s.events)
    const reduced = clone(s.events)
    let omitted = 0
    for (const e of reduced) omitted += omitOversizedImages(e.steps, 100_000).imagesOmitted
    expect(omitted).toBeGreaterThan(3) // the insert, the cut/paste and the redo all carried images
    const replay = computeProvenance(schema, [], reduced)
    expect(full.stepsSkipped).toBe(0)
    expect(replay.stepsSkipped).toBe(0)
    expect(replay.finalDoc.textContent).toBe(s.text())
    expect(replay.finalDoc.textContent).toBe(full.finalDoc.textContent)
    expect(replay.totals).toEqual(full.totals)
    expect(replay.spans.map((x) => [x.from, x.to, x.origin])).toEqual(full.spans.map((x) => [x.from, x.to, x.origin]))
    // The images are still there, as placeholders, where the student put them.
    const srcsOf = (d: typeof full.finalDoc) => { const out: string[] = []; d.descendants((n) => { if (n.type.name === 'image') out.push(n.attrs.src) }); return out }
    const srcs = srcsOf(replay.finalDoc)
    expect(srcs.length).toBeGreaterThan(0)
    expect(srcs).toHaveLength(srcsOf(full.finalDoc).length)
    expect(srcs.every((src) => src.startsWith(IMAGE_NOT_STORED_SRC_PREFIX))).toBe(true)
  })
})
