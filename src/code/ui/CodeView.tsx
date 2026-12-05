/**
 * Read-only code with syntax colouring, a per-line origin mark in the
 * gutter and per-character origin tints. Only the lines in view are drawn,
 * so long files scroll and scrub without lag. Colouring waits until the
 * text stops changing (while dragging the timeline the code is drawn plain).
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { OriginKind, Run } from '../../lib/code/origin'
import { ORIGIN_META } from '../originMeta'
import { tokenize } from '../highlight'
import { FileLines, type Segment } from '../lineModel'
import { num } from '../format'

const LINE = 20
const OVERSCAN = 12
const PLAIN: ReadonlySet<OriginKind> = new Set(['typed', 'auto', 'starter'])

function useSettled<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value)
  useEffect(() => {
    const t = window.setTimeout(() => setSettled(value), ms)
    return () => window.clearTimeout(t)
  }, [value, ms])
  return settled
}

export type ScrollRequest = { line: number; nonce: number }

type Props = {
  text: string
  runs: readonly Run[]
  language: string
  /** Events whose characters are underlined (the insertion picked in the side panel). */
  picked?: ReadonlySet<number>
  /** Ranges the event at the playhead inserted, in this file. */
  fresh?: ReadonlyArray<[number, number]>
  tint: boolean
  /** Scroll so this 1-based line is in view. */
  scrollTo?: ScrollRequest | null
  onPickSeq?: (seq: number) => void
  /** Events that can be opened from a click (listed insertions). */
  openable?: ReadonlySet<number>
  label: string
  height: number
  /** Number shown for the first line (an excerpt can start mid-file). */
  firstLine?: number
  /** 1-based line to mark, e.g. where a run reported its error. */
  markLine?: number | null
}

/** The gutter mark: the line's main origin, with the most frequent other
 *  origin drawn as its share of the bar when it covers 30% or more. */
function lineBar(o: ReturnType<FileLines['origin']>): React.CSSProperties | undefined {
  const main = o.main
  if (!main) return undefined
  const fade = (k: OriginKind) => (k === 'typed' || k === 'auto' ? 0.6 : 1)
  // Starter code goes through a CSS variable so it can stay quiet in dark mode (code.css).
  const colorOf = (k: OriginKind) => (k === 'starter' ? 'var(--cr-starter)' : ORIGIN_META[k].color)
  const mainColor = colorOf(main)
  const total = Object.values(o.counts).reduce((a, b) => a + (b ?? 0), 0)
  const other = o.notable && o.notable !== main ? o.notable : null
  const share = other ? (o.counts[other] ?? 0) / total : 0
  if (!other || share < 0.3) return { backgroundColor: mainColor, opacity: fade(main) }
  const cut = Math.round(share * 100)
  return { backgroundImage: `linear-gradient(to bottom, ${colorOf(other)} 0 ${cut}%, ${mainColor} ${cut}% 100%)` }
}

function splitFresh(segs: Segment[], fresh: ReadonlyArray<[number, number]> | undefined): Array<Segment & { fresh?: boolean }> {
  if (!fresh?.length) return segs
  const out: Array<Segment & { fresh?: boolean }> = []
  for (const s of segs) {
    let pieces: Array<Segment & { fresh?: boolean }> = [s]
    for (const [a, b] of fresh) {
      const next: Array<Segment & { fresh?: boolean }> = []
      for (const p of pieces) {
        if (p.fresh || b <= p.from || a >= p.to) {
          next.push(p)
          continue
        }
        if (a > p.from) next.push({ ...p, to: a })
        next.push({ ...p, from: Math.max(a, p.from), to: Math.min(b, p.to), fresh: true })
        if (b < p.to) next.push({ ...p, from: b })
      }
      pieces = next
    }
    out.push(...pieces)
  }
  return out
}

