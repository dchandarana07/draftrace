import { Sha256 } from './sha256'
import { utf8Length, type StreamSummary } from './protocol'

/** Largest prefix of `s` whose UTF-8 encoding fits in `maxBytes` (never splits a surrogate pair). */
export function prefixWithinBytes(s: string, maxBytes: number): string {
  let bytes = 0
  let i = 0
  while (i < s.length) {
    const c = s.charCodeAt(i)
    const pair = c >= 0xd800 && c <= 0xdbff && i + 1 < s.length
    const n = c < 0x80 ? 1 : c < 0x800 ? 2 : pair ? 4 : 3
    if (bytes + n > maxBytes) break
    bytes += n
    i += pair ? 2 : 1
  }
  return s.slice(0, i)
}

/** Largest suffix of `s` whose UTF-8 encoding fits in `maxBytes`. */
export function suffixWithinBytes(s: string, maxBytes: number): string {
  let bytes = 0
  let i = s.length
  while (i > 0) {
    const c = s.charCodeAt(i - 1)
    const pair = c >= 0xdc00 && c <= 0xdfff && i - 2 >= 0 && s.charCodeAt(i - 2) >= 0xd800 && s.charCodeAt(i - 2) <= 0xdbff
    const n = c < 0x80 ? 1 : c < 0x800 ? 2 : pair ? 4 : 3
    if (bytes + n > maxBytes) break
    bytes += n
    i -= pair ? 2 : 1
  }
  return s.slice(i)
}

/**
 * Accounting for one output stream of one run, done in the frame (trusted side).
 * Keeps the first `headBytes` (streamed live), a rolling window of the last
 * `tailBytes` after the head, the total byte count and a SHA-256 of everything.
 */
export class StreamAccumulator {
  bytes = 0
  private head = ''
  private headUsed = 0
  private tail: string[] = []
  private tailUsed = 0
  private truncated = false
  private readonly hash = new Sha256()
  private readonly enc = new TextEncoder()

  constructor(private readonly headBytes: number, private readonly tailBytes: number) {}

  /** Account for a chunk. Returns the text to forward live and whether truncation started with this chunk. */
  push(text: string): { live: string; justTruncated: boolean } {
    const encoded = this.enc.encode(text)
    this.hash.update(encoded)
    this.bytes += encoded.length
    if (!this.truncated && this.headUsed + encoded.length <= this.headBytes) {
      this.head += text
      this.headUsed += encoded.length
      return { live: text, justTruncated: false }
    }
    let live = ''
    let rest = text
    const justTruncated = !this.truncated
    if (!this.truncated) {
      live = prefixWithinBytes(text, this.headBytes - this.headUsed)
      this.head += live
      this.headUsed += utf8Length(live)
      rest = text.slice(live.length)
      this.truncated = true
    }
    this.pushTail(rest)
    return { live, justTruncated }
  }

  private pushTail(text: string): void {
    if (!text) return
    const n = utf8Length(text)
    this.tail.push(text)
    this.tailUsed += n
    // Drop whole chunks from the front while the rest still covers tailBytes.
    while (this.tail.length > 1 && this.tailUsed - utf8Length(this.tail[0]) >= this.tailBytes) {
      this.tailUsed -= utf8Length(this.tail.shift() as string)
    }
    if (this.tail.length > 64) {
      const kept = suffixWithinBytes(this.tail.join(''), this.tailBytes)
      this.tail = [kept]
      this.tailUsed = utf8Length(kept)
    }
  }

  summary(): StreamSummary {
    const tail = this.truncated ? suffixWithinBytes(this.tail.join(''), this.tailBytes) : ''
    return { bytes: this.bytes, truncated: this.truncated, sha256: this.hash.hex(), head: this.head, tail }
  }
}
