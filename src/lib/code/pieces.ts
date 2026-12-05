/**
 * A file's text and its origin runs held in pieces, so that replaying an edit
 * costs the pieces it touches, not the whole file.
 *
 * Why: a file kept as one string is rebuilt by every edit, and the engine
 * copies all of it the next time it is read (a 190k-character file, read
 * once per key press); a file's runs kept as one array move every later run
 * on each split. Edits scattered over a large file then cost the file's size
 * each, and a record of tens of thousands of them took seconds to replay.
 *
 * Here the text is a list of strings of at most LEAF.chars characters and the
 * runs a list of arrays of at most LEAF.runs runs. Finding an offset walks
 * the list (a few hundred entries at most for the largest file allowed); an
 * edit rewrites the one or two pieces it lands in. A piece is never changed
 * once made (an edit replaces it), so copying either list for a checkpoint
 * copies only the list. `work` counts every entry walked and every character
 * or run copied, so tests can bound the cost of an edit without a clock.
 *
 * The runs are kept exactly as a single array would be: adjacent runs with
 * the same origin are always merged, so `runs` reads the same array.
 *
 * DOM-free.
 */
import type { OriginKind } from './origin'

/** A run of `n` consecutive characters that entered the file in event `seq`
 *  (0 for the starter) with origin `kind`. */
export type Run = { n: number; kind: OriginKind; seq: number }

/** Largest piece sizes. Tests lower them so small files split and merge; the
 *  replay gives the same answer whatever they are. */
export const LEAF = { chars: 512, runs: 64 }

/** Entries walked plus characters and runs copied, since the process started. */
export const pieceWork = { units: 0 }

const same = (a: Run, b: Run) => a.kind === b.kind && a.seq === b.seq

/** Appends `r` to `out`, merging with the last run when it continues it. Never mutates `r` or a stored run. */
export function pushRun(out: Run[], r: Run): void {
  if (r.n <= 0) return
  const last = out[out.length - 1]
  if (last && same(last, r)) out[out.length - 1] = { n: last.n + r.n, kind: r.kind, seq: r.seq }
  else out.push(r)
}

/** Even pieces of at most `max`, each at least half of it (unless there is only one). */
function evenParts(length: number, max: number): number {
  return length <= max ? 1 : Math.ceil(length / max)
}

// ---------------------------------------------------------------------------
// Text

/** A file's text in pieces. */
export class PieceText {
  private pieces: string[]
  /** Line breaks per piece; -1 until counted. */
  private breaks: number[]
  private total: number
  private flat: string | null
  private hintIdx = 0
  private hintStart = 0

  private constructor(pieces: string[], breaks: number[], total: number, flat: string | null) {
    this.pieces = pieces
    this.breaks = breaks
    this.total = total
    this.flat = flat
  }

  static of(text: string): PieceText {
    const pieces = splitText(text)
    pieceWork.units += pieces.length
    return new PieceText(pieces, pieces.map(() => -1), text.length, text)
  }

  get length(): number {
    return this.total
  }

  /** The whole text: built once after each change. Costs the file; never used per edit. */
  toString(): string {
    if (this.flat === null) {
      this.flat = this.pieces.join('')
      pieceWork.units += this.total
    }
    return this.flat
  }

  clone(): PieceText {
    pieceWork.units += this.pieces.length
    return new PieceText(this.pieces.slice(), this.breaks.slice(), this.total, this.flat)
  }

  /** Index of the piece holding offset `pos` (the last piece for the end) and its start. -1 when empty. */
  private locate(pos: number): number {
    const p = this.pieces
    if (p.length === 0) return -1
    let i = this.hintIdx
    let start = this.hintStart
    if (i >= p.length) {
      i = 0
      start = 0
    }
    while (i > 0 && pos < start) {
      i--
      start -= p[i].length
      pieceWork.units++
    }
    while (i < p.length - 1 && pos >= start + p[i].length) {
      start += p[i].length
      i++
      pieceWork.units++
    }
    this.hintIdx = i
    this.hintStart = start
    return i
  }

  /** text.slice(from, to) for 0 <= from <= to <= length. */
  slice(from: number, to: number): string {
    from = Math.max(0, Math.min(from, this.total))
    to = Math.max(from, Math.min(to, this.total))
    if (to === from) return ''
    if (this.flat !== null) return this.flat.slice(from, to)
    let i = this.locate(from)
    let start = this.hintStart
    let out = ''
    while (start < to) {
      const piece = this.pieces[i]
      out += piece.slice(Math.max(0, from - start), Math.min(piece.length, to - start))
      start += piece.length
      i++
      pieceWork.units++
    }
    pieceWork.units += to - from
    return out
  }

