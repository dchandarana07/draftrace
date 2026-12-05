/**
 * Image intake guard (PasteCapture) and the notices that tell a student when
 * an image was refused, shrunk, or not kept in the server's record.
 *
 * Before: an image the browser could not shrink (a HEIC photo in Chrome, a
 * TIFF) or an <img> pasted with a huge data URL was embedded at full size. An
 * event over the server's 8 MiB budget then had the image swapped for a
 * placeholder, and the student was never told (imagesNotStored was ignored).
 */
import { afterEach, describe, expect, it } from 'vitest'
import { Fragment, Slice } from '@tiptap/pm/model'
import { schema } from './helpers/editSim'
import {
  HEAVY_PNG_CHARS,
  MAX_IMAGE_DATA_URL_CHARS,
  SLICE_IMAGE_BUDGET_CHARS,
  dataUrlCharsForBytes,
  dataUrlToFile,
  encodeWithinBudget,
  planSliceImages,
  undecodableImageVerdict,
  type EncodeAttempt,
} from '../src/editor/imageBudget'
import {
  notifyImageNotice,
  reportImagesNotStored,
  subscribeImageNotices,
  type ImageNotice,
} from '../src/editor/imageNotices'
import { imageNoticeCopy } from '../src/lib/studentUx'

const fakeDataUrl = (chars: number, mime = 'image/png') => {
  const head = `data:${mime};base64,`
  return head + 'A'.repeat(Math.max(0, chars - head.length))
}

describe('client-side image size guard', () => {
  it('estimates the data URL a file of N bytes becomes (base64 is 4/3)', () => {
    expect(dataUrlCharsForBytes(3, 'image/png')).toBe('data:image/png;base64,'.length + 4)
    expect(dataUrlCharsForBytes(3_000_000, 'image/heic')).toBeGreaterThan(MAX_IMAGE_DATA_URL_CHARS)
  })

  it('refuses an image it cannot shrink when it would exceed the cap, and keeps a small one', () => {
    // A 12 MB HEIC photo Chrome cannot decode: embedding it whole was what
    // pushed an event over the server budget.
    expect(undecodableImageVerdict(12_000_000, 'image/heic')).toBe('refuse')
    // A small undecodable file is still kept: we never drop what fits.
    expect(undecodableImageVerdict(200_000, 'image/tiff')).toBe('embed')
  })

  it('keeps the normal encoding when it fits (PNG stays PNG under the heavy mark)', () => {
    const calls: EncodeAttempt[] = []
    const out = encodeWithinBudget((a) => { calls.push(a); return fakeDataUrl(500_000, a.mime) }, true)
    expect(out).toEqual({ src: expect.stringMatching(/^data:image\/png/), reduced: false })
    expect(calls).toHaveLength(1)
  })

  it('a heavy PNG switches to JPEG as before, without a "reduced" notice', () => {
    const out = encodeWithinBudget((a) => fakeDataUrl(a.mime === 'image/png' ? HEAVY_PNG_CHARS + 1 : 900_000, a.mime), true)
    expect(out?.src.startsWith('data:image/jpeg')).toBe(true)
    expect(out?.reduced).toBe(false)
  })

  it('steps down quality and size until the image fits the cap, and says so', () => {
    const calls: EncodeAttempt[] = []
    const out = encodeWithinBudget((a) => {
      calls.push(a)
      return fakeDataUrl(a.maxDim <= 1024 ? 3_000_000 : 6_000_000, a.mime)
    }, false)
    expect(out?.reduced).toBe(true)
    expect(out!.src.length).toBeLessThanOrEqual(MAX_IMAGE_DATA_URL_CHARS)
    expect(calls.at(-1)!.maxDim).toBe(1024)
    // Every attempt is a real reduction: dimensions never grow.
    for (let i = 1; i < calls.length; i++) expect(calls[i].maxDim).toBeLessThanOrEqual(calls[i - 1].maxDim)
  })

  it('returns null (refuse) when nothing fits', () => {
    expect(encodeWithinBudget((a) => fakeDataUrl(5_000_000, a.mime), false)).toBeNull()
  })

  it('turns a data URL back into an image File, and rejects non-images', async () => {
    const png = 'data:image/png;base64,' + btoa('\x89PNG\r\n')
    const f = dataUrlToFile(png, 'fig.png')!
    expect(f.type).toBe('image/png')
    expect(f.name).toBe('fig.png')
    expect(new Uint8Array(await f.arrayBuffer())[0]).toBe(0x89)
    const svg = dataUrlToFile('data:image/svg+xml,' + encodeURIComponent('<svg/>'), '')!
    expect(await svg.text()).toBe('<svg/>')
    expect(dataUrlToFile('data:text/html;base64,' + btoa('<b>x</b>'), 'x')).toBeNull()
    expect(dataUrlToFile('https://example.com/a.png', 'x')).toBeNull()
  })
})

