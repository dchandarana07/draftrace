/**
 * The attempt over time, on a compressed axis: working time at its real
 * width, a pause of 2-30 minutes as a short fixed gap, a break between
 * sittings as a slightly longer one (both marked), so a two-day attempt and
 * a forty-minute one both fit and neither hides its pauses.
 *
 * Lanes: when the files changed, coloured by the origin of what was added
 * (presence only, not an amount: the record does not analyse typing speed),
 * time with the window not in focus, insertions sized by length, and runs.
 * The slider is the top band; the markers below it are a separate group, so
 * a screen reader meets one slider, not a slider full of buttons. The
 * markers are mouse shortcuts to rows that are also in the side panel.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import type { OriginKind } from '../../lib/code/origin'
import { noteBy } from '../../lib/code/protocol'
import { positionAtX, xOfPosition, type AttemptIndex, type Insertion, type RunInfo } from '../attemptIndex'
import { clock, day, duration, num, plural, sameDay, when } from '../format'
import { ORIGIN_META, insertionLabel } from '../originMeta'
import { allPassed, claimWords, testClaim } from '../testClaims'

const STACK: OriginKind[] = ['typed', 'auto', 'completion', 'tool', 'paste.external', 'paste.internal', 'drop', 'system', 'unknown']
const ACT_H = 30

function useWidth<T extends HTMLElement>(): [React.RefObject<T>, number] {
  const ref = useRef<T>(null)
  const [w, setW] = useState(0)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const ro = new ResizeObserver(() => setW(el.clientWidth))
    ro.observe(el)
    setW(el.clientWidth)
    return () => ro.disconnect()
  }, [])
  return [ref, w]
}

export type RunShape = 'ok' | 'error' | 'tests-pass' | 'tests-fail' | 'other'

/** Outcome of a run in words and as a shape. Neutral colours: a failing run
 *  is a normal part of programming, and hue on this page means origin. The
 *  "tests passed" shape is only for a run known to have run every test. */
export function runTone(r: RunInfo, visibleTests = Number.POSITIVE_INFINITY): { shape: RunShape; label: string } {
  const e = r.end
  if (!e) return { shape: 'other', label: 'no result recorded' }
  if (e.status === 'not-started') return { shape: 'other', label: 'could not start, so nothing ran' }
  const claim = testClaim(e.passed, e.failed, visibleTests, { total: e.total, status: e.status })
  if (claim?.kind === 'counts') {
    const shape: RunShape = allPassed(claim) ? 'tests-pass' : claim.failed > 0 ? 'tests-fail' : 'other'
    return { shape, label: `${e.status === 'stopped' ? 'tests stopped' : 'tests'}: ${claimWords(claim)}` }
  }
  // More tests than students are shown: what the browser sent, not a result.
  if (claim?.kind === 'beyond') return { shape: 'other', label: `tests: ${claimWords(claim)}` }
  if (e.status === 'ok') return { shape: 'ok', label: 'ran without an error' }
  if (e.status === 'error') return { shape: 'error', label: `error${e.errorType ? `: ${e.errorType}` : ''}` }
  // Stopped: by the Stop button, or by the workspace when the time ran out.
  return { shape: 'other', label: e.status === 'timeout' ? 'stopped at the run’s time limit' : e.status === 'stopped' ? 'stopped before it finished' : 'the runner crashed' }
}

/** The shape for a run outcome, 10 px. */
export function RunGlyph({ shape, className = '' }: { shape: RunShape; className?: string }) {
  const c = 'fill-slate-500 stroke-slate-500 dark:fill-slate-400 dark:stroke-slate-400'
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" className={`shrink-0 ${className}`} aria-hidden>
      {shape === 'ok' && <circle cx="5" cy="5" r="3.5" className={c} />}
      {shape === 'error' && <path d="M2 2 L8 8 M8 2 L2 8" strokeWidth="2" className={c} strokeLinecap="round" />}
      {shape === 'tests-pass' && <rect x="1.5" y="1.5" width="7" height="7" rx="1" className={c} />}
      {shape === 'tests-fail' && <rect x="2" y="2" width="6" height="6" rx="1" fill="none" strokeWidth="1.6" className={`${c} fill-none dark:fill-none`} />}
      {shape === 'other' && <circle cx="5" cy="5" r="3" fill="none" strokeWidth="1.6" className={`${c} fill-none dark:fill-none`} />}
    </svg>
  )
}