  /** Whether text[at, at + s.length) is exactly `s` (at + s.length <= length). */
  matches(at: number, s: string): boolean {
    if (s.length === 0) return true
    if (this.flat !== null) return this.flat.startsWith(s, at)
    let i = this.locate(at)
    let start = this.hintStart
    let k = 0
    while (k < s.length) {
      const piece = this.pieces[i]
      const a = at + k - start
      const len = Math.min(piece.length - a, s.length - k)
      if (piece.substring(a, a + len) !== s.substring(k, k + len)) return false
      k += len
      start += piece.length
      i++
      pieceWork.units++
    }
    pieceWork.units += s.length
    return true
  }

  /** Whether the whole text is exactly `s`. */
  equals(s: string): boolean {
    return s.length === this.total && this.matches(0, s)
  }

  /** 1 + the line breaks before `offset` (clamped to the text). */
  lineAt(offset: number): number {
    const p = this.pieces
    const end = Math.max(0, Math.min(offset, this.total))
    let n = 1
    let start = 0
    for (let i = 0; i < p.length && start < end; i++) {
      const piece = p[i]
      pieceWork.units++
      if (start + piece.length <= end) {
        if (this.breaks[i] < 0) {
          this.breaks[i] = countBreaks(piece, 0, piece.length)
          pieceWork.units += piece.length
        }
        n += this.breaks[i]
      } else {
        n += countBreaks(piece, 0, end - start)
        pieceWork.units += end - start
      }
      start += piece.length
    }
    return n
  }

  /** The pieces covering [from, from + len) as a text of their own, and where `from` falls in it. */
  part(from: number, len: number): { part: PieceText; skip: number } {
    if (this.pieces.length === 0 || len <= 0) return { part: new PieceText([], [], 0, ''), skip: 0 }
    const first = this.locate(from)
    const skip = from - this.hintStart
    const last = this.locate(from + len - 1)
    const pieces = this.pieces.slice(first, last + 1)
    let total = 0
    for (const piece of pieces) total += piece.length
    pieceWork.units += pieces.length
    return { part: new PieceText(pieces, this.breaks.slice(first, last + 1), total, null), skip }
  }

  /** Replaces [at, at + removeLen) with `insert` (0 <= at, at + removeLen <= length). */
  splice(at: number, removeLen: number, insert: string): void {
    if (removeLen === 0 && insert.length === 0) return
    const p = this.pieces
    const end = at + removeLen
    this.flat = null
    this.total += insert.length - removeLen
    if (p.length === 0) {
      const made = splitText(insert)
      pieceWork.units += insert.length + made.length
      this.pieces = made
      this.breaks = made.map(() => -1)
      this.hintIdx = 0
      this.hintStart = 0
      return
    }
    const first = this.locate(at)
    const firstStart = this.hintStart
    let last = first
    let lastStart = firstStart
    if (removeLen > 0) {
      last = this.locate(end - 1)
      lastStart = this.hintStart
    }
    let region = p[first].slice(0, at - firstStart) + insert + p[last].slice(end - lastStart)
    let upTo = last
    // A small piece takes in the next one, so pieces do not keep getting smaller.
    if (region.length < LEAF.chars / 2 && upTo < p.length - 1) {
      upTo++
      region += p[upTo]
    }
    const made = splitText(region)
    pieceWork.units += region.length + made.length
    replaceRange(p, first, upTo, made)
    replaceRange(this.breaks, first, upTo, made.map(() => -1))
    this.hintIdx = first
    this.hintStart = firstStart
  }
}

function splitText(text: string): string[] {
  if (text.length === 0) return []
  const count = evenParts(text.length, LEAF.chars)
  if (count === 1) return [text]
  const size = Math.ceil(text.length / count)
  const out: string[] = []
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size))
  return out
}

function countBreaks(s: string, from: number, to: number): number {
  let n = 0
  for (let i = from; i < to; i++) if (s.charCodeAt(i) === 10) n++
  return n
}