export function CodeView({ text, runs, language, picked, fresh, tint, scrollTo, onPickSeq, openable, label, height, firstLine = 1, markLine }: Props) {
  // Small files are coloured on every change (cheap); big ones once the text stops changing.
  const settledText = useSettled(text, text.length < 12_000 ? 0 : 140)
  const tokens = useMemo(() => tokenize(settledText, language), [settledText, language])
  const lines = useMemo(() => new FileLines(text, runs, settledText === text ? tokens : []), [text, runs, tokens, settledText])
  const box = useRef<HTMLDivElement>(null)
  const [scrollTop, setScrollTop] = useState(0)

  useLayoutEffect(() => {
    const el = box.current
    if (!el || !scrollTo) return
    const y = (scrollTo.line - 1) * LINE
    if (y < el.scrollTop + LINE || y > el.scrollTop + el.clientHeight - LINE * 3) {
      el.scrollTop = Math.max(0, y - el.clientHeight / 3)
      setScrollTop(el.scrollTop)
    }
  }, [scrollTo])

  const first = Math.max(0, Math.floor(scrollTop / LINE) - OVERSCAN)
  const last = Math.min(lines.count, Math.ceil((scrollTop + height) / LINE) + OVERSCAN)
  const digits = String(lines.count + firstLine - 1).length
  const gutterCh = Math.max(3, digits) + 2

  const rows = []
  for (let i = first; i < last; i++) {
    const segs = splitFresh(lines.segments(i), fresh)
    const o = lines.origin(i)
    const bar = lineBar(o)
    const counts = Object.entries(o.counts) as Array<[OriginKind, number]>
    const marked = markLine === i + 1
    rows.push(
      <div key={i} className={`absolute left-0 right-0 flex ${marked ? 'bg-slate-200/70 dark:bg-slate-700/60' : ''}`} style={{ top: i * LINE, height: LINE }}>
        <div
          className="sticky left-0 z-10 flex shrink-0 select-none items-stretch bg-white dark:bg-slate-900"
          style={{ width: `${gutterCh + 1}ch` }}
          title={counts.length ? counts.map(([k, n]) => `${ORIGIN_META[k].label}: ${num(n)}`).join('\n') : undefined}
        >
          <span className={`flex-1 pr-2 text-right tabular-nums ${marked ? 'font-semibold text-slate-800 dark:text-slate-100' : 'text-slate-400 dark:text-slate-600'}`}>{i + firstLine}</span>
          <span className="my-px w-[3px] rounded-sm" style={bar} />
        </div>
        <div className="whitespace-pre pl-3 pr-6">
          {segs.length === 0
            ? ' '
            : segs.map((s, k) => {
                const notable = !PLAIN.has(s.kind)
                const piece = text.slice(s.from, s.to)
                const isPicked = !!picked?.has(s.seq) && piece.trim() !== ''
                const isFresh = 'fresh' in s && !!s.fresh && !picked?.has(s.seq)
                const style = isFresh
                  ? { background: 'rgba(99, 102, 241, 0.2)' }
                  : tint && notable && ORIGIN_META[s.kind].tint
                    ? { background: ORIGIN_META[s.kind].tint as string }
                    : undefined
                const cls = [s.tok ? `t-${s.tok}` : '', isPicked ? 'is-picked' : '', openable?.has(s.seq) ? 'cursor-pointer' : '']
                  .filter(Boolean)
                  .join(' ')
                return (
                  <span
                    key={k}
                    className={cls || undefined}
                    style={style}
                    data-seq={notable ? s.seq : undefined}
                    title={notable ? `${ORIGIN_META[s.kind].label} · event ${num(s.seq)}` : undefined}
                  >
                    {piece}
                  </span>
                )
              })}
        </div>
      </div>,
    )
  }

  return (
    <div
      ref={box}
      role="region"
      aria-label={label}
      tabIndex={0}
      onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
      onClick={(e) => {
        const seq = Number((e.target as HTMLElement).closest('[data-seq]')?.getAttribute('data-seq'))
        if (seq && openable?.has(seq)) onPickSeq?.(seq)
      }}
      className="cr-code cr-scroll relative overflow-auto focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-indigo-500"
      style={{ height }}
    >
      <div aria-hidden className="relative" style={{ height: lines.count * LINE + 8, minWidth: `calc(${gutterCh + 1 + lines.maxLength}ch + 3rem)` }}>
        {rows}
      </div>
      {/* Screen readers get the text and its origins once; the drawn lines are presentational. */}
      <pre className="sr-only">{text.length < 20_000 ? text : text.slice(0, 20_000)}</pre>
      {settledText === text && <OriginRanges lines={lines} firstLine={firstLine} />}
    </div>
  )
}

/** For screen readers: which lines hold text of which origin, as ranges. */
function OriginRanges({ lines, firstLine }: { lines: FileLines; firstLine: number }) {
  const ranges = useMemo(() => {
    const out: Array<{ kind: OriginKind; from: number; to: number }> = []
    if (lines.count > 3000) return out
    for (let i = 0; i < lines.count; i++) {
      const o = lines.origin(i)
      for (const k of Object.keys(o.counts) as OriginKind[]) {
        if (PLAIN.has(k)) continue
        const last = out.find((r) => r.kind === k && r.to === i + firstLine - 1)
        if (last) last.to = i + firstLine
        else out.push({ kind: k, from: i + firstLine, to: i + firstLine })
      }
    }
    return out.sort((a, b) => a.from - b.from)
  }, [lines, firstLine])
  if (!ranges.length) return <p className="sr-only">All of this text is typed or starter code.</p>
  return (
    <ul className="sr-only">
      {ranges.map((r, k) => (
        <li key={k}>
          {r.from === r.to ? `Line ${r.from}` : `Lines ${r.from} to ${r.to}`}: {ORIGIN_META[r.kind].label.toLowerCase()}
        </li>
      ))}
    </ul>
  )
}
