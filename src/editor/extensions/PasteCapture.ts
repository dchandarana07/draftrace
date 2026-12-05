import { Extension } from '@tiptap/core'
import { Plugin, Selection } from '@tiptap/pm/state'
import type { Node as PMNode, Slice } from '@tiptap/pm/model'
import type { EditorView } from '@tiptap/pm/view'
import {
  MAX_IMAGE_DATA_URL_CHARS,
  dataUrlToFile,
  encodeWithinBudget,
  planSliceImages,
  undecodableImageVerdict,
  type EncodeAttempt,
  type ExtractedImage,
} from '../imageBudget'
import { notifyImageNotice } from '../imageNotices'
import { recorderNow } from '../../lib/recorderClock'
import { appendedTransactionObserver } from './appendedTransactions'

/**
 * Observes paste events without intercepting them. We stash the plain text in
 * module-local state so the session recorder can attach it to the paste tr
 * that PM is about to dispatch on its own. Returning `false` from handlePaste
 * is critical — earlier we dispatched the tr ourselves AND returned true,
 * which caused PM to dispatch a second tr (one paste -> two recorded events).
 *
 * Source-attribution decision: manual only — no CF_HTML auto-pre-fill.
 *
 * IMAGES: a student assignment may legitimately include a figure (a circuit
 * diagram, a chart, a photo of handwritten work). Images carry no keystroke
 * process, so they are deliberately kept OUT of the text/category metrics — we
 * tag their transaction with `image` meta, which the recorder classifies as a
 * non-text `image` source (the provenance engine ignores image nodes entirely:
 * they're leaf nodes with no text, so they never enter a span or a total).
 * On the way in we downscale large bitmaps client-side so a pasted screenshot
 * can't bloat the event/snapshot pipeline or the stored document, and hold
 * every image to MAX_IMAGE_DATA_URL_CHARS (src/editor/imageBudget.ts): one
 * still over it after the smallest re-encode, or one the browser cannot
 * decode that is over it, is refused with a notice (imageNotices.ts) rather
 * than embedded and later replaced by the server's "not stored" placeholder.
 */

/** `kind`: a clipboard paste, or a copy-drop of text dragged in from outside
 *  the editor (another window, or this page's Ask AI panel). */
type PendingPaste = { text: string; ts: number; kind: 'paste' | 'drop' }
let pending: PendingPaste | null = null

/** Recorder calls this when it classifies a tr as 'paste' (or 'drop'); we
 *  hand over the text + ts captured a few ms earlier in handlePaste (or
 *  handleDrop), then clear the slot. The ts comes from the recorder's clock
 *  (src/lib/recorderClock.ts), so it is used as the event's ts unchanged and
 *  still matches the source's paste_ts. A stash of the other kind is left for
 *  its own transaction. */
export function consumeRecentPaste(maxAgeMs = 500, kind: PendingPaste['kind'] = 'paste'): PendingPaste | null {
  if (!pending) return null
  if (recorderNow() - pending.ts > maxAgeMs) {
    pending = null
    return null
  }
  if (pending.kind !== kind) return null
  const v = pending
  pending = null
  return v
}

/** Clear the stashed paste — call on document switch so a paste in one doc can't
 *  leak onto a paste-classified transaction in the next. */
export function clearPending(): void {
  pending = null
}

export type PasteCaptureOptions = {
  /** `ownText`: copied inside the editor (the clipboard carries
   *  ProseMirror's data-pm-slice mark) and every character of it was already
   *  in this document, in this order (isCopyOfDocumentText). */
  onPaste?: (info: { ts: number; text: string; textLength: number; ownText: boolean }) => void
}

/** Same floor as the provenance engine's own-text pairing (OWN_TEXT_MIN in
 *  src/lib/provenance.ts): below it a phrase is too easily met by chance. */
const OWN_TEXT_MIN_CHARS = 15

/** Is the pasted text a copy of text already in this document (the student
 *  copying their own sentence within the editor)? The same test the
 *  provenance engine makes before it pairs a paste with its original
 *  (pairWithOriginal): the text of the slice's text nodes, at least 15
 *  characters, found verbatim in the document's text. It only decides
 *  whether to ask the student for a source; what is recorded is unchanged. */
export function isCopyOfDocumentText(doc: PMNode, slice: Slice): boolean {
  let pasted = ''
  slice.content.descendants((node) => { if (node.isText && node.text) pasted += node.text })
  if (pasted.trim().length < OWN_TEXT_MIN_CHARS) return false
  let inDoc = ''
  doc.descendants((node) => { if (node.isText && node.text) inDoc += node.text })
  return inDoc.includes(pasted)
}