/** list[from..to] (inclusive) := items, moving the rest only when the count changes. */
function replaceRange<T>(list: T[], from: number, to: number, items: T[]): void {
  const removed = to - from + 1
  if (removed === items.length) {
    for (let k = 0; k < items.length; k++) list[from + k] = items[k]
    return
  }
  pieceWork.units += list.length - to
  // Not `splice(from, removed, ...items)`: spread arguments overflow the stack near 100,000 items.
  const tail = list.slice(to + 1)
  list.length = from
  for (let k = 0; k < items.length; k++) list.push(items[k])
  for (let k = 0; k < tail.length; k++) list.push(tail[k])
}

// ---------------------------------------------------------------------------
// Runs

type Block = { readonly runs: readonly Run[]; readonly n: number }

/** `runs` (merged) as blocks; `total` is their characters, when known. */
function blocksOf(runs: readonly Run[], total = -1): Block[] {
  if (runs.length === 0) return []
  if (runs.length <= LEAF.runs && total >= 0) {
    pieceWork.units += runs.length
    return [{ runs, n: total }]
  }
  const count = evenParts(runs.length, LEAF.runs)
  const size = Math.ceil(runs.length / count)
  const out: Block[] = []
  for (let i = 0; i < runs.length; i += size) {
    const part = runs.slice(i, i + size)
    let n = 0
    for (const r of part) n += r.n
    out.push({ runs: part, n })
  }
  pieceWork.units += runs.length + out.length
  return out
}

/** A file's runs in blocks. `runs` reads them as one array (built once after each change). */
export class RunBlocks {
  private blocks: Block[]
  private total: number
  private flat: Run[] | null = null
  private hintIdx = 0
  private hintStart = 0

  private constructor(blocks: Block[], total: number) {
    this.blocks = blocks
    this.total = total
  }

  /** From runs already merged (as `slice` and `runs` give them). */
  static of(runs: readonly Run[]): RunBlocks {
    let total = 0
    for (const r of runs) total += r.n
    return new RunBlocks(blocksOf(runs), total)
  }

  get length(): number {
    return this.total
  }

  get runs(): readonly Run[] {
    if (this.flat === null) {
      const out: Run[] = []
      for (const b of this.blocks) for (const r of b.runs) out.push(r)
      pieceWork.units += out.length + this.blocks.length
      this.flat = out
    }
    return this.flat
  }

  clone(): RunBlocks {
    pieceWork.units += this.blocks.length
    const c = new RunBlocks(this.blocks.slice(), this.total)
    c.flat = this.flat
    return c
  }

  /** Index of the block holding offset `pos` (the last block for the end) and its start (hintStart). -1 when empty. */
  private locate(pos: number): number {
    const b = this.blocks
    if (b.length === 0) return -1
    let i = this.hintIdx
    let start = this.hintStart
    if (i >= b.length) {
      i = 0
      start = 0
    }
    while (i > 0 && pos < start) {
      i--
      start -= b[i].n
      pieceWork.units++
    }
    while (i < b.length - 1 && pos >= start + b[i].n) {
      start += b[i].n
      i++
      pieceWork.units++
    }
    this.hintIdx = i
    this.hintStart = start
    return i
  }

  /** Copy of the runs covering [from, from + len), merged. */
  slice(from: number, len: number): Run[] {
    const out: Run[] = []
    if (len <= 0 || from >= this.total) return out
    let i = this.locate(from)
    let start = this.hintStart
    const end = from + len
    while (i < this.blocks.length && start < end) {
      const block = this.blocks[i]
      let pos = start
      for (const r of block.runs) {
        pieceWork.units++
        const a = Math.max(pos, from)
        const b = Math.min(pos + r.n, end)
        if (b > a) pushRun(out, a === pos && b === pos + r.n ? r : { n: b - a, kind: r.kind, seq: r.seq })
        pos += r.n
        if (pos >= end) break
      }
      start += block.n
      i++
    }
    return out
  }

  /** The blocks covering [from, from + len) as a list of their own, and where `from` falls in it. */
  part(from: number, len: number): { part: RunBlocks; skip: number } {
    if (this.blocks.length === 0 || len <= 0) return { part: new RunBlocks([], 0), skip: 0 }
    const first = this.locate(from)
    const skip = from - this.hintStart
    const last = this.locate(from + len - 1)
    const blocks = this.blocks.slice(first, last + 1)
    let total = 0
    for (const b of blocks) total += b.n
    pieceWork.units += blocks.length
    return { part: new RunBlocks(blocks, total), skip }
  }