describe('pasted slices with oversized images', () => {
  const img = (src: string, alt = 'a') => schema.nodes.image.create({ src, alt })
  const para = (t: string) => schema.nodes.paragraph.create(null, schema.text(t))

  it('leaves a slice with only small images untouched (same object)', () => {
    const slice = new Slice(Fragment.from([para('hello'), img(fakeDataUrl(100_000))]), 0, 0)
    const plan = planSliceImages(slice)
    expect(plan.extracted).toHaveLength(0)
    expect(plan.slice).toBe(slice)
  })

  it('pulls an over-cap image out of a mixed paste without touching the text', () => {
    const big = fakeDataUrl(MAX_IMAGE_DATA_URL_CHARS + 10)
    const slice = new Slice(Fragment.from([para('Quoted line one'), img(big, 'photo'), para('two')]), 1, 1)
    const plan = planSliceImages(slice)
    expect(plan.extracted).toEqual([{ src: big, alt: 'photo' }])
    // The paste is still a paste of exactly the same characters (an image
    // holds no text; only the leaf stand-in between blocks goes away).
    const text = (s: Slice) => s.content.textBetween(0, s.content.size, '', '')
    expect(text(plan.slice)).toBe(text(slice))
    let images = 0
    plan.slice.content.descendants((n) => { if (n.type.name === 'image') images++ })
    expect(images).toBe(0)
    expect(plan.slice.openStart).toBe(1)
    expect(plan.slice.openEnd).toBe(1)
  })

  it('keeps images up to the per-paste budget and moves the rest to their own inserts', () => {
    const each = 2_500_000 // each under the cap, three together over the budget
    const slice = new Slice(Fragment.from([img(fakeDataUrl(each), '1'), img(fakeDataUrl(each), '2'), img(fakeDataUrl(each), '3')]), 0, 0)
    const plan = planSliceImages(slice)
    expect(each * 2).toBeLessThanOrEqual(SLICE_IMAGE_BUDGET_CHARS)
    expect(plan.extracted.map((e) => e.alt)).toEqual(['3'])
    expect(plan.slice.content.childCount).toBe(2)
  })

  it('refills a container that would be left empty (an image alone in a list item)', () => {
    const li = schema.nodes.listItem.create(null, [img(fakeDataUrl(MAX_IMAGE_DATA_URL_CHARS + 1))])
    const slice = new Slice(Fragment.from(schema.nodes.bulletList.create(null, [li, schema.nodes.listItem.create(null, para('x'))])), 0, 0)
    const plan = planSliceImages(slice)
    expect(plan.extracted).toHaveLength(1)
    // Still a valid document fragment.
    expect(() => schema.nodes.doc.create(null, plan.slice.content).check()).not.toThrow()
  })

  it('ignores non-data image sources (a linked image has no bytes to carry)', () => {
    const slice = new Slice(Fragment.from(img('https://example.com/x.png')), 0, 0)
    expect(planSliceImages(slice).extracted).toHaveLength(0)
  })
})

