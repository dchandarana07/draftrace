import { useRef } from 'react'
import { Clipboard, Scissors, Sparkles } from '../ui/icons'
import type { ServerEvent } from '../lib/api'
import type { Chapter } from '../lib/chapters'
import { CATEGORY_META, isAttributed } from '../lib/categories'
import type { Source } from '../lib/api'
import { pasteMarkerLabel, type PasteOutcome } from './reportEvidence'

/** Marker colour for a paste of text already in the document: it keeps its
 *  earlier origin, so it is not drawn as a paste category. */
const OWN_TEXT_COLOR = '#64748b'

type Props = {
  events: ServerEvent[]
  /** Current event index (-1 means "before any event") */
  idx: number
  onChange: (idx: number) => void
  /** Optional auto-detected chapters to mark as divider ticks. */
  chapters?: Chapter[]
  /** Sources for attribution — colors the insertion markers by category. */
  sources?: Source[]
  /** What became of each paste event (reportEvidence.pasteOutcomes), by
   *  event id. A paste of the student's own text is drawn neutral; a paste
   *  later deleted stays red (it was uncited paste at that point in the
   *  replay) and says it was deleted. */
  pasteOutcomes?: Map<number, PasteOutcome>
}

/**
 * Where a key press moves the replay position, or null for keys the slider
 * does not handle. Positions run from -1 ("before the first event") to
 * total - 1. Page keys jump a twentieth of the recording.
 */
export function scrubberKeyTarget(key: string, idx: number, total: number): number | null {
  if (total <= 0) return null
  const page = Math.max(1, Math.round(total / 20))
  const clamp = (n: number) => Math.max(-1, Math.min(total - 1, n))
  switch (key) {
    case 'ArrowLeft':
    case 'ArrowDown': return clamp(idx - 1)
    case 'ArrowRight':
    case 'ArrowUp': return clamp(idx + 1)
    case 'PageDown': return clamp(idx - page)
    case 'PageUp': return clamp(idx + page)
    case 'Home': return -1
    case 'End': return total - 1
    default: return null
  }
}

/** What a screen reader announces for a position. */
export function scrubberValueText(idx: number, total: number): string {
  return idx < 0 ? `Before the first of ${total} recorded events` : `Event ${idx + 1} of ${total}`
}

const CHAPTER_TICK: Record<Chapter['type'], string> = {
  start: 'bg-slate-400',
  resume: 'bg-sky-500',
  paste: 'bg-amber-500',
  delete: 'bg-rose-500',
}

/**
 * Event-index-based scrubber. Position 0% = before first event, 100% = after
 * last event. Insertion events (paste / drop / Ask-AI) show as markers colored
 * by category — red = uncited paste, so the instructor can jump
 * straight to the red parts. A paste of text already in the document (a move)
 * is grey: it keeps its earlier origin.
 */
