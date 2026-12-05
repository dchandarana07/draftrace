/**
 * Time Flow — watch the document get written, with live category coloring.
 *
 * Embedded inside the instructor detail page (no separate route — one less
 * jump for the instructor). The replayed document is painted at every playhead
 * position by the same running-origin engine that powers Type Flow, advanced
 * incrementally (cheap forward ticks; backward seeks reset + re-run).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useEditor, EditorContent } from '@tiptap/react'
import {
  Play,
  Pause,
  SkipBack,
  SkipForward,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Clipboard,
  Clock,
  Scissors,
  Flag,
} from '../ui/icons'
import type { api } from '../lib/api'
import { Scrubber } from './Scrubber'
import { PromptLane, ReplayAskAiStrip, questionAnchors, useInteractionAlignment } from './InteractionTimeline'
import { extensions } from '../editor/extensions'
import { computeDocAt } from '../lib/replay'
import { ProvenancePainter } from '../lib/provenance'
import {
  ProvenanceHighlight,
  buildCategoryDecorations,
  provenanceKey,
} from '../editor/extensions/ProvenanceHighlight'
import { refineSpans } from '../lib/categories'
import { detectChapters, currentChapter, type Chapter } from '../lib/chapters'
import type { PasteOutcome } from './reportEvidence'
import { fmtDuration } from '../lib/aggregate'
import { isSetAsideMarker } from '../lib/sessionMetrics'
import { usePrefsStore } from '../store/prefs'
import '../editor/styles.css'
import { clockSeconds } from '../lib/dateFormat'

type Detail = Awaited<ReturnType<typeof api.instructorSessionDetail>>
type Speed = 0.5 | 1 | 4 | 16 | 64
type SpeedMode = Speed | 'auto'

const SPEEDS: Speed[] = [0.5, 1, 4, 16, 64]
const AUTO_FAST: Speed = 16
const AUTO_SLOW: Speed = 1
/** An event worth watching at real speed: any paste/AI insert, or a real deletion. */
function isInteresting(e: { source: string; delta: number } | undefined): boolean {
  if (!e) return false
  return e.source === 'paste' || e.source === 'drop' || e.source === 'ai' || e.delta <= -15
}

/** With seconds on purpose: the replay steps through events in order, and
 *  its position is read to the second (src/lib/dateFormat.ts clockSeconds). */
function fmtClock(ts: number): string {
  return clockSeconds(ts)
}

type Rect = { top: number; left: number; width: number; height: number }