// ── Image intake ────────────────────────────────────────────────────────────
// Longest-edge ceiling for embedded bitmaps. 1600px keeps a figure crisp on a
// retina display while bounding the base64 we carry in the document + snapshots.
const MAX_IMAGE_DIM = 1600
// Files at or under this size are embedded untouched (when already within the
// dimension cap) so screenshots of diagrams/text stay pixel-perfect.
const EMBED_AS_IS_BYTES = 1_200_000

function readAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(r.result as string)
    r.onerror = () => reject(r.error ?? new Error('read failed'))
    r.readAsDataURL(file)
  })
}

/**
 * Turn an image file into a data URL, downscaling oversized bitmaps. PNGs keep
 * their format (preserves transparency + crisp lines for diagrams); everything
 * else is re-encoded as JPEG, which is far smaller for photographic content.
 * Any decode failure falls back to embedding the original bytes — we never drop
 * the student's image.
 */
type ImageIntake =
  | { ok: true; src: string; reduced: boolean }
  | { ok: false; reason: 'cannot-shrink' | 'too-large' }

/** An image the browser cannot decode is embedded as its original bytes when
 *  that fits the cap (we never drop what fits) and refused when it does not. */
async function embedOriginal(file: File): Promise<ImageIntake> {
  if (undecodableImageVerdict(file.size, file.type) === 'refuse') return { ok: false, reason: 'cannot-shrink' }
  const src = await readAsDataUrl(file)
  return src.length <= MAX_IMAGE_DATA_URL_CHARS ? { ok: true, src, reduced: false } : { ok: false, reason: 'cannot-shrink' }
}

/**
 * Turn an image file into a data URL, downscaling oversized bitmaps. The
 * standard encoding is unchanged: PNG kept unless the re-encode is heavy
 * (photo-like), everything else JPEG 0.85 at 1600 px. An image still over
 * MAX_IMAGE_DATA_URL_CHARS steps down in quality and size until it fits
 * (`reduced`), or is refused. Above the cap one event could pass the server's
 * 8 MiB budget, and the server would keep a placeholder instead of the image
 * (server/lib/oversizeImages.ts): a refusal the student is told about beats a
 * silent gap in the record.
 */
async function imageFileToDataUrl(file: File): Promise<ImageIntake> {
  // Decode ONCE up front (a previous version decoded twice for a small-bytes /
  // large-dimension image).
  let bmp: ImageBitmap
  try {
    bmp = await createImageBitmap(file)
  } catch {
    return await embedOriginal(file)
  }
  const within = Math.max(bmp.width, bmp.height) <= MAX_IMAGE_DIM
  // Small AND within the dimension cap → embed as-is (crisp, no re-encode).
  if (file.size <= EMBED_AS_IS_BYTES && within) {
    bmp.close?.()
    return { ok: true, src: await readAsDataUrl(file), reduced: false }
  }
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d')
  if (!ctx) {
    bmp.close?.()
    return await embedOriginal(file)
  }
  const longest = Math.max(bmp.width, bmp.height)
  const encode = (a: EncodeAttempt): string => {
    const scale = Math.min(1, a.maxDim / longest)
    canvas.width = Math.max(1, Math.round(bmp.width * scale))
    canvas.height = Math.max(1, Math.round(bmp.height * scale)) // resizing also clears
    ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height)
    return canvas.toDataURL(a.mime, a.quality)
  }
  try {
    const out = encodeWithinBudget(encode, file.type === 'image/png')
    return out ? { ok: true, ...out } : { ok: false, reason: 'too-large' }
  } finally {
    bmp.close?.()
  }
}

/** Re-insert images pulled out of a paste/drop slice through the normal
 *  intake path (downscale, cap, notice), each as its own transaction, so no
 *  single recorded event carries more than one capped image. */
function reinsertExtracted(view: EditorView, extracted: ExtractedImage[], at?: number): void {
  const files: File[] = []
  for (const e of extracted) {
    const f = dataUrlToFile(e.src, e.alt)
    if (f) files.push(f)
    else notifyImageNotice({ kind: 'refused', reason: 'unreadable' })
  }
  if (files.length) void insertImageFiles(view, files, at)
}

/** True if a pasted/dropped slice carries an image node. */
function sliceHasImage(slice: Slice): boolean {
  let found = false
  slice.content.descendants((n) => {
    if (n.type.name === 'image') {
      found = true
      return false
    }
    return !found
  })
  return found
}

