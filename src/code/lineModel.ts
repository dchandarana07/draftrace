/**
 * Lines of one file at one moment, with each line split into pieces that
 * share an origin and a syntax class. Built once per (text, origins,
 * tokens); a line's pieces are computed only when the line is drawn, so a
 * 5,000-line file costs nothing until it is scrolled.
 *
 * DOM-free.
 */
import type { OriginKind, Run } from '../lib/code/origin'
import type { Token, TokenClass } from './highlight'

export type Segment = { from: number; to: number; kind: OriginKind; seq: number; tok: TokenClass | null }

/** Kinds that do not, on their own, make a line worth marking in the gutter. */
const PLAIN: ReadonlySet<OriginKind> = new Set(['typed', 'auto', 'starter'])

export type LineOrigin = {
  /** The origin with the most non-space characters on the line; null for a blank line. */
  main: OriginKind | null
  /** The most frequent origin other than typing and starter, if any. */
  notable: OriginKind | null
  counts: Partial<Record<OriginKind, number>>
}

export class FileLines {
  readonly starts: number[]
  private runStarts: Int32Array
  readonly maxLength: number

  constructor(
    readonly text: string,
    readonly runs: readonly Run[],
    readonly tokens: readonly Token[] = [],
  ) {
    const starts = [0]
    let max = 0
    let last = 0
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) === 10) {
        max = Math.max(max, i - last)
        starts.push(i + 1)
        last = i + 1
      }
    }
    max = Math.max(max, text.length - last)
    this.starts = starts
    this.maxLength = max
    this.runStarts = new Int32Array(runs.length + 1)
    let p = 0
    for (let i = 0; i < runs.length; i++) {
      this.runStarts[i] = p
      p += runs[i].n
    }
    this.runStarts[runs.length] = p
  }

  get count(): number {
    return this.starts.length
  }

  /** [start, end) of line `i` (0-based), without its line break. */
  bounds(i: number): [number, number] {
    const start = this.starts[i]
    const end = i + 1 < this.starts.length ? this.starts[i + 1] - 1 : this.text.length
    return [start, end]
  }

  /** 0-based line containing offset `o`. */
  lineOf(o: number): number {
    let lo = 0
    let hi = this.starts.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (this.starts[mid] <= o) lo = mid
      else hi = mid - 1
    }
    return lo
  }

  /** Index of the run containing offset `o`. */
  private runAt(o: number): number {
    const rs = this.runStarts
    let lo = 0
    let hi = this.runs.length - 1
    if (hi < 0) return -1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (rs[mid] <= o) lo = mid
      else hi = mid - 1
    }
    return lo
  }

  private tokenAt(o: number): number {
    const t = this.tokens
    let lo = 0
    let hi = t.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (t[mid].to <= o) lo = mid + 1
      else hi = mid
    }
    return lo
  }

  /** Pieces of line `i`, each with one origin and one syntax class. */
  segments(i: number): Segment[] {
    const [start, end] = this.bounds(i)
    const out: Segment[] = []
    if (end <= start) return out
    let ri = this.runAt(start)
    let ti = this.tokenAt(start)
    let pos = start
    while (pos < end) {
      const run = this.runs[ri]
      const runEnd = run ? this.runStarts[ri] + run.n : end
      const tok = this.tokens[ti]
      let next = Math.min(end, runEnd)
      let cls: TokenClass | null = null
      if (tok && tok.from <= pos && pos < tok.to) {
        cls = tok.cls
        next = Math.min(next, tok.to)
      } else if (tok && tok.from > pos) {
        next = Math.min(next, tok.from)
      }
      const kind = run?.kind ?? 'unknown'
      const seq = run?.seq ?? -1
      const last = out[out.length - 1]
      if (last && last.kind === kind && last.seq === seq && last.tok === cls && last.to === pos) last.to = next
      else out.push({ from: pos, to: next, kind, seq, tok: cls })
      pos = next
      if (run && pos >= runEnd) ri++
      if (tok && pos >= tok.to) ti++
    }
    return out
  }

  /** Non-space characters on line `i` by origin. */
  origin(i: number): LineOrigin {
    const counts: Partial<Record<OriginKind, number>> = {}
    for (const s of this.segments(i)) {
      let n = 0
      for (let k = s.from; k < s.to; k++) {
        const c = this.text.charCodeAt(k)
        if (c !== 32 && c !== 9 && c !== 13) n++
      }
      if (n) counts[s.kind] = (counts[s.kind] ?? 0) + n
    }
    let main: OriginKind | null = null
    let notable: OriginKind | null = null
    for (const [k, n] of Object.entries(counts) as Array<[OriginKind, number]>) {
      if (main === null || n > (counts[main] ?? 0)) main = k
      if (!PLAIN.has(k) && (notable === null || n > (counts[notable] ?? 0))) notable = k
    }
    return { main, notable, counts }
  }
}

/** Offsets, in the file after the event, of what each change inserted. */
export function insertedRanges(changes: ReadonlyArray<{ o: number; r: string; t: string }>): Array<[number, number]> {
  const sorted = changes.map((c, i) => ({ c, i })).sort((a, b) => a.c.o - b.c.o || a.i - b.i)
  const out: Array<[number, number]> = []
  let shift = 0
  for (const { c } of sorted) {
    const at = c.o + shift
    if (c.t) out.push([at, at + c.t.length])
    shift += c.t.length - c.r.length
  }
  return out
}

/** For each change (in the event's own order), where its inserted text
 *  starts in the file after the event. */
export function postOffsets(changes: ReadonlyArray<{ o: number; r: string; t: string }>): number[] {
  const sorted = changes.map((c, i) => ({ c, i })).sort((a, b) => a.c.o - b.c.o || a.i - b.i)
  const out = new Array<number>(changes.length)
  let shift = 0
  for (const { c, i } of sorted) {
    out[i] = c.o + shift
    shift += c.t.length - c.r.length
  }
  return out
}