describe('image notices', () => {
  const seen: ImageNotice[] = []
  let off: (() => void) | null = null
  afterEach(() => { off?.(); off = null; seen.length = 0 })

  it('surfaces the server\'s imagesNotStored as one notice with a count', () => {
    off = subscribeImageNotices((n) => seen.push(n))
    reportImagesNotStored({ ok: true, ingested: 3, ids: [1, 2, 3], imagesNotStored: [11, 12] })
    expect(seen).toEqual([{ kind: 'not-stored', count: 2 }])
  })

  it('uses the server\'s image total when it has one (one event can lose several images)', () => {
    off = subscribeImageNotices((n) => seen.push(n))
    reportImagesNotStored({ imagesNotStored: [11], imagesNotStoredCount: 3 })
    reportImagesNotStored({ imagesNotStored: [12], imagesNotStoredCount: 'x' })
    reportImagesNotStored({ imagesNotStored: [13], imagesNotStoredCount: -2 })
    reportImagesNotStored({ imagesNotStored: [14] }, { recovered: true })
    expect(seen).toEqual([
      { kind: 'not-stored', count: 3 },
      { kind: 'not-stored', count: 1 },
      { kind: 'not-stored', count: 1 },
      { kind: 'not-stored', count: 1, recovered: true },
    ])
  })

  it('holds a "not stored" notice that arrives before anything listens, and hands it to the first subscriber', () => {
    // A recovery drain at page load can hear from the server before the
    // toast mounts; that answer must still reach the student, once.
    reportImagesNotStored({ imagesNotStored: [1] }, { recovered: true })
    reportImagesNotStored({ imagesNotStored: [2, 3] })
    notifyImageNotice({ kind: 'refused', reason: 'unreadable' }) // not held: nothing early asks for it
    off = subscribeImageNotices((n) => seen.push(n))
    expect(seen).toEqual([{ kind: 'not-stored', count: 3, recovered: true }])
    const late: ImageNotice[] = []
    const off2 = subscribeImageNotices((n) => late.push(n))
    expect(late).toEqual([])
    off2()
  })

  it('says nothing for a normal response, and never throws on odd input', () => {
    off = subscribeImageNotices((n) => seen.push(n))
    for (const r of [{ ok: true, ingested: 1, ids: [1] }, { imagesNotStored: [] }, { imagesNotStored: 'x' }, null, undefined, 42]) {
      expect(() => reportImagesNotStored(r)).not.toThrow()
    }
    expect(seen).toEqual([])
  })

  it('a listener that throws cannot break the caller (a throw in a flush would look like a failed upload)', () => {
    off = subscribeImageNotices(() => { throw new Error('boom') })
    const off2 = subscribeImageNotices((n) => seen.push(n))
    expect(() => notifyImageNotice({ kind: 'not-stored', count: 1 })).not.toThrow()
    expect(() => reportImagesNotStored({ imagesNotStored: [1] })).not.toThrow()
    expect(seen).toHaveLength(2)
    off2()
  })

  it('copy is calm, says what happened and what to do, and does not overclaim', () => {
    const notStored = imageNoticeCopy({ kind: 'not-stored', count: 1 })
    expect(notStored.body).toMatch(/placeholder/)
    expect(notStored.body).toMatch(/still shows on this page/)
    expect(notStored.body).toMatch(/writing is not affected/)
    expect(notStored.body).not.toMatch(/you just|pasted/i)
    // No number above one: an undo and redo of the same images is reported
    // again, so a summed count could name more images than the page has.
    const several = imageNoticeCopy({ kind: 'not-stored', count: 3 })
    expect(several.body).toMatch(/^Some images in your document were/)
    expect(several.body).toMatch(/They still show on this page/)
    expect(`${several.title} ${several.body}`).not.toMatch(/\d/)
    // Recovered work: the page is rebuilt from the record and shows the
    // placeholder, so it must not claim the image is still on the page.
    for (const count of [1, 2]) {
      const recovered = imageNoticeCopy({ kind: 'not-stored', count, recovered: true })
      expect(recovered.body).not.toMatch(/still show/)
      expect(recovered.body).toMatch(/placeholders? now shows? in (its|their) place/)
      expect(recovered.body).toMatch(/writing is not affected/)
    }

    const refused = imageNoticeCopy({ kind: 'refused', reason: 'cannot-shrink', bytes: 12_400_000 })
    expect(refused.title).toBe('Image not added')
    expect(refused.body).toMatch(/11\.8 MB/)
    expect(refused.body).toMatch(/JPG or PNG/)
    expect(refused.body).toMatch(/writing is not affected/)
    expect(imageNoticeCopy({ kind: 'refused', reason: 'unreadable' }).body).toMatch(/could not be read/)
    expect(imageNoticeCopy({ kind: 'reduced' }).title).toMatch(/smaller/)
    for (const c of [notStored, refused]) expect(`${c.title} ${c.body}`).not.toMatch(/flag|integrity|suspicious|cheat/i)
  })
})