/** True if a slice is *only* an image (no meaningful text rides with it). */
function sliceIsOnlyImage(slice: Slice): boolean {
  if (!sliceHasImage(slice)) return false
  return slice.content.textBetween(0, slice.content.size, '', '').trim().length === 0
}

/**
 * Downscale + insert one or more image files at the current selection, tagging
 * each transaction so the recorder logs it as a non-text `image` event. Exported
 * so the toolbar's "insert image" button can reuse the exact same path.
 */
export async function insertImageFiles(
  view: EditorView,
  files: Iterable<File>,
  at?: number,
): Promise<void> {
  const images = Array.from(files).filter((f) => f.type.startsWith('image/'))
  // When an explicit insertion point is given (a DROP), insert there rather than
  // at the selection — the downscale is async, so relying on a pre-set selection
  // surviving the await dropped the image at the wrong/old cursor. Track the
  // running position so multiple dropped images land in order.
  let pos = at
  for (const file of images) {
    try {
      if (view.isDestroyed || !view.editable) return
      const intake = await imageFileToDataUrl(file)
      if (view.isDestroyed || !view.editable) return
      if (!intake.ok) {
        notifyImageNotice({ kind: 'refused', reason: intake.reason, bytes: file.size })
        continue
      }
      const type = view.state.schema.nodes.image
      if (!type) continue
      const node = type.create({ src: intake.src, alt: file.name })
      let tr = view.state.tr
      if (pos != null) {
        const p = Math.max(0, Math.min(pos, tr.doc.content.size))
        tr = tr.insert(p, node)
        pos = p + node.nodeSize
      } else {
        tr = tr.replaceSelectionWith(node)
      }
      tr.scrollIntoView().setMeta('image', true)
      view.dispatch(tr)
      if (intake.reduced) notifyImageNotice({ kind: 'reduced' })
    } catch (err) {
      console.warn('[pasteCapture] image insert failed', err)
      notifyImageNotice({ kind: 'refused', reason: 'unreadable' })
    }
  }
}