export function Scrubber({ events, idx, onChange, chapters, sources = [], pasteOutcomes }: Props) {
  const total = events.length
  const trackRef = useRef<HTMLDivElement>(null)
  const dragging = useRef(false)

  // Share one denominator with the markers so the playhead never diverges
  // from them (a single-event session: idx 0 of 1 = 100%, matching its marker).
  const pct = total === 0 ? 0 : ((idx + 1) / total) * 100

  const handleAtX = (clientX: number) => {
    const el = trackRef.current
    if (!el || total === 0) return
    const rect = el.getBoundingClientRect()
    const x = Math.max(0, Math.min(rect.width, clientX - rect.left))
    const newIdx = Math.round((x / rect.width) * total) - 1
    onChange(Math.max(-1, Math.min(total - 1, newIdx)))
  }

  const onPointerDown = (e: React.PointerEvent) => {
    dragging.current = true
    trackRef.current?.setPointerCapture(e.pointerId)
    handleAtX(e.clientX)
  }
  const onPointerMove = (e: React.PointerEvent) => {
    if (dragging.current) handleAtX(e.clientX)
  }
  const onPointerUp = (e: React.PointerEvent) => {
    dragging.current = false
    trackRef.current?.releasePointerCapture(e.pointerId)
  }

  const markerFor = (
    e: ServerEvent,
  ): { color: string; label: string; kind: 'ai' | 'paste' | 'delete'; mag: number } | null => {
    if (e.source === 'ai') {
      const mag = e.pastedTextLen ?? Math.max(0, e.delta)
      return { color: CATEGORY_META.internal_ai.color, label: `Ask AI insert · +${mag} chars`, kind: 'ai', mag }
    }
    if (e.source === 'paste' || e.source === 'drop') {
      const mag = e.pastedTextLen ?? Math.max(0, e.delta)
      const attributed = isAttributed(e.ts, sources)
      const outcome = pasteOutcomes?.get(e.id)
      const label = pasteMarkerLabel(outcome, attributed, mag)
      if (outcome === 'own') return { color: OWN_TEXT_COLOR, label, kind: 'paste', mag }
      return attributed
        ? { color: CATEGORY_META.external_attributed.color, label, kind: 'paste', mag }
        : { color: CATEGORY_META.external_unattributed.color, label, kind: 'paste', mag }
    }
    if (e.delta <= -40) {
      const mag = Math.abs(e.delta)
      return { color: '#e11d48', label: `Deleted ${mag} chars`, kind: 'delete', mag }
    }
    return null
  }

  // Size each marker by its character magnitude so a 1,500-char paste reads as
  // a far bigger event than a 40-char one (perceptual sqrt scale). The biggest
  // few also get a text annotation; everything else stays compact so the track
  // doesn't clutter on a projector.
  const marked = events
    .map((e, i) => ({ e, i, m: markerFor(e) }))
    .filter((x): x is { e: ServerEvent; i: number; m: NonNullable<ReturnType<typeof markerFor>> } => x.m !== null)
  const maxMag = marked.reduce((n, x) => Math.max(n, x.m.mag), 1)
  // All markers share a CONSTANT height that fits inside the bar; only width
  // varies. A PASTE is a horizontal SPAN of inserted text, so it stretches WIDER
  // (a long segment within the bar); AI / deletions stay compact square-ish chips.
  const MARKER_H = 22
  const sizeOf = (mag: number, kind: 'ai' | 'paste' | 'delete') => {
    const t = Math.sqrt(Math.min(1, mag / maxMag)) // 0..1
    const w = kind === 'paste' ? Math.round(26 + t * 48) : Math.round(18 + t * 8)
    return { w, h: MARKER_H } // paste: 26–74px wide · others: 18–26px wide
  }
  // Annotate the 3 largest events (by magnitude) — the parts an instructor came to see.
  const annotateIds = new Set(
    [...marked].sort((a, b) => b.m.mag - a.m.mag).slice(0, 3).map((x) => x.e.id),
  )
  const shortLabel = (m: NonNullable<ReturnType<typeof markerFor>>) =>
    m.kind === 'delete' ? `−${m.mag}` : `+${m.mag}`

  return (
    <div className="select-none pt-5">
      {/* Marker annotations float above the track (only the largest events). */}
      <div
        className="relative h-7 cursor-pointer rounded-lg bg-slate-100 dark:bg-slate-800/70"
        ref={trackRef}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      >
        {/* The bar IS the track. A faint violet fill shows progress up to the
            playhead — the black playhead marks the exact position, so the purple
            just whispers. Event markers live INSIDE this bar. */}
        <div
          className="absolute inset-y-0 left-0 rounded-l-lg bg-violet-400/25 dark:bg-violet-500/25"
          style={{ width: `${pct}%` }}
        />
        {/* chapter divider ticks */}
        {chapters?.map((c) =>
          c.type === 'paste' || c.idx === 0 ? null : (
            <div
              key={`ch-${c.idx}`}
              className={`absolute top-1/2 z-0 h-3 w-0.5 -translate-y-1/2 ${CHAPTER_TICK[c.type]} opacity-60`}
              style={{ left: `${((c.idx + 1) / total) * 100}%` }}
              title={c.label}
            />
          ),
        )}
        {/* event markers — sized by magnitude, biggest ones labelled, click to seek.
            Painted smallest-first so the largest events (what the instructor came
            to see) always land on TOP of any cluster and never get occluded. */}
        {[...marked]
          .sort((a, b) => a.m.mag - b.m.mag)
          .map(({ e, i, m }) => {
          const { w, h } = sizeOf(m.mag, m.kind)
          // Icon scales with HEIGHT (the constant dimension) so a wide paste bar
          // doesn't get an oversized glyph.
          const iconSize = Math.min(16, Math.max(11, Math.round(h * 0.55)))
          const left = ((i + 1) / total) * 100
          return (
            <div key={e.id} className="absolute top-1/2 z-10 -translate-y-1/2" style={{ left: `${left}%` }}>
              {annotateIds.has(e.id) && (
                <span
                  aria-hidden
                  className="pointer-events-none absolute bottom-full left-1/2 mb-1 -translate-x-1/2 whitespace-nowrap rounded px-1 py-px text-[11px] font-semibold tabular-nums text-white shadow-sm"
                  style={{ backgroundColor: m.color }}
                >
                  {shortLabel(m)}
                </span>
              )}
              <button
                type="button"
                title={m.label}
                aria-label={m.label}
                onPointerDown={(ev) => ev.stopPropagation()}
                onClick={(ev) => {
                  ev.stopPropagation()
                  onChange(i)
                }}
                className="flex -translate-x-1/2 items-center justify-center rounded-md text-white shadow-sm ring-1 ring-white/70 transition-transform hover:scale-110 motion-reduce:transition-none dark:ring-slate-900/70"
                style={{ width: w, height: h, backgroundColor: m.color }}
              >
                {m.kind === 'ai' ? (
                  <Sparkles size={iconSize} />
                ) : m.kind === 'delete' ? (
                  <Scissors size={iconSize} />
                ) : (
                  <Clipboard size={iconSize} />
                )}
              </button>
            </div>
          )
        })}
        {/* Playhead = the slider. The role sits here, not on the track: a
            slider's children are presentational, which would hide the marker
            buttons above from screen readers. Keys are handled here and kept
            from reaching Time Flow's page-wide shortcuts, so one press is one
            step. */}
        <div
          role="slider"
          tabIndex={total > 0 ? 0 : -1}
          aria-label="Replay position"
          aria-valuemin={-1}
          aria-valuemax={Math.max(-1, total - 1)}
          aria-valuenow={idx}
          aria-valuetext={scrubberValueText(idx, total)}
          aria-disabled={total === 0 || undefined}
          onKeyDown={(e) => {
            const next = scrubberKeyTarget(e.key, idx, total)
            if (next == null) return
            e.preventDefault()
            e.stopPropagation()
            if (next !== idx) onChange(next)
          }}
          className="group absolute top-0 bottom-0 z-20 w-0.5 bg-slate-800 outline-none dark:bg-white"
          style={{ left: `calc(${pct}% - 1px)` }}
        >
          <span
            aria-hidden
            className="absolute -top-1.5 left-1/2 h-3 w-3 -translate-x-1/2 rounded-full border-2 border-white bg-slate-800 shadow group-focus-visible:ring-2 group-focus-visible:ring-indigo-500 group-focus-visible:ring-offset-1 dark:border-slate-900 dark:bg-white"
          />
        </div>
      </div>
      <div className="mt-1 flex justify-between text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
        <span>0</span>
        <span>
          {Math.max(0, idx + 1)} / {total}
        </span>
        <span>{total}</span>
      </div>
    </div>
  )
}