export function TimeFlowView({ detail, seekTs, seekRequest, pasteOutcomes }: {
  detail: Detail
  seekTs?: number
  seekRequest?: number
  /** What became of each paste event (reportEvidence.pasteOutcomes). */
  pasteOutcomes?: Map<number, PasteOutcome>
}) {
  const [currentIdx, setCurrentIdx] = useState(detail.events.length - 1)
  const [isPlaying, setIsPlaying] = useState(false)
  // 'auto' = adaptive: race through plain typing, drop to real time around
  // pastes/deletions/AI inserts — those are what the instructor came to watch.
  const prefSpeed = usePrefsStore.getState().prefs.replaySpeed
  const [speed, setSpeed] = useState<SpeedMode>(
    prefSpeed === 'auto' || typeof prefSpeed === 'number' ? (prefSpeed as SpeedMode) : 'auto',
  )
  const [skipIdle, setSkipIdle] = useState(true)
  const [caret, setCaret] = useState<{ top: number; left: number; height: number } | null>(null)
  const [pasteRect, setPasteRect] = useState<Rect | null>(null)
  // Deletions used to be invisible in replay (text just vanished between
  // frames) — this pill marks the spot and size of what was removed.
  const [delFlash, setDelFlash] = useState<{ top: number; left: number; label: string } | null>(null)
  const delFadeTimer = useRef<number | null>(null)

  const speedRef = useRef<SpeedMode>(speed)
  const skipIdleRef = useRef(skipIdle)
  const isPlayingRef = useRef(isPlaying)
  useEffect(() => {
    speedRef.current = speed
  }, [speed])
  useEffect(() => {
    skipIdleRef.current = skipIdle
  }, [skipIdle])
  useEffect(() => {
    isPlayingRef.current = isPlaying
  }, [isPlaying])
  const timerRef = useRef<number | null>(null)
  // Ask AI questions placed on this edit log (display only; events untouched).
  const interaction = useInteractionAlignment(detail.events, detail.chatMessages)
  const anchors = useMemo(() => questionAnchors(interaction), [interaction])
  const mainRef = useRef<HTMLElement>(null)
  const paperRef = useRef<HTMLDivElement>(null)
  const pasteFadeTimer = useRef<number | null>(null)

  const editor = useEditor({
    extensions: [...extensions, ProvenanceHighlight],
    editable: false,
    content: { type: 'doc', content: [{ type: 'paragraph' }] },
    editorProps: { attributes: { class: 'ProseMirror' } },
  })

  // The incremental live-color engine (one instance per session load).
  const painter = useMemo(() => {
    if (!editor) return null
    return new ProvenancePainter(editor.schema, detail.snapshots, detail.events)
  }, [editor, detail])

  // Reconstruct doc + colors + cursor/paste range whenever the index changes.
  useEffect(() => {
    if (!editor || !painter) return
    painter.seek(currentIdx)
    const { cursorPos, lastPasteRange } = computeDocAt(
      editor.schema,
      detail.snapshots,
      detail.events,
      currentIdx,
    )
    editor.commands.setContent(painter.doc.toJSON() as never, false)

    const raf = requestAnimationFrame(() => {
      // Live category coloring at this playhead position.
      const decos = buildCategoryDecorations(
        editor.state.doc,
        refineSpans(painter.spans(), painter.live, detail.sources),
        detail.sources,
      )
      editor.view.dispatch(editor.state.tr.setMeta(provenanceKey, decos))

      const paperEl = paperRef.current
      const mainEl = mainRef.current
      if (!paperEl || !mainEl) return
      const paperRect = paperEl.getBoundingClientRect()

      // ---- Caret position ----
      if (cursorPos != null && editor.view) {
        try {
          const docSize = editor.state.doc.content.size
          const safePos = Math.max(0, Math.min(docSize, cursorPos))
          const coords = editor.view.coordsAtPos(safePos)
          setCaret({
            top: coords.top - paperRect.top,
            left: coords.left - paperRect.left,
            height: Math.max(16, coords.bottom - coords.top),
          })
          const cur = currentIdx >= 0 ? detail.events[currentIdx] : null
          if (cur && cur.delta < -2) {
            setDelFlash({
              top: coords.top - paperRect.top - 22,
              left: coords.left - paperRect.left,
              label: `− ${Math.abs(cur.delta).toLocaleString()} ch`,
            })
            if (delFadeTimer.current != null) window.clearTimeout(delFadeTimer.current)
            delFadeTimer.current = window.setTimeout(() => setDelFlash(null), 1200)
          }
          const mainRect = mainEl.getBoundingClientRect()
          const visibleTop = mainRect.top + 64
          const visibleBottom = mainRect.bottom - 80
          if (coords.bottom > visibleBottom || coords.top < visibleTop) {
            const desired =
              mainEl.scrollTop + (coords.top - mainRect.top) - mainRect.height / 2 + 24
            mainEl.scrollTo({
              top: Math.max(0, desired),
              behavior: isPlayingRef.current ? 'auto' : 'smooth',
            })
          }
        } catch {
          setCaret(null)
        }
      } else {
        setCaret(null)
        mainEl.scrollTo({ top: 0, behavior: 'auto' })
      }

      // ---- Paste flash ----
      if (lastPasteRange && editor.view) {
        try {
          const docSize = editor.state.doc.content.size
          const from = Math.max(0, Math.min(docSize, lastPasteRange.from))
          const to = Math.max(from, Math.min(docSize, lastPasteRange.to))
          const a = editor.view.coordsAtPos(from)
          const b = editor.view.coordsAtPos(to)
          const top = Math.min(a.top, b.top) - paperRect.top - 2
          const bottom = Math.max(a.bottom, b.bottom) - paperRect.top + 2
          const left = paperRect.width > 0 ? 24 : a.left - paperRect.left
          const width = paperRect.width - 48
          setPasteRect({
            top,
            left,
            width: width > 0 ? width : 200,
            height: Math.max(20, bottom - top),
          })
          if (pasteFadeTimer.current != null) window.clearTimeout(pasteFadeTimer.current)
          pasteFadeTimer.current = window.setTimeout(() => setPasteRect(null), 1300)
        } catch {
          setPasteRect(null)
        }
      }
    })
    return () => cancelAnimationFrame(raf)
  }, [editor, painter, detail, currentIdx])

  useEffect(
    () => () => {
      if (pasteFadeTimer.current != null) window.clearTimeout(pasteFadeTimer.current)
      if (delFadeTimer.current != null) window.clearTimeout(delFadeTimer.current)
      if (timerRef.current != null) window.clearTimeout(timerRef.current)
    },
    [],
  )

  const stopPlayback = useCallback(() => {
    isPlayingRef.current = false
    if (timerRef.current != null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
    setIsPlaying(false)
  }, [])

  useEffect(() => {
    if (seekTs == null || !Number.isFinite(seekTs)) return
    stopPlayback()
    const index = detail.events.findIndex(event => event.ts >= seekTs)
    setCurrentIdx(index < 0 ? detail.events.length - 1 : Math.max(-1, index - 1))
  }, [detail, seekTs, seekRequest, stopPlayback])

  const scheduleTick = useCallback(
    (fromIdx: number) => {
      if (!isPlayingRef.current) return
      const nextIdx = fromIdx + 1
      if (nextIdx >= detail.events.length) {
        isPlayingRef.current = false
        setIsPlaying(false)
        return
      }
      const next = detail.events[nextIdx]
      const prevTs = fromIdx >= 0 ? detail.events[fromIdx].ts : next.ts
      let multiplier: number
      if (speedRef.current === 'auto') {
        // Slow down approaching, during, and just after an interesting event —
        // the viewer needs a beat to see what changed.
        const windowHot =
          isInteresting(detail.events[nextIdx]) ||
          isInteresting(detail.events[nextIdx + 1]) ||
          isInteresting(detail.events[nextIdx + 2]) ||
          isInteresting(detail.events[fromIdx >= 0 ? fromIdx : 0]) ||
          // ...and just after an Ask AI question, so the context line registers.
          anchors.has(nextIdx)
        multiplier = windowHot ? AUTO_SLOW : AUTO_FAST
      } else {
        multiplier = speedRef.current
      }
      let delay = (next.ts - prevTs) / multiplier
      if (skipIdleRef.current && delay > 500) delay = 500
      delay = Math.max(20, Math.min(2500, delay))
      // Hold on the interesting event itself so it registers visually.
      if (speedRef.current === 'auto' && isInteresting(detail.events[nextIdx])) {
        delay = Math.max(delay, 650)
      }
      timerRef.current = window.setTimeout(() => {
        if (!isPlayingRef.current) return
        setCurrentIdx(nextIdx)
        scheduleTick(nextIdx)
      }, delay)
    },
    [detail, anchors],
  )

  const play = useCallback(() => {
    if (timerRef.current != null) window.clearTimeout(timerRef.current)
    isPlayingRef.current = true
    if (currentIdx >= detail.events.length - 1) {
      setCurrentIdx(-1)
      setIsPlaying(true)
      timerRef.current = window.setTimeout(() => scheduleTick(-1), 0)
      return
    }
    setIsPlaying(true)
    timerRef.current = window.setTimeout(() => scheduleTick(currentIdx), 0)
  }, [detail, currentIdx, scheduleTick])

  const pause = useCallback(() => stopPlayback(), [stopPlayback])
  const jumpToStart = useCallback(() => {
    stopPlayback()
    setCurrentIdx(-1)
  }, [stopPlayback])
  const jumpToEnd = useCallback(() => {
    stopPlayback()
    setCurrentIdx(detail.events.length - 1)
  }, [detail, stopPlayback])
  const stepBack = useCallback(() => {
    stopPlayback()
    setCurrentIdx((i) => Math.max(-1, i - 1))
  }, [stopPlayback])
  const stepForward = useCallback(() => {
    stopPlayback()
    setCurrentIdx((i) => Math.min(detail.events.length - 1, i + 1))
  }, [detail, stopPlayback])

  // A paste chapter for text already in the document (a move) says so: it
  // keeps its earlier origin and is not counted as pasted.
  const chapters: Chapter[] = useMemo(
    () => detectChapters(detail.events).map((c) => {
      if (c.type !== 'paste') return c
      const outcome = pasteOutcomes?.get(detail.events[c.idx]?.id ?? -1)
      if (outcome === 'own') return { ...c, label: `Moved or re-pasted ${c.mag} chars` }
      if (outcome === 'deleted') return { ...c, label: `${c.label}, later deleted` }
      return c
    }),
    [detail, pasteOutcomes],
  )
  const curChapterIdx = useMemo(() => currentChapter(chapters, currentIdx), [chapters, currentIdx])

  const jumpToChapter = useCallback(
    (ci: number) => {
      const c = chapters[ci]
      if (!c) return
      stopPlayback()
      setCurrentIdx(c.idx)
    },
    [chapters, stopPlayback],
  )
  const prevChapter = useCallback(() => {
    const cur = chapters[curChapterIdx]
    if (cur && currentIdx > cur.idx) jumpToChapter(curChapterIdx)
    else jumpToChapter(Math.max(0, curChapterIdx - 1))
  }, [chapters, curChapterIdx, currentIdx, jumpToChapter])
  const nextChapter = useCallback(
    () => jumpToChapter(Math.min(chapters.length - 1, curChapterIdx + 1)),
    [chapters.length, curChapterIdx, jumpToChapter],
  )

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement) return
      // Space on a focused button (a question marker, "Show question") must
      // press that button, not toggle playback.
      if (e.key === ' ' && e.target instanceof HTMLElement && e.target.closest('button, summary, a')) return
      if (e.key === ' ') {
        e.preventDefault()
        if (isPlayingRef.current) pause()
        else play()
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault()
        stepBack()
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        stepForward()
      } else if (e.key === 'Home') {
        e.preventDefault()
        jumpToStart()
      } else if (e.key === 'End') {
        e.preventDefault()
        jumpToEnd()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [play, pause, stepBack, stepForward, jumpToStart, jumpToEnd])

  const currentEvent = currentIdx >= 0 ? detail.events[currentIdx] : null
  const elapsedFromStart = currentEvent ? currentEvent.ts - detail.events[0].ts : 0

  return (
    <section className="flex h-[calc(100vh-170px)] min-h-[480px] flex-col overflow-hidden rounded-lg border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
      <main ref={mainRef} className="flex-1 overflow-y-auto overscroll-contain px-6 py-6">
        <div ref={paperRef} className="editor-paper editor-paper--fit relative mx-auto">
          <EditorContent editor={editor} />
          {pasteRect && (
            <div
              className="replay-paste-flash pointer-events-none absolute z-20"
              style={{
                top: pasteRect.top,
                left: pasteRect.left,
                width: pasteRect.width,
                height: pasteRect.height,
              }}
            />
          )}
          {caret && (
            <div
              className="replay-caret pointer-events-none absolute z-30 w-[2px] rounded-sm bg-violet-500"
              style={{ top: caret.top, left: caret.left, height: caret.height }}
            />
          )}
          {delFlash && (
            <div
              className="card-enter pointer-events-none absolute z-30 rounded-full border border-rose-300 bg-rose-50 px-1.5 py-px text-[10px] font-semibold text-rose-600 shadow-sm dark:border-rose-700 dark:bg-rose-900/70 dark:text-rose-200"
              style={{ top: delFlash.top, left: delFlash.left }}
            >
              {delFlash.label}
            </div>
          )}
        </div>
      </main>

      <footer className="shrink-0 border-t border-slate-200 bg-white/95 px-6 py-3 backdrop-blur dark:border-slate-800 dark:bg-slate-900/95">
        <div className="mx-auto max-w-6xl">
          <div className="mb-2 flex items-center justify-between text-xs tabular-nums text-slate-500 dark:text-slate-400">
            <span>
              {currentEvent ? (
                <>
                  <strong className="font-semibold text-slate-700 dark:text-slate-200">
                    {fmtClock(currentEvent.ts)}
                  </strong>{' '}
                  · {fmtDuration(elapsedFromStart)} in · event #{currentIdx + 1}
                </>
              ) : (
                'Before first event'
              )}
            </span>
            <span>
              {currentEvent && (
                <>
                  <SourceChip source={currentEvent.source} />{' '}
                  <span className="ml-1.5">
                    {currentEvent.delta > 0 ? `+${currentEvent.delta}` : currentEvent.delta} chars
                  </span>
                </>
              )}
            </span>
          </div>

          <ReplayAskAiStrip alignment={interaction} events={detail.events} currentIdx={currentIdx} />

          {chapters.length > 1 && (
            <div className="mb-2 flex gap-1.5 overflow-x-auto pb-1">
              {chapters.map((c, i) => {
                // Questions asked in the pause this chapter resumes from.
                const asked = c.type !== 'start' && c.type !== 'resume' ? 0 : interaction.turns.filter((t) => t.role === 'user' && t.afterIdx === c.idx - 1).length
                return (
                <button
                  key={`${c.idx}-${i}`}
                  type="button"
                  onClick={() => jumpToChapter(i)}
                  title={[c.label, c.detail, asked ? `asked Ask AI ${asked}×` : ''].filter(Boolean).join(' · ')}
                  className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] transition ${
                    i === curChapterIdx
                      ? 'border-violet-300 bg-violet-50 text-violet-700 dark:border-violet-700 dark:bg-violet-900/30 dark:text-violet-200'
                      : 'border-slate-200 bg-white text-slate-600 hover:border-violet-200 hover:bg-violet-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300'
                  }`}
                >
                  <ChapterIcon type={c.type} />
                  {c.label}
                  {c.detail && (
                    <span className="font-semibold text-rose-600 dark:text-rose-300">
                      {c.detail}
                    </span>
                  )}
                  {asked > 0 && (
                    <span className="font-medium text-yellow-700 dark:text-yellow-300">· asked AI {asked}×</span>
                  )}
                </button>
                )
              })}
            </div>
          )}

          <Scrubber
            events={detail.events}
            idx={currentIdx}
            chapters={chapters}
            sources={detail.sources}
            pasteOutcomes={pasteOutcomes}
            onChange={(i) => {
              stopPlayback()
              setCurrentIdx(i)
            }}
          />
          <PromptLane
            alignment={interaction}
            total={detail.events.length}
            currentIdx={currentIdx}
            onSeek={(i) => {
              stopPlayback()
              setCurrentIdx(i)
            }}
          />

          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1">
              <CtrlBtn title="Jump to start (Home)" onClick={jumpToStart}>
                <SkipBack size={14} />
              </CtrlBtn>
              <CtrlBtn title="Step back (←)" onClick={stepBack}>
                <ChevronLeft size={14} />
              </CtrlBtn>
              <button
                type="button"
                onClick={isPlaying ? pause : play}
                title={isPlaying ? 'Pause (Space)' : 'Play (Space)'}
                className="inline-flex h-8 w-8 items-center justify-center rounded-md bg-violet-600 text-white hover:bg-violet-700"
              >
                {isPlaying ? (
                  <Pause size={14} fill="currentColor" />
                ) : (
                  <Play size={14} fill="currentColor" />
                )}
              </button>
              <CtrlBtn title="Step forward (→)" onClick={stepForward}>
                <ChevronRight size={14} />
              </CtrlBtn>
              <CtrlBtn title="Jump to end (End)" onClick={jumpToEnd}>
                <SkipForward size={14} />
              </CtrlBtn>
            </div>

            <div className="flex items-center gap-3">
              <label className="flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300">
                <span>Speed</span>
                <select
                  value={String(speed)}
                  onChange={(e) => {
                    const v = e.target.value === 'auto' ? 'auto' : (Number(e.target.value) as Speed)
                    setSpeed(v)
                    usePrefsStore.getState().set('replaySpeed', v)
                  }}
                  title="Auto races through plain typing and slows to real time around pastes, deletions and AI inserts"
                  className="rounded-md border border-slate-200 bg-white px-1.5 py-0.5 text-xs dark:border-slate-700 dark:bg-slate-800"
                >
                  <option value="auto">Auto</option>
                  {SPEEDS.map((s) => (
                    <option key={s} value={String(s)}>
                      {s}×
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300">
                <input
                  type="checkbox"
                  checked={skipIdle}
                  onChange={(e) => setSkipIdle(e.target.checked)}
                  className="h-3 w-3"
                />
                Skip idle
              </label>
              {chapters.length > 1 && (
                <div className="flex items-center gap-0.5 rounded-md border border-slate-200 bg-white px-1 py-0.5 dark:border-slate-700 dark:bg-slate-900">
                  <button
                    type="button"
                    onClick={prevChapter}
                    title="Previous chapter"
                    className="inline-flex h-6 w-6 items-center justify-center rounded text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-700"
                  >
                    <ChevronsLeft size={13} />
                  </button>
                  <span className="px-1 text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
                    Ch {Math.max(0, curChapterIdx) + 1}/{chapters.length}
                  </span>
                  <button
                    type="button"
                    onClick={nextChapter}
                    title="Next chapter"
                    className="inline-flex h-6 w-6 items-center justify-center rounded text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-700"
                  >
                    <ChevronsRight size={13} />
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      </footer>
    </section>
  )
}

function CtrlBtn({
  title,
  onClick,
  children,
}: {
  title: string
  onClick: () => void
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      title={title}
      onClick={onClick}
      className="inline-flex h-8 w-8 items-center justify-center rounded-md text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-700"
    >
      {children}
    </button>
  )
}

function ChapterIcon({ type }: { type: Chapter['type'] }) {
  if (type === 'paste') return <Clipboard size={10} />
  if (type === 'delete') return <Scissors size={10} />
  if (type === 'resume') return <Clock size={10} />
  return <Flag size={10} />
}

function SourceChip({ source }: { source: string }) {
  const colorClass =
    source === 'paste' || source === 'drop'
      ? 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300'
      : source === 'ai'
        ? 'bg-yellow-100 text-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-300'
        : source === 'history'
          ? 'bg-slate-200 text-slate-600 dark:bg-slate-700 dark:text-slate-300'
          : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
  return (
    <span className={`rounded-sm px-1.5 py-0.5 text-[10px] font-semibold uppercase ${colorClass}`}>
      {isSetAsideMarker({ source }) ? 'not uploaded' : source}
    </span>
  )
}