describe('PasteCapture plugin paths (fake view, real ProseMirror state)', async () => {
  const { vi } = await import('vitest')
  const { EditorState, TextSelection } = await import('@tiptap/pm/state')
  const { PasteCapture, consumeRecentPaste, insertImageFiles } = await import('../src/editor/extensions/PasteCapture')
  const img = (src: string, alt = 'a') => schema.nodes.image.create({ src, alt })
  const para = (t: string) => schema.nodes.paragraph.create(null, schema.text(t))

  function setup() {
    let state = EditorState.create({ schema, doc: schema.nodes.doc.create(null, [para('start')]) })
    state = state.apply(state.tr.setSelection(TextSelection.atEnd(state.doc)))
    const dispatched: import('@tiptap/pm/state').Transaction[] = []
    const view = {
      get state() { return state },
      isDestroyed: false,
      editable: true,
      dispatch(tr: import('@tiptap/pm/state').Transaction) { dispatched.push(tr); state = state.apply(tr) },
    }
    const plugins = (PasteCapture.config.addProseMirrorPlugins as (this: unknown) => import('@tiptap/pm/state').Plugin[])
      .call({ options: { onPaste: undefined } })
    const props = plugins[0].props as {
      handlePaste: (v: unknown, e: unknown, s: Slice) => boolean
      handleDrop: (v: unknown, e: unknown, s: Slice, moved: boolean) => boolean
    }
    const pasteEvent = { clipboardData: { files: [] } }
    return { view, dispatched, props, pasteEvent }
  }
  const seen: ImageNotice[] = []
  let off: (() => void) | null = null
  afterEach(() => { off?.(); off = null; seen.length = 0; vi.unstubAllGlobals(); consumeRecentPaste() })

  it('a normal mixed paste is left to ProseMirror (no dispatch, returns false, text stashed)', () => {
    const { view, dispatched, props, pasteEvent } = setup()
    const slice = new Slice(Fragment.from([para('Quoted'), img(fakeDataUrl(100_000))]), 0, 0)
    expect(props.handlePaste(view, pasteEvent, slice)).toBe(false)
    expect(dispatched).toHaveLength(0)
    expect(consumeRecentPaste()?.text).toMatch(/^Quoted/)
  })

  it('a mixed paste with an over-cap image is ONE paste of the same text, without the image', async () => {
    vi.stubGlobal('createImageBitmap', () => Promise.reject(new Error('cannot decode')))
    off = subscribeImageNotices((n) => seen.push(n))
    const { view, dispatched, props, pasteEvent } = setup()
    const slice = new Slice(Fragment.from([para('Quoted line'), img(fakeDataUrl(MAX_IMAGE_DATA_URL_CHARS + 10))]), 0, 0)
    expect(props.handlePaste(view, pasteEvent, slice)).toBe(true)
    expect(dispatched).toHaveLength(1)
    const tr = dispatched[0]
    expect(tr.getMeta('paste')).toBe(true)
    expect(tr.getMeta('uiEvent')).toBe('paste')
    expect(tr.getMeta('image')).toBeUndefined()
    // The recorder consumes this to classify the event as a paste of that text.
    expect(consumeRecentPaste()?.text).toBe('Quoted line')
    expect(view.state.doc.textContent).toBe('startQuoted line')
    let images = 0
    view.state.doc.descendants((n) => { if (n.type.name === 'image') images++ })
    expect(images).toBe(0)
    // The pulled image goes through the file path; undecodable and over the
    // cap here, so it is refused with a notice (and nothing else dispatched).
    await vi.waitFor(() => expect(seen).toEqual([{ kind: 'refused', reason: 'cannot-shrink', bytes: expect.any(Number) }]))
    expect(dispatched).toHaveLength(1)
  })

  it('an image-only paste keeps small images in one image-tagged insert and pulls the over-cap one', async () => {
    vi.stubGlobal('createImageBitmap', () => Promise.reject(new Error('cannot decode')))
    off = subscribeImageNotices((n) => seen.push(n))
    const { view, dispatched, props, pasteEvent } = setup()
    const slice = new Slice(Fragment.from([img(fakeDataUrl(50_000), 'small'), img(fakeDataUrl(MAX_IMAGE_DATA_URL_CHARS + 1), 'big')]), 0, 0)
    expect(props.handlePaste(view, pasteEvent, slice)).toBe(true)
    expect(dispatched).toHaveLength(1)
    expect(dispatched[0].getMeta('image')).toBe(true)
    expect(dispatched[0].getMeta('paste')).toBeUndefined()
    await vi.waitFor(() => expect(seen.map((n) => n.kind)).toEqual(['refused']))
  })

  it('an internal drag-MOVE is never touched, whatever it carries', () => {
    const { view, dispatched, props } = setup()
    const slice = new Slice(Fragment.from([img(fakeDataUrl(MAX_IMAGE_DATA_URL_CHARS + 1))]), 0, 0)
    expect(props.handleDrop(view, { dataTransfer: { files: [] }, clientX: 0, clientY: 0 }, slice, true)).toBe(false)
    expect(dispatched).toHaveLength(0)
  })

  it('an undecodable image file over the cap is refused with a notice, not embedded', async () => {
    vi.stubGlobal('createImageBitmap', () => Promise.reject(new Error('HEIC')))
    off = subscribeImageNotices((n) => seen.push(n))
    const { view, dispatched } = setup()
    const big = new File([new Uint8Array(3_200_000)], 'photo.heic', { type: 'image/heic' })
    await insertImageFiles(view as unknown as import('@tiptap/pm/view').EditorView, [big])
    expect(dispatched).toHaveLength(0)
    expect(seen).toEqual([{ kind: 'refused', reason: 'cannot-shrink', bytes: 3_200_000 }])
  })
})
