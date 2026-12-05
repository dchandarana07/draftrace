/**
 * What the server does with a recorded event that is too large to store as
 * sent. (A submitted document is stored whole; see routes/sessions.ts.)
 *
 * An image embedded as a data URL is the only thing that makes one recorded
 * change many megabytes: PasteCapture downscales
 * what the browser can decode, but an image it cannot decode (a HEIC photo in
 * Chrome, a TIFF) is embedded with its original bytes. Refusing such an upload
 * is worse than useless: the recorder treats a refusal as terminal (409) or
 * retries it at the head of the queue forever (413/5xx), so ONE image would
 * stop a student's recording and submission for good.
 *
 * So the server stores it, and when it is over the storage budget it replaces
 * the largest embedded images' data with a visible placeholder until it fits.
 * The node stays where it was, so every position in this and every later step
 * still applies and the text replay is unchanged (an image holds no text).
 * Text is never altered: an event that is still over budget once its images
 * are gone is stored whole. The placeholder is a small SVG that says, in the
 * replayed document itself, that an image was not stored, so a
 * reader of the record sees the gap instead of a silently missing picture.
 */

/** Marker inside the placeholder. Detect a placeholder with
 *  `src.startsWith(IMAGE_NOT_STORED_SRC_PREFIX)`. */
export const IMAGE_NOT_STORED_MARK = 'drafttrace-image-not-stored'
const SVG_HEAD = `<svg xmlns="http://www.w3.org/2000/svg" data-mark="${IMAGE_NOT_STORED_MARK}"`
export const IMAGE_NOT_STORED_SRC_PREFIX = 'data:image/svg+xml,' + encodeURIComponent(SVG_HEAD)

export function imageNotStoredSrc(originalBytes: number): string {
  const mb = (originalBytes / (1024 * 1024)).toFixed(1)
  const svg = `${SVG_HEAD} width="480" height="96" viewBox="0 0 480 96">` +
    '<rect x="1" y="1" width="478" height="94" fill="#f1f5f9" stroke="#64748b" stroke-dasharray="6 4"/>' +
    `<text x="240" y="54" font-family="sans-serif" font-size="16" text-anchor="middle" fill="#334155">Image not stored: too large (${mb} MB)</text>` +
    '</svg>'
  return 'data:image/svg+xml,' + encodeURIComponent(svg)
}

export type ImageOmission = {
  /** How many embedded images were replaced by the placeholder. */
  imagesOmitted: number
  /** Serialized size as received, and as it will be stored. */
  originalBytes: number
  storedBytes: number
}

type Slot = { holder: Record<string, unknown>; key: string; src: string }

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/** Every embedded (data:) image source inside a document or a list of steps:
 *  image nodes in a document or a step's slice, and an attribute step that
 *  sets an image's src. */
function embeddedImages(value: unknown): Slot[] {
  const slots: Slot[] = []
  const pending: unknown[] = [value]
  while (pending.length) {
    const node = pending.pop()
    if (Array.isArray(node)) { for (const child of node) if (child && typeof child === 'object') pending.push(child); continue }
    if (!isRecord(node)) continue
    if (node.type === 'image' && isRecord(node.attrs) && typeof node.attrs.src === 'string' && node.attrs.src.startsWith('data:')) {
      slots.push({ holder: node.attrs, key: 'src', src: node.attrs.src })
    }
    if (node.stepType === 'attr' && node.attr === 'src' && typeof node.value === 'string' && node.value.startsWith('data:')) {
      slots.push({ holder: node, key: 'value', src: node.value })
    }
    for (const child of Object.values(node)) if (child && typeof child === 'object') pending.push(child)
  }
  return slots
}

/**
 * Bring a parsed event's steps (or any document JSON) under `maxBytes` of serialized JSON by replacing its
 * largest embedded images with the placeholder. Rewrites IN PLACE, like
 * storableJson (the value is a request body nobody else holds). A value
 * already within budget is untouched, so everything that fit before is stored
 * byte for byte.
 */
export function omitOversizedImages(value: unknown, maxBytes: number): ImageOmission {
  const originalBytes = Buffer.byteLength(JSON.stringify(value) ?? '')
  if (originalBytes <= maxBytes) return { imagesOmitted: 0, originalBytes, storedBytes: originalBytes }
  let bytes = originalBytes
  let imagesOmitted = 0
  const slots = embeddedImages(value).sort((a, b) => b.src.length - a.src.length)
  for (const slot of slots) {
    if (bytes <= maxBytes) break
    const replacement = imageNotStoredSrc(Math.round(slot.src.length * 3 / 4))
    // A string serializes to at least its length (more with escapes or
    // non-ASCII), and the placeholder is plain ASCII, so this estimate never
    // under-counts what is left: at worst one more image is replaced.
    bytes -= slot.src.length - replacement.length
    slot.holder[slot.key] = replacement
    imagesOmitted += 1
  }
  const storedBytes = imagesOmitted ? Buffer.byteLength(JSON.stringify(value)) : originalBytes
  return { imagesOmitted, originalBytes, storedBytes }
}