  /** Replaces [at, at + removeLen) with `insert` (runs merged among themselves), in place. */
  splice(at: number, removeLen: number, insert: readonly Run[]): void {
    const blocks = this.blocks
    const end = at + removeLen
    let added = 0
    for (const r of insert) if (r.n > 0) added += r.n
    if (removeLen === 0 && added === 0) return
    this.flat = null
    this.total += added - removeLen
    const out: Run[] = []
    if (blocks.length === 0) {
      for (const r of insert) pushRun(out, r)
      pieceWork.units += insert.length
      this.blocks = blocksOf(out)
      this.hintIdx = 0
      this.hintStart = 0
      return
    }
    const first = this.locate(at)
    const firstStart = this.hintStart
    let last = first
    let lastStart = firstStart
    if (removeLen > 0) {
      last = this.locate(end - 1)
      lastStart = this.hintStart
    }
    let from = first
    let regionStart = firstStart
    // At a block boundary the run before it may join what goes in: take the previous block too.
    if (at === firstStart && first > 0) {
      from = first - 1
      regionStart -= blocks[from].n
      appendAll(out, blocks[from].runs)
    }
    // Runs of the first block before `at`: whole ones copied, then the part of the one `at` falls in.
    const fr = blocks[first].runs
    let k = 0
    let pos = firstStart
    while (k < fr.length && pos + fr[k].n <= at) pos += fr[k++].n
    appendRange(out, fr, 0, k)
    if (pos < at) pushRun(out, { n: at - pos, kind: fr[k].kind, seq: fr[k].seq })
    for (const r of insert) pushRun(out, r)
    pieceWork.units += insert.length + k
    // Runs of the last block from `end` on: the part of the one `end` falls in, then whole ones.
    const lr = blocks[last].runs
    k = 0
    pos = lastStart
    while (k < lr.length && pos + lr[k].n <= end) pos += lr[k++].n
    if (k < lr.length && pos < end) {
      pushRun(out, { n: pos + lr[k].n - end, kind: lr[k].kind, seq: lr[k].seq })
      k++
    }
    pieceWork.units += k
    appendRange(out, lr, k, lr.length)
    let to = last
    // At a block boundary the run after it may join too: take the next block.
    if (end === lastStart + blocks[last].n && to < blocks.length - 1) {
      to++
      appendAll(out, blocks[to].runs)
    }
    // A small block takes in the next one, so blocks do not keep getting smaller.
    if (out.length < LEAF.runs / 2 && to < blocks.length - 1) {
      to++
      appendAll(out, blocks[to].runs)
    }
    let chars = added - removeLen
    for (let b = from; b <= to; b++) chars += blocks[b].n
    replaceRange(blocks, from, to, blocksOf(out, chars))
    this.hintIdx = from
    this.hintStart = regionStart
  }
}

/** Appends merged `runs` to `out`: only the first can join out's last run. */
function appendAll(out: Run[], runs: readonly Run[]): void {
  appendRange(out, runs, 0, runs.length)
}

/** Appends runs[from, to) (merged among themselves) to `out`: only the first can join out's last run. */
function appendRange(out: Run[], runs: readonly Run[], from: number, to: number): void {
  if (from >= to) return
  pushRun(out, runs[from])
  for (let k = from + 1; k < to; k++) out.push(runs[k])
  pieceWork.units += to - from
}

/**
 * A stretch of a file kept for later without copying it (a `copy` event's
 * range): the pieces and blocks it covers, never changed once made, read only
 * when a paste needs them. Costs the pieces and blocks it covers.
 */
export class Stretch {
  private textCache: string | null = null
  private runsCache: Run[] | null = null
  private readonly text: PieceText
  private readonly list: RunBlocks
  private readonly textSkip: number
  private readonly runSkip: number

  constructor(text: PieceText, list: RunBlocks, from: number, readonly chars: number) {
    const t = text.part(from, chars)
    const l = list.part(from, chars)
    this.text = t.part
    this.textSkip = t.skip
    this.list = l.part
    this.runSkip = l.skip
  }

  /** Whether the stretch's text is exactly `s` (costs s's length). */
  textIs(s: string): boolean {
    if (s.length !== this.chars) return false
    if (this.textCache !== null) return this.textCache === s
    return this.text.matches(this.textSkip, s)
  }

  get runs(): Run[] {
    return (this.runsCache ??= this.list.slice(this.runSkip, this.chars))
  }
}
