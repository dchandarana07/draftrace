/**
 * Size rules for images entering the editor. Pure (no DOM): PasteCapture
 * supplies the canvas encoder, and the tests drive these directly.
 *
 * Why a client cap: an image rides inside the recorded event as a base64 data
 * URL. The server stores one event up to 8 MiB (MAX_EVENT_BYTES); above that
 * it swaps the largest images for a placeholder (server/lib/oversizeImages.ts)
 * and the image is missing from the writing record. Keeping each image under
 * ~4 MB, and one paste's images under ~6 MB, keeps an ordinary insert well
 * inside that budget. Text is never touched by anything here.
 */
import { Fragment, Slice, type Node as PMNode } from '@tiptap/pm/model'

/** Largest data URL one image may carry into the document. */
export const MAX_IMAGE_DATA_URL_CHARS = 4_000_000
/** Data-URL characters one paste/drop may carry in a single transaction.
 *  Images beyond it are inserted as their own transactions (own events). */
export const SLICE_IMAGE_BUDGET_CHARS = 6_000_000
/** A PNG re-encode over this switches to JPEG (photo-like content). */
export const HEAVY_PNG_CHARS = 1_200_000

/** Length of the data URL a file of `bytes` bytes becomes (base64 is 4/3). */
export function dataUrlCharsForBytes(bytes: number, mime: string): number {
  return `data:${mime || 'application/octet-stream'};base64,`.length + 4 * Math.ceil(Math.max(0, bytes) / 3)
}

/** An image the browser cannot decode can only be embedded as its original
 *  bytes. Keep it when it fits (we never drop what fits); refuse it when it
 *  would exceed the cap. */
export function undecodableImageVerdict(bytes: number, mime: string): 'embed' | 'refuse' {
  return dataUrlCharsForBytes(bytes, mime) > MAX_IMAGE_DATA_URL_CHARS ? 'refuse' : 'embed'
}

export type EncodeAttempt = { maxDim: number; mime: 'image/png' | 'image/jpeg'; quality?: number }

/** The standard encoding first, then progressively smaller JPEGs. */
const REDUCTION_LADDER: EncodeAttempt[] = [
  { maxDim: 1600, mime: 'image/jpeg', quality: 0.7 },
  { maxDim: 1280, mime: 'image/jpeg', quality: 0.7 },
  { maxDim: 1024, mime: 'image/jpeg', quality: 0.6 },
  { maxDim: 800, mime: 'image/jpeg', quality: 0.55 },
]

/**
 * Encode a decoded bitmap so its data URL fits `budget`. The standard path is
 * unchanged (PNG kept when it compresses well, else JPEG 0.85 at 1600 px);
 * only an image still over the cap steps down the ladder, and `reduced` says
 * so the student can be told. Null = even the smallest step does not fit.
 */
export function encodeWithinBudget(
  encode: (a: EncodeAttempt) => string,
  isPng: boolean,
  budget = MAX_IMAGE_DATA_URL_CHARS,
): { src: string; reduced: boolean } | null {
  if (isPng) {
    const png = encode({ maxDim: 1600, mime: 'image/png' })
    if (png.length <= HEAVY_PNG_CHARS && png.length <= budget) return { src: png, reduced: false }
  }
  const standard = encode({ maxDim: 1600, mime: 'image/jpeg', quality: 0.85 })
  if (standard.length <= budget) return { src: standard, reduced: false }
  for (const a of REDUCTION_LADDER) {
    const url = encode(a)
    if (url.length <= budget) return { src: url, reduced: true }
  }
  return null
}

/** Decode a data: URL into an image File (for re-encoding through the normal
 *  intake path). Null for anything that is not a data: URL of an image. */
export function dataUrlToFile(src: string, name: string): File | null {
  const m = /^data:([^;,]*)((?:;[^;,]*)*),([\s\S]*)$/.exec(src)
  if (!m) return null
  const mime = (m[1] || '').toLowerCase()
  if (!mime.startsWith('image/')) return null
  const isBase64 = /;base64/i.test(m[2])
  try {
    let bytes: Uint8Array
    if (isBase64) {
      const bin = atob(m[3].replace(/\s+/g, ''))
      bytes = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    } else {
      bytes = new TextEncoder().encode(decodeURIComponent(m[3]))
    }
    const ext = mime.split('/')[1]?.split('+')[0] || 'img'
    return new File([bytes as BlobPart], name || `image.${ext}`, { type: mime })
  } catch {
    return null
  }
}

export type ExtractedImage = { src: string; alt: string }

/**
 * Split a pasted/dropped slice into what may go in as one transaction and the
 * images that must not: any data-URL image over the per-image cap, and any
 * that would take the slice past the per-paste budget. The returned slice has
 * exactly the same text (images hold none), so a paste stays a paste of the
 * same text. With nothing to extract the ORIGINAL slice object is returned.
 */
export function planSliceImages(
  slice: Slice,
  opts: { perImage?: number; perSlice?: number } = {},
): { slice: Slice; extracted: ExtractedImage[] } {
  const perImage = opts.perImage ?? MAX_IMAGE_DATA_URL_CHARS
  const perSlice = opts.perSlice ?? SLICE_IMAGE_BUDGET_CHARS
  const drop = new Set<PMNode>()
  const extracted: ExtractedImage[] = []
  let carried = 0
  slice.content.descendants((n) => {
    if (n.type.name !== 'image') return true
    const src = typeof n.attrs.src === 'string' ? n.attrs.src : ''
    if (!src.startsWith('data:')) return false
    if (src.length > perImage || carried + src.length > perSlice) {
      drop.add(n)
      extracted.push({ src, alt: typeof n.attrs.alt === 'string' ? n.attrs.alt : '' })
    } else {
      carried += src.length
    }
    return false
  })
  if (extracted.length === 0) return { slice, extracted }

  const strip = (frag: Fragment): Fragment => {
    const kids: PMNode[] = []
    frag.forEach((child) => {
      if (drop.has(child)) return
      if (child.isLeaf || child.content.size === 0) { kids.push(child); return }
      const inner = strip(child.content)
      if (inner === child.content) { kids.push(child); return }
      // A container left without required content (an image alone in a list
      // item or table cell) is refilled so the slice stays valid.
      kids.push(child.type.validContent(inner)
        ? child.copy(inner)
        : child.type.createAndFill(child.attrs, inner, child.marks) ?? child.copy(inner))
    })
    return kids.length === frag.childCount && kids.every((k, i) => k === frag.child(i)) ? frag : Fragment.fromArray(kids)
  }
  const content = strip(slice.content)
  if (content.size === 0) return { slice: Slice.empty, extracted }
  // Open depth can only be what the new first/last chains still allow.
  const depth = (side: 'first' | 'last') => {
    let d = 0
    let n: PMNode | null = side === 'first' ? content.firstChild : content.lastChild
    while (n && !n.isLeaf && n.content.size > 0) {
      d++
      n = side === 'first' ? n.firstChild : n.lastChild
    }
    return d
  }
  return {
    slice: new Slice(content, Math.min(slice.openStart, depth('first')), Math.min(slice.openEnd, depth('last'))),
    extracted,
  }
}