type Props = {
  index: AttemptIndex
  position: number
  onPosition: (p: number, how: 'drag' | 'key') => void
  onDragEnd?: () => void
  onPickInsertion: (ins: Insertion) => void
  onPickRun: (run: RunInfo) => void
  picked: Insertion | null
  /** Who is reading: the insertion markers' tooltips say "your program" to the student. */
  viewer?: 'instructor' | 'student'
}

export function Timeline({ index, position, onPosition, onDragEnd, onPickInsertion, onPickRun, picked, viewer = 'instructor' }: Props) {
  const [ref, width] = useWidth<HTMLDivElement>()
  const [hoverX, setHoverX] = useState<number | null>(null)
  const [dragging, setDragging] = useState(false)
  const n = index.events.length
  const xs = index.x
  const multiDay = index.sittings.length > 1 && !sameDay(index.sittings[0].startTs, index.sittings[index.sittings.length - 1].endTs)

  // Per slice of the axis: which origins added text (as shares), and whether anything was removed.
  const bins = useMemo(() => {
    const count = Math.max(24, Math.floor(width / 4))
    const add = STACK.map(() => new Float64Array(count))
    const del = new Uint8Array(count)
    for (let i = 0; i < n; i++) {
      const b = Math.min(count - 1, Math.floor(xs[i] * count))
      const k = index.addKind[i]
      if (k && index.addCount[i]) {
        const s = STACK.indexOf(k)
        if (s >= 0) add[s][b] += index.addCount[i]
      }
      if (index.delCount[i]) del[b] = 1
    }
    return { count, add, del }
  }, [index, width, n, xs])

  const px = (x: number) => x * width
  const headX = px(xOfPosition(index, position))

  const posFromClient = (clientX: number) => {
    const el = ref.current
    if (!el || n === 0) return position
    const rect = el.getBoundingClientRect()
    return positionAtX(index, Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)))
  }

  const eventAt = (p: number) => (p > 0 ? index.events[p - 1] : null)
  const ev = eventAt(position)
  const valueText = ev ? `Event ${num(position)} of ${num(n)}, ${when(ev.ts)}` : 'Before the first event: the starter files'

  const onKey = (e: React.KeyboardEvent) => {
    const big = Math.max(1, Math.round(n / 10))
    const map: Record<string, number> = {
      ArrowRight: e.shiftKey ? 50 : 1,
      ArrowLeft: e.shiftKey ? -50 : -1,
      PageUp: big,
      PageDown: -big,
      ArrowUp: 1,
      ArrowDown: -1,
    }
    if (e.key === 'Home') onPosition(0, 'key')
    else if (e.key === 'End') onPosition(n, 'key')
    else if (map[e.key] !== undefined) onPosition(Math.max(0, Math.min(n, position + map[e.key])), 'key')
    else return
    e.preventDefault()
  }

  const maxIns = Math.max(1, ...index.insertions.map((i) => i.nonSpace))
  const hoverPos = hoverX !== null ? positionAtX(index, hoverX / Math.max(1, width)) : null
  const hoverEv = hoverPos !== null ? eventAt(hoverPos) : null

  const sittingLabels = index.sittings.map((s, k) => {
    const prev = index.sittings[k - 1]
    return {
      x: px(xs[s.startIdx]),
      label: k === 0 || (prev && !sameDay(prev.endTs, s.startTs)) ? `${day(s.startTs)}, ${clock(s.startTs)}` : clock(s.startTs),
      gap: prev ? s.startTs - prev.endTs : null,
    }
  })
  const lastSitting = index.sittings[index.sittings.length - 1]
  const lane = 'relative h-6'

  return (
    <div className="select-none">
      <div className="relative h-5 text-[10.5px] text-slate-500 dark:text-slate-400" aria-hidden>
        {width > 0 &&
          sittingLabels.map((s, k) => (
            <span key={k} className="absolute top-0 whitespace-nowrap tabular-nums" style={{ left: Math.max(0, Math.min(s.x, width - (width < 560 ? 70 : 190))) }}>
              {s.gap !== null && <span className="mr-1 text-slate-500 dark:text-slate-400">{duration(s.gap)} later{width < 560 ? '' : ' ·'}</span>}
              {(s.gap === null || width >= 560) && s.label}
            </span>
          ))}
        {width > 0 && lastSitting && sittingLabels.length === 1 && <span className="absolute right-0 top-0 tabular-nums">{clock(lastSitting.endTs)}</span>}
      </div>

      <div ref={ref} className="relative">
        {/* the slider: the activity band */}
        <div
          className="relative cursor-ew-resize touch-none rounded outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
          role="slider"
          tabIndex={0}
          aria-label="Position in the record"
          aria-valuemin={0}
          aria-valuemax={n}
          aria-valuenow={position}
          aria-valuetext={valueText}
          onKeyDown={onKey}
          onPointerDown={(e) => {
            setDragging(true)
            e.currentTarget.setPointerCapture(e.pointerId)
            onPosition(posFromClient(e.clientX), 'drag')
          }}
          onPointerMove={(e) => {
            const rect = e.currentTarget.getBoundingClientRect()
            setHoverX(e.clientX - rect.left)
            if (dragging) onPosition(posFromClient(e.clientX), 'drag')
          }}
          onPointerUp={(e) => {
            setDragging(false)
            e.currentTarget.releasePointerCapture(e.pointerId)
            onDragEnd?.()
          }}
          onPointerLeave={() => setHoverX(null)}
        >
          <svg width={width} height={ACT_H + 6} className="block" aria-hidden>
            {index.away.map((a, k) => {
              const x1 = px(xs[a.startIdx])
              const x2 = a.endIdx === null ? width : px(xs[a.endIdx])
              // Lighter when the page was reloaded while away: its end is not known exactly.
              return <rect key={`a${k}`} x={x1} y={0} width={Math.max(2, x2 - x1)} height={ACT_H} opacity={a.reloaded ? 0.5 : 1} className="fill-slate-100 dark:fill-slate-800" />
            })}
            {index.pauses.map((p, k) => {
              const x = px(xs[p.idx]) - 1
              return <line key={`p${k}`} x1={x} x2={x} y1={2} y2={ACT_H} strokeDasharray="2 2" className="stroke-slate-300 dark:stroke-slate-600" />
            })}
            {index.sittings.slice(1).map((s, k) => {
              const x = px(xs[s.startIdx]) - 2
              return <rect key={`s${k}`} x={x - 1} y={0} width={3} height={ACT_H + 6} className="fill-slate-300 dark:fill-slate-600" />
            })}
            {width > 0 &&
              Array.from({ length: bins.count }, (_, b) => {
                const bw = width / bins.count
                let total = 0
                for (let s = 0; s < STACK.length; s++) total += bins.add[s][b]
                const rects = []
                if (total > 0) {
                  // Fixed height: this band says when and what kind, not how much.
                  let y = ACT_H
                  for (let s = 0; s < STACK.length; s++) {
                    const v = bins.add[s][b]
                    if (!v) continue
                    const h = Math.max(1.5, (v / total) * (ACT_H - 6))
                    y -= h
                    rects.push(<rect key={s} x={b * bw + 0.5} y={y} width={Math.max(1, bw - 1)} height={h} fill={ORIGIN_META[STACK[s]].color} />)
                  }
                }
                if (bins.del[b]) rects.push(<rect key="d" x={b * bw + 0.5} y={ACT_H + 2} width={Math.max(1, bw - 1)} height={3} className="fill-slate-300 dark:fill-slate-600" />)
                return rects.length ? <g key={b}>{rects}</g> : null
              })}
            <line x1={0} x2={width} y1={ACT_H + 0.5} y2={ACT_H + 0.5} className="stroke-slate-200 dark:stroke-slate-700" />
          </svg>
        </div>

        {/* insertions: mouse shortcuts to the rows in the side panel */}
        <div className={lane} aria-hidden>
          {index.insertions.map((ins) => {
            const h = 6 + Math.round(Math.sqrt(ins.nonSpace / maxIns) * 12)
            const isPicked = picked?.seq === ins.seq
            return (
              <button
                key={ins.seq}
                type="button"
                tabIndex={-1}
                onClick={() => onPickInsertion(ins)}
                title={`${insertionLabel(ins, viewer)}: ${plural(ins.nonSpace, 'character')}, ${multiDay ? when(ins.ts) : clock(ins.ts)}${ins.notes.some((x) => x.kind !== 'skipped' && noteBy(x) === 'student') ? ' · has a note' : ins.notes.some((x) => noteBy(x) === 'workspace') ? ' · noted by the workspace' : ''}`}
                className="group absolute bottom-0 flex h-6 w-5 -translate-x-1/2 items-end justify-center"
                style={{ left: px(xs[ins.idx]) }}
              >
                <span
                  className={`block w-[7px] rounded-[2px] group-hover:ring-2 group-hover:ring-slate-400 ${isPicked ? 'ring-2 ring-slate-900 ring-offset-1 dark:ring-white dark:ring-offset-slate-900' : ''}`}
                  style={{ height: h, ...(ins.kind === 'unknown' ? { backgroundImage: `repeating-linear-gradient(135deg, ${ORIGIN_META.unknown.color} 0 2px, #e5e7eb 2px 4px)` } : { backgroundColor: ORIGIN_META[ins.kind].color }) }}
                />
              </button>
            )
          })}
        </div>

        {/* runs */}
        <div className="relative h-5" aria-hidden>
          {index.runs.map((r) => {
            const tone = runTone(r, index.visibleTests)
            return (
              <button
                key={r.runId}
                type="button"
                tabIndex={-1}
                onClick={() => onPickRun(r)}
                title={`Run at ${multiDay ? when(r.ts) : clock(r.ts)}: ${tone.label}`}
                className="absolute top-0 flex h-5 w-5 -translate-x-1/2 items-center justify-center rounded hover:bg-slate-100 dark:hover:bg-slate-800"
                style={{ left: px(xs[r.end?.idx ?? r.idx]) }}
              >
                <RunGlyph shape={tone.shape} />
              </button>
            )
          })}
        </div>

        {/* hover readout and playhead */}
        {hoverX !== null && hoverEv && !dragging && (
          <div className="pointer-events-none absolute -top-5 z-20 -translate-x-1/2 whitespace-nowrap rounded bg-slate-900 px-1.5 py-0.5 text-[10.5px] tabular-nums text-white shadow" style={{ left: Math.max(60, Math.min(width - 60, hoverX)) }}>
            {multiDay ? when(hoverEv.ts) : clock(hoverEv.ts)} · event {num(hoverPos!)}
          </div>
        )}
        <div className="pointer-events-none absolute -top-1 bottom-0 z-10 w-0.5 -translate-x-1/2 rounded bg-slate-900 dark:bg-white" style={{ left: headX }}>
          <div className="absolute -top-1 left-1/2 h-2 w-2 -translate-x-1/2 rounded-full bg-slate-900 dark:bg-white" />
        </div>
      </div>

      {/* key */}
      <ul className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-slate-500 dark:text-slate-400" aria-label="Timeline key">
        <li className="inline-flex items-center gap-1.5"><span className="flex h-2.5 w-3 flex-col overflow-hidden rounded-sm" aria-hidden><span className="flex-1 bg-[#ea580c]" /><span className="flex-[2] bg-[#2563eb]" /></span>Files changed (colour: origin of what was added)</li>
        <li className="inline-flex items-center gap-1.5"><span className="h-2.5 w-4 rounded-sm bg-slate-100 ring-1 ring-inset ring-slate-200 dark:bg-slate-800 dark:ring-slate-700" aria-hidden />Window not in focus</li>
        <li className="inline-flex items-center gap-1.5"><span className="h-3 border-l border-dashed border-slate-400" aria-hidden />Pause of 2 to 30 min, drawn short</li>
        {index.sittings.length > 1 && <li className="inline-flex items-center gap-1.5"><span className="h-3 w-[3px] rounded-sm bg-slate-300" aria-hidden />New sitting</li>}
        {index.insertions.length > 0 && <li className="inline-flex items-center gap-1.5"><span className="h-3 w-[7px] rounded-[2px] bg-slate-400" aria-hidden />Insertion, taller when longer</li>}
        {index.runs.length > 0 && (
          <li className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
            Runs:
            <span className="inline-flex items-center gap-1 whitespace-nowrap"><RunGlyph shape="ok" /> no error</span>
            <span className="inline-flex items-center gap-1 whitespace-nowrap"><RunGlyph shape="error" /> error</span>
            <span className="inline-flex items-center gap-1 whitespace-nowrap"><RunGlyph shape="tests-pass" /> every test ran and passed</span>
            <span className="inline-flex items-center gap-1 whitespace-nowrap"><RunGlyph shape="tests-fail" /> some tests did not pass</span>
            <span className="inline-flex items-center gap-1 whitespace-nowrap"><RunGlyph shape="other" /> stopped, or no result</span>
          </li>
        )}
      </ul>
    </div>
  )
}