export const PasteCapture = Extension.create<PasteCaptureOptions>({
  name: 'pasteCapture',

  addOptions() {
    return { onPaste: undefined }
  },

  addProseMirrorPlugins() {
    const onPaste = this.options.onPaste
    return [
      new Plugin({
        props: {
          handlePaste(view, event, slice) {
            if (view.isDestroyed || !view.editable) return true
            const dt = (event as ClipboardEvent).clipboardData
            // 1. Image FILE(s) on the clipboard (screenshot, copied image file):
            //    accept + downscale + insert ourselves so we control the tag and
            //    the bitmap size. A real paste of an image must not be recorded
            //    as a text paste.
            const imageFiles = dt
              ? Array.from(dt.files).filter((f) => f.type.startsWith('image/'))
              : []
            if (imageFiles.length) {
              pending = null
              void insertImageFiles(view, imageFiles)
              return true // we handled it; stop PM's default
            }
            // Data-URL images over the per-image cap, or past the per-paste
            // budget, come out of the slice and go back in one by one through
            // the file path (downscale or refuse, with a notice). Text is
            // never touched, so a paste stays a paste of the same text.
            const plan = planSliceImages(slice)
            // 2. An image-only slice (e.g. an <img> copied from a web page).
            //    Insert it ourselves with the image tag so it stays out of the
            //    text metrics. (We don't re-encode here — it's already a node.)
            if (sliceIsOnlyImage(slice)) {
              pending = null
              if (plan.slice.content.size > 0) {
                const tr = view.state.tr.replaceSelection(plan.slice).scrollIntoView()
                tr.setMeta('image', true)
                view.dispatch(tr)
              }
              if (plan.extracted.length) reinsertExtracted(view, plan.extracted)
              return true
            }
            // 3. Plain (or mixed) text paste — the writing-process path. A mixed
            //    text+image HTML paste falls through to PM's default; the text is
            //    recorded and any image node rides along invisibly.
            // From what is actually pasted (the plan's slice), so the recorded
            // pastedTextLen matches the inserted content.
            const text = plan.slice.content.textBetween(0, plan.slice.content.size, '\n', ' ')
            // A no-text paste (file/other) must not leave a stale prior slot for the
            // next paste-classified transaction to inherit — clear it.
            if (!text) {
              pending = null
              return false
            }
            const ts = recorderNow()
            pending = { text, ts, kind: 'paste' }
            // Copied inside an editor like this one (ProseMirror marks what it
            // puts on the clipboard with data-pm-slice), and already in this
            // document. Text pasted again from outside (a web page) carries no
            // such mark, so it is asked about each time, like any outside paste.
            // Read before the paste lands: afterwards the copy itself is in the document.
            // Never allowed to break a paste: any failure here means "not own".
            let ownText = false
            try {
              const html = typeof dt?.getData === 'function' ? dt.getData('text/html') : ''
              ownText = /\bdata-pm-slice=/.test(html) && isCopyOfDocumentText(view.state.doc, plan.slice)
            } catch { ownText = false }
            // Fire UI hook on next tick so the editor's state has settled.
            queueMicrotask(() => {
              onPaste?.({ ts, text, textLength: text.length, ownText })
            })
            if (plan.extracted.length) {
              // A mixed paste carrying an oversized image: dispatch the
              // image-free slice exactly as PM's own doPaste would (same
              // metas, so the recorder classifies it as the same 'paste' and
              // consumes the text stashed above), then return true so PM does
              // not dispatch a second one. The pulled images follow it.
              const s = plan.slice
              const single = s.openStart === 0 && s.openEnd === 0 && s.content.childCount === 1 ? s.content.firstChild : null
              const tr = single ? view.state.tr.replaceSelectionWith(single) : view.state.tr.replaceSelection(s)
              view.dispatch(tr.scrollIntoView().setMeta('paste', true).setMeta('uiEvent', 'paste'))
              reinsertExtracted(view, plan.extracted)
              return true
            }
            // Return false — let PM run its default paste handler exactly once.
            return false
          },
          handleDrop(view, event, slice, moved) {
            if (view.isDestroyed || !view.editable) return true
            // Internal drag-moves are fine — let PM handle them normally.
            if (moved) return false
            const de = event as DragEvent
            const imageFiles = de.dataTransfer
              ? Array.from(de.dataTransfer.files).filter((f) => f.type.startsWith('image/'))
              : []
            const isImageSlice = sliceIsOnlyImage(slice)
            // A copy-drop (never a move: moving an image already in the
            // document must not re-encode it) is held to the same caps as a paste.
            const plan = imageFiles.length ? null : planSliceImages(slice)
            // A text copy-drop from outside this editor: stash its text like a
            // paste, so the recorder can recognise an answer dragged in from
            // this session's Ask AI panel (and record the dropped length).
            // Never for a drag that started in this editor (view.dragging):
            // the student's own text moved or copied inside the document
            // must not be re-labelled because it happens to match an answer.
            if (!imageFiles.length && !isImageSlice && !view.dragging) {
              const dropped = (plan?.slice ?? slice).content
              const text = dropped.textBetween(0, dropped.size, '\n', ' ')
              pending = text ? { text, ts: recorderNow(), kind: 'drop' } : null
            }
            if (!imageFiles.length && !isImageSlice && !plan?.extracted.length) return false
            // Where it was dropped, not the old cursor.
            const dropPos = view.posAtCoords({ left: de.clientX, top: de.clientY })?.pos
            if (imageFiles.length) {
              // Pass the drop position explicitly — the async downscale means a
              // pre-set selection can't be trusted to survive until insert.
              void insertImageFiles(view, imageFiles, dropPos ?? undefined)
              return true
            }
            const kept = plan!.slice
            const extracted = plan!.extracted
            if (!isImageSlice) {
              // Mixed text+image drop with an oversized image: insert the
              // image-free slice where PM's default would (same 'drop' meta,
              // so it is recorded as the same drop), then the pulled images.
              const p = Math.max(0, Math.min(dropPos ?? view.state.selection.from, view.state.doc.content.size))
              const tr = view.state.tr.replaceRange(p, p, kept)
              view.dispatch(tr.scrollIntoView().setMeta('uiEvent', 'drop'))
              reinsertExtracted(view, extracted, tr.mapping.map(p))
              return true
            }
            // image-only slice (synchronous) — place at the drop position
            if (dropPos != null) {
              const $pos = view.state.doc.resolve(
                Math.max(0, Math.min(dropPos, view.state.doc.content.size)),
              )
              view.dispatch(view.state.tr.setSelection(Selection.near($pos)))
            }
            if (kept.content.size > 0) {
              const tr = view.state.tr.replaceSelection(kept).scrollIntoView()
              tr.setMeta('image', true)
              view.dispatch(tr)
            }
            if (extracted.length) reinsertExtracted(view, extracted)
            return true
          },
        },
      }),
      // Not about pastes: hands the recorder the changes other plugins
      // append to a transaction (src/editor/extensions/appendedTransactions.ts).
      // Lives here because every recorded editor installs PasteCapture.
      appendedTransactionObserver(),
    ]
  },
})
