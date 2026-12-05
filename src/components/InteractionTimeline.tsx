/**
 * The Ask AI conversation on the writing timeline (instructor report).
 *
 *  - AskAiPanel        the side panel's Ask AI section: each insert with the
 *                      answer it came from, and the transcript placed on the
 *                      writing record (time since the first edit, "Show in
 *                      replay", which inserts each answer produced).
 *  - ActivityTimeline  the edit-burst table (paper Fig. 4) with the
 *                      student's Ask AI questions interleaved where they
 *                      were asked.
 *  - PromptLane        Ask AI question markers under the replay scrubber.
 *  - ReplayAskAiStrip  "what had the student asked by this point" in replay.
 *
 * Everything is derived from data the report already has (see
 * src/lib/interactionAlign.ts). Instructor-only; nothing here is shown to
 * students. The insert-to-answer link is matched by text, and the wording
 * says so: an unmatched insert is context, never a finding.
 *
 * Question text: the same instructor already sees the full transcript, so
 * timeline rows and marker tooltips carry a short preview (about 60
 * characters) to make them readable; full question and answer text in the
 * replay appears only on request.
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  Check,
  Clipboard,
  CloudOff,
  History,
  MessageCircle,
  MousePointer,
  Pencil,
  Sparkles,
  type LucideIcon,
} from '../ui/icons'
import type { ServerEvent } from '../lib/api'
import { aggregateEvents, fmtDuration, type EventBurst } from '../lib/aggregate'
import { isSetAsideMarker } from '../lib/sessionMetrics'
import { clockSeconds } from '../lib/dateFormat'
import {
  alignInteraction,
  describeOffset,
  fmtElapsed,
  preview,
  questionsUpTo,
  type AlignableMessage,
  type AlignedTurn,
  type InteractionAlignment,
} from '../lib/interactionAlign'

/** Offsets smaller than this are within the placement error; not worth a note. */
const NOTEWORTHY_OFFSET_MS = 5_000

export function useInteractionAlignment(events: ServerEvent[], chatMessages: readonly AlignableMessage[] | undefined): InteractionAlignment {
  return useMemo(() => alignInteraction(events, chatMessages ?? []), [events, chatMessages])
}

/** With seconds on purpose: this panel orders questions, answers and inserts
 *  that are often seconds apart (src/lib/dateFormat.ts clockSeconds). */
function clockTime(ts: number): string {
  return clockSeconds(ts)
}

/** Visible one-line explanation of how chat times were placed. */
export function clockNote(a: InteractionAlignment): string {
  if (a.clock.basis === 'server') {
    return 'Chat times are server times. This recording has no usable receive times, so chat may be off from the writing timeline by however much the student’s device clock was wrong.'
  }
  // No measured bound is claimed: the estimate is usually within a few
  // seconds, and turns where the receive times disagree are marked instead.
  const caveat = a.turns.some((t) => t.clockUncertainMs != null)
    ? ' Some turns are marked as uncertain: the receive times near them disagree (the device clock may have changed, or uploads were delayed), so those can be further off.'
    : ''
  if (Math.abs(a.clock.offsetMs) >= NOTEWORTHY_OFFSET_MS) {
    return `The student’s device clock was about ${describeOffset(a.clock.offsetMs)} the server. Chat times are shifted onto the device clock so they line up with the writing record, usually to within a few seconds.${caveat}`
  }
  return `Chat times are lined up with the writing record using the server’s receive times, usually to within a few seconds.${caveat}`
}

/** "placement uncertain by up to about 1m 0s", for a turn marked uncertain. */
export function uncertaintyNote(t: Pick<AlignedTurn, 'clockUncertainMs'>): string | null {
  if (t.clockUncertainMs == null) return null
  return `placement uncertain by up to about ${fmtDuration(Math.max(1000, Math.round(t.clockUncertainMs / 1000) * 1000))}`
}

function turnTitle(t: AlignedTurn): string {
  const unsure = uncertaintyNote(t)
  const base = t.basis === 'server'
    ? `Server time ${clockTime(t.serverMs)} (not corrected for the device clock)`
    : `Server time ${clockTime(t.serverMs)} · on the writing record’s clock ${clockTime(t.alignedMs)}`
  return unsure ? `${base} · ${unsure} (receive times nearby disagree)` : base
}

/** How much of an insert's text the student's own question holds, for the
 *  echo notes: null when (nearly) all of it, else a percentage (never 0). The
 *  echo rule also fires on one long verbatim run in a longer text, so the
 *  share can be small and the note must not say "this text". */
export function echoPart(share: number | undefined): number | null {
  if (share == null || share >= 0.9) return null
  return Math.min(89, Math.max(1, Math.round(share * 100)))
}

/** The note on an Ask AI insert whose text also appears in the student's own
 *  earlier question. Says only where else the text appears, and how much of
 *  it. Context, not a finding. */
function echoNote(questionNo: number, share: number | undefined): string {
  const part = echoPart(share)
  const what = part == null ? 'This text also appears' : `Part of this text (about ${part}%) also appears`
  return `${what} in the student’s own question #${questionNo}. The insert is still counted as Ask AI; this note does not change the report’s categories.`
}

function PanelLabel({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-2 px-3 pt-2.5">
      <span className="h-3.5 w-1 shrink-0 rounded-full bg-yellow-400 dark:bg-yellow-500" />
      <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-700 dark:text-slate-300">{children}</p>
    </div>
  )
}

const linkBtn =
  'rounded font-medium text-indigo-700 underline-offset-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 dark:text-indigo-300'

// ── Side panel: inserts + transcript ────────────────────────────────────────

export function AskAiPanel({
  events,
  chatMessages,
  alignment,
  selectedTs,
  onRevealPaste,
  onInspect,
  defaultTranscriptOpen = false,
  levelLabel,
  levelNote,
}: {
  events: ServerEvent[]
  chatMessages: readonly AlignableMessage[]
  alignment: InteractionAlignment
  selectedTs: number | null
  onRevealPaste: (ts: number) => void
  /** Open the replay at this device-clock time (Time Flow). */
  onInspect?: (ts: number) => void
  defaultTranscriptOpen?: boolean
  /** The Ask AI level this attempt ran under (askAiReport in lib/aiLevel). */
  levelLabel?: string
  levelNote?: string
}) {
  const aiEvents = useMemo(() => events.filter((e) => e.source === 'ai'), [events])
  const [open, setOpen] = useState(defaultTranscriptOpen)
  const [flashId, setFlashId] = useState<string | null>(null)
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const idPrefix = useId()
  const turnDomId = (id: string) => `${idPrefix}-turn-${id}`
  useEffect(() => () => {
    if (flashTimer.current) clearTimeout(flashTimer.current)
  }, [])
  if (aiEvents.length === 0 && chatMessages.length === 0) return null

  const firstTs = events[0]?.ts
  const eventById = new Map(events.map((e) => [e.id, e]))
  const elapsedOf = (ts: number) => (firstTs == null ? '—' : fmtElapsed(ts - firstTs))

  const showTurn = (id: string) => {
    setOpen(true)
    setFlashId(id)
    if (flashTimer.current) clearTimeout(flashTimer.current)
    flashTimer.current = setTimeout(() => setFlashId(null), 1800)
    requestAnimationFrame(() => {
      const el = document.getElementById(turnDomId(id))
      el?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
      el?.focus({ preventScroll: true })
    })
  }

  return (
    <div className="border-t border-slate-100 dark:border-slate-800">
      <PanelLabel>
        Ask AI{levelLabel ? ` · ${levelLabel}` : ''}{aiEvents.length > 0 ? ` · ${aiEvents.length} insert${aiEvents.length === 1 ? '' : 's'}` : ''}
        {alignment.questions > 0 ? ` · ${alignment.questions} question${alignment.questions === 1 ? '' : 's'}` : ''}
      </PanelLabel>
      {levelNote && (
        <p className="px-3 pb-1 text-[11px] leading-snug text-slate-500 dark:text-slate-400">{levelNote}</p>
      )}
      {aiEvents.map((e) => {
        const link = alignment.links.get(e.id)
        const answer = link?.messageId ? alignment.turnById.get(link.messageId) : undefined
        const spotlit = selectedTs != null && Math.abs(selectedTs - e.ts) < 150
        return (
          <div
            key={e.id}
            data-attr-ts={e.ts}
            className={`mx-3 mt-1.5 rounded-md border border-yellow-200 bg-yellow-50/60 px-2 py-1.5 text-[11px] dark:border-yellow-900/40 dark:bg-yellow-900/10 ${
              spotlit ? 'ring-1 ring-inset ring-indigo-300 dark:ring-indigo-700' : ''
            }`}
          >
            <button
              type="button"
              onClick={() => onRevealPaste(e.ts)}
              title="Highlight this Ask AI text in the document"
              className="flex w-full items-center gap-1.5 rounded text-left font-medium text-yellow-800 hover:text-indigo-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 dark:text-yellow-200 dark:hover:text-indigo-300"
            >
              <Sparkles size={11} aria-hidden />
              Inserted from Ask AI · {clockTime(e.ts)}
              <span className="font-normal text-slate-500 dark:text-slate-400">· +{e.pastedTextLen ?? e.delta} chars</span>
            </button>
            {answer ? (
              <p className="mt-1 leading-snug text-slate-600 dark:text-slate-300">
                Matches the answer{answer.promptNo != null ? ` to question #${answer.promptNo}` : ''} ({fmtElapsed(answer.elapsedMs)}).{' '}
                <button type="button" className={linkBtn} onClick={() => showTurn(answer.id)}>
                  View in transcript
                </button>
                {link?.echoesQuestion != null && (
                  <span className="block text-slate-500 dark:text-slate-400">{echoNote(link.echoesQuestion, link.echoShare)}</span>
                )}
                {link && link.candidates > 1 && (
                  <span className="block text-slate-500 dark:text-slate-400">
                    The same text is in {link.candidates} answers;{' '}
                    {alignment.clock.basis === 'server'
                      ? 'this is the earliest one (receipt times are not available to order them).'
                      : 'this is the latest one saved before the insert.'}
                  </span>
                )}
              </p>
            ) : link && link.laterMatches > 0 ? (
              <p className="mt-1 leading-snug text-slate-600 dark:text-slate-300">
                Not matched to a saved answer: the only {link.laterMatches === 1 ? 'answer' : 'answers'} containing this
                text {link.laterMatches === 1 ? 'was' : 'were'} saved after this insert reached the server, so{' '}
                {link.laterMatches === 1 ? 'it cannot be' : 'none can be'} its source. This does not change the report’s
                categories.
              </p>
            ) : (
              <p className="mt-1 leading-snug text-slate-600 dark:text-slate-300">
                Not matched to a saved answer: no saved answer contains this text. Formatting can change when text is
                pasted. This does not change the report’s categories.
              </p>
            )}
          </div>
        )
      })}
      {chatMessages.length > 0 && (
        <details
          className="mt-1"
          open={open}
          onToggle={(ev) => setOpen((ev.currentTarget as HTMLDetailsElement).open)}
        >
          <summary className="cursor-pointer rounded px-3 py-2 text-[11px] font-semibold uppercase tracking-wider text-slate-500 hover:text-slate-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 dark:text-slate-400 dark:hover:text-slate-200">
            Transcript · {chatMessages.length} message{chatMessages.length === 1 ? '' : 's'}
          </summary>
          <p className="px-3 pb-2 text-[11px] leading-snug text-slate-500 dark:text-slate-400">{clockNote(alignment)}</p>
          <ul className="max-h-80 space-y-2 overflow-y-auto px-3 pb-3">
            {alignment.turns.map((t) => (
              <li
                key={t.id}
                id={turnDomId(t.id)}
                tabIndex={-1}
                data-chat-id={t.id}
                className={`rounded-md px-2.5 py-1.5 text-[11px] leading-snug outline-none transition-shadow ${
                  t.role === 'user'
                    ? 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200'
                    : 'border border-yellow-200 bg-yellow-50/60 text-slate-700 dark:border-yellow-900/40 dark:bg-yellow-900/10 dark:text-slate-200'
                } ${flashId === t.id ? 'ring-2 ring-indigo-400 dark:ring-indigo-500' : ''}`}
              >
                <p className="mb-0.5 flex flex-wrap items-baseline gap-x-1.5 text-[11px] text-slate-500 dark:text-slate-400">
                  <span className="font-semibold uppercase tracking-wide">
                    {t.role === 'user'
                      ? `Student · question #${t.promptNo}`
                      : t.role === 'assistant'
                        ? t.promptNo != null ? `Ask AI · answer to #${t.promptNo}` : 'Ask AI'
                        : 'Note'}
                  </span>
                  <span className="tabular-nums" title={turnTitle(t)}>
                    {fmtElapsed(t.elapsedMs)} · {clockTime(t.alignedMs)}
                  </span>
                  {t.clockUncertainMs != null && (
                    <span className="normal-case text-amber-700 dark:text-amber-300" title={turnTitle(t)}>
                      · {uncertaintyNote(t)}
                    </span>
                  )}
                </p>
                <p className="whitespace-pre-wrap break-words">{t.content}</p>
                {t.role === 'user' && (
                  <p className="mt-1 flex flex-wrap items-center gap-x-2 text-slate-500 dark:text-slate-400">
                    {onInspect && (
                      <button type="button" className={linkBtn} onClick={() => onInspect(t.alignedMs)}>
                        Show in replay
                      </button>
                    )}
                    {t.replyId == null ? (
                      <span>No saved answer.</span>
                    ) : (
                      t.replyAfterMs != null && <span>Answered after {fmtDuration(t.replyAfterMs)}.</span>
                    )}
                  </p>
                )}
                {t.role === 'assistant' && t.insertEventIds.length > 0 && (
                  <ul className="mt-1 space-y-0.5">
                    {t.insertEventIds.map((id) => {
                      const e = eventById.get(id)
                      if (!e) return null
                      return (
                        <li key={id} className="flex flex-wrap items-center gap-x-2 text-yellow-800 dark:text-yellow-200">
                          <span className="inline-flex items-center gap-1 font-medium">
                            <Sparkles size={10} aria-hidden /> Inserted into the document {elapsedOf(e.ts)}
                          </span>
                          <button type="button" className={linkBtn} onClick={() => onRevealPaste(e.ts)}>
                            Show in document
                          </button>
                          {onInspect && (
                            // +1 ms: the replay lands just AFTER the insert, showing the text in place.
                            <button type="button" className={linkBtn} onClick={() => onInspect(e.ts + 1)}>
                              Show in replay
                            </button>
                          )}
                        </li>
                      )
                    })}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}
      <div className="pb-1.5" />
    </div>
  )
}

// ── Activity timeline (edit bursts + Ask AI questions) ──────────────────────

const SOURCE_META: Record<string, { icon: LucideIcon; tone: string }> = {
  input: { icon: Pencil, tone: 'text-slate-600 dark:text-slate-300' },
  paste: { icon: Clipboard, tone: 'text-amber-700 font-semibold dark:text-amber-300' },
  drop: { icon: MousePointer, tone: 'text-amber-700 dark:text-amber-300' },
  ai: { icon: Sparkles, tone: 'text-yellow-700 font-semibold dark:text-yellow-300' },
  history: { icon: History, tone: 'text-slate-500 dark:text-slate-400' },
  format: { icon: Pencil, tone: 'text-slate-500 dark:text-slate-400' },
  // Attention events: context about the window, never a verdict about the work.
  blur: { icon: CloudOff, tone: 'text-slate-500 dark:text-slate-400' },
  focus: { icon: Check, tone: 'text-slate-500 dark:text-slate-400' },
  unknown: { icon: Pencil, tone: 'text-slate-500 dark:text-slate-400' },
}

function fmtDelta(delta: number): { sign: string; tone: string } {
  if (delta > 0) return { sign: `+${delta}`, tone: 'text-emerald-600 dark:text-emerald-400' }
  if (delta < 0) return { sign: `${delta}`, tone: 'text-red-600 dark:text-red-400' }
  return { sign: '0', tone: 'text-slate-400' }
}

function burstLabel(b: EventBurst): string {
  if (b.type === 'paste') return 'Paste'
  if (b.type === 'drop') return 'Drop'
  if (b.type === 'ai') return 'Ask AI insert'
  if (b.type === 'history') return b.count > 1 ? `Undo/redo · ${b.count}×` : 'Undo/redo'
  if (b.type === 'format') return b.count > 1 ? `Formatting · ${b.count}×` : 'Formatting'
  if (b.type === 'input') {
    const dur = b.endTs - b.startTs
    return dur > 0 ? `Typing burst · ${fmtDuration(dur)}` : 'Typing'
  }
  // Attention rows say only what the channel shows (sessionMetrics
  // attentionChannel). Builds before 2026-11-18 recorded the tab hiding and
  // the window losing focus as one unmarked stream.
  if (b.type === 'blur') {
    if (b.attention === 'window') return 'Window lost focus (tab still visible)'
    return b.attention === 'visibility' ? 'Left the tab' : 'Left the tab or window'
  }
  if (b.type === 'focus') {
    if (b.attention === 'window') return 'Window focused again'
    return b.attention === 'visibility' ? 'Back in the tab' : 'Back in the tab or window'
  }
  // A change the student's device could not upload (sessionMetrics
  // isSetAsideMarker): a gap in the recording, not something the student did.
  if (isSetAsideMarker({ source: b.type })) return 'Change not uploaded (recording gap)'
  return b.type
}

export type TimelineRow =
  | { kind: 'burst'; burst: EventBurst }
  | { kind: 'question'; turn: AlignedTurn }
  | { kind: 'answer'; turn: AlignedTurn }

/**
 * The turns worth their own Activity row: every question, plus an answer
 * when it did not arrive in the same pause as its question (the student was
 * already writing again) or follows no question. An answer in the same pause
 * is summarized on its question's row ("answered after 6s").
 */
function timelineTurns(turns: readonly AlignedTurn[], byId: Map<string, AlignedTurn>): AlignedTurn[] {
  return turns.filter((t) => {
    if (t.role === 'user') return true
    if (t.role !== 'assistant') return false
    const q = t.questionId ? byId.get(t.questionId) : undefined
    return !q || q.replyId !== t.id || t.afterIdx > q.afterIdx
  })
}

/**
 * Bursts in edit order with each turn placed after the burst it followed:
 * the last burst that starts at or before the turn's anchor event.
 */
export function interleaveQuestions(bursts: EventBurst[], turns: readonly AlignedTurn[]): TimelineRow[] {
  const byId = new Map(turns.map((t) => [t.id, t]))
  const placed = timelineTurns(turns, byId)
  const row = (t: AlignedTurn): TimelineRow => (t.role === 'user' ? { kind: 'question', turn: t } : { kind: 'answer', turn: t })
  const rows: TimelineRow[] = []
  let q = 0
  for (let i = 0; i < bursts.length; i++) {
    const nextStart = bursts[i + 1]?.startIdx ?? Infinity
    if (i === 0) while (q < placed.length && placed[q].afterIdx < bursts[0].startIdx) rows.push(row(placed[q++]))
    rows.push({ kind: 'burst', burst: bursts[i] })
    while (q < placed.length && placed[q].afterIdx < nextStart) rows.push(row(placed[q++]))
  }
  while (q < placed.length) rows.push(row(placed[q++]))
  return rows
}

export function ActivityTimeline({
  events,
  alignment,
  onInspect,
}: {
  events: ServerEvent[]
  alignment: InteractionAlignment
  onInspect?: (ts: number) => void
}) {
  const bursts = useMemo(() => aggregateEvents(events), [events])
  const rows = useMemo(() => interleaveQuestions(bursts, alignment.turns), [bursts, alignment])
  return (
    <details className="border-t border-slate-100 dark:border-slate-800">
      <summary className="cursor-pointer rounded px-3 py-2.5 text-[11px] font-semibold uppercase tracking-wider text-slate-500 hover:text-slate-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 dark:text-slate-400 dark:hover:text-slate-200">
        Activity timeline{alignment.questions > 0 ? ' · edits and Ask AI questions' : ''}
      </summary>
      {alignment.questions > 0 && (
        <p className="px-3 pb-1.5 text-[11px] leading-snug text-slate-500 dark:text-slate-400">{clockNote(alignment)}</p>
      )}
      <table className="w-full text-[11px]">
        <thead className="text-slate-500 dark:text-slate-400">
          <tr>
            <th className="px-2 py-1 text-left font-medium">Time</th>
            <th className="px-2 py-1 text-left font-medium">Activity</th>
            <th className="px-2 py-1 text-right font-medium">
              <span aria-hidden>Δ</span>
              <span className="sr-only">Change in characters</span>
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
          {rows.map((row) => {
            if (row.kind === 'question' || row.kind === 'answer') {
              const t = row.turn
              const answered = t.replyId == null ? 'no answer saved' : `answered after ${fmtDuration(t.replyAfterMs ?? 0)}`
              if (row.kind === 'answer') {
                return (
                  <tr key={`a-${t.id}`} className="bg-yellow-50/40 dark:bg-yellow-900/5">
                    <td className="px-2 py-1 align-top tabular-nums text-slate-500 dark:text-slate-400" title={turnTitle(t)}>
                      {clockTime(t.alignedMs)}
                      {t.clockUncertainMs != null && <span className="block text-amber-700 dark:text-amber-300">approx.</span>}
                    </td>
                    <td className="px-2 py-1 text-yellow-800 dark:text-yellow-200">
                      <span className="inline-flex items-center gap-1 font-medium">
                        <Sparkles size={10} aria-hidden /> Ask AI answered{t.promptNo != null ? ` (#${t.promptNo})` : ''}
                        {t.insertEventIds.length > 0 ? ` · inserted ${t.insertEventIds.length}×` : ''}
                      </span>
                      <span className="block text-slate-600 dark:text-slate-300">“{preview(t.content, 70)}”</span>
                    </td>
                    <td className="px-2 py-1 text-right text-slate-400">
                      <span aria-hidden>—</span>
                    </td>
                  </tr>
                )
              }
              return (
                <tr key={`q-${t.id}`} className="bg-yellow-50/70 dark:bg-yellow-900/10">
                  <td className="px-2 py-1 align-top tabular-nums text-slate-500 dark:text-slate-400" title={turnTitle(t)}>
                    {clockTime(t.alignedMs)}
                    {t.clockUncertainMs != null && <span className="block text-amber-700 dark:text-amber-300">approx.</span>}
                  </td>
                  <td className="px-2 py-1 text-yellow-800 dark:text-yellow-200">
                    {onInspect ? (
                      <button
                        type="button"
                        onClick={() => onInspect(t.alignedMs)}
                        title="Open the replay at this question"
                        className="inline-flex items-center gap-1 rounded text-left font-medium hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                      >
                        <MessageCircle size={10} aria-hidden /> Asked Ask AI (#{t.promptNo}) · {answered}
                      </button>
                    ) : (
                      <span className="inline-flex items-center gap-1 font-medium">
                        <MessageCircle size={10} aria-hidden /> Asked Ask AI (#{t.promptNo}) · {answered}
                      </span>
                    )}
                    <span className="block text-slate-600 dark:text-slate-300">“{preview(t.content, 70)}”</span>
                  </td>
                  <td className="px-2 py-1 text-right text-slate-400">
                    <span aria-hidden>—</span>
                  </td>
                </tr>
              )
            }
            const b = row.burst
            const meta = SOURCE_META[b.type] ?? SOURCE_META.unknown
            const Icon = meta.icon
            const d = fmtDelta(b.totalDelta)
            const standout = b.type === 'paste' || b.type === 'drop' || b.type === 'ai'
            let aiNote = ''
            if (b.type === 'ai') {
              const link = alignment.links.get(events[b.startIdx]?.id ?? -1)
              const ans = link?.messageId ? alignment.turnById.get(link.messageId) : undefined
              aiNote = ans ? (ans.promptNo != null ? ` · from the answer to #${ans.promptNo}` : ' · from a saved answer') : ' · not matched to a saved answer'
              if (link?.echoesQuestion != null) {
                const part = echoPart(link.echoShare)
                aiNote += part == null
                  ? ` · also in the student’s own question #${link.echoesQuestion}`
                  : ` · partly (about ${part}%) in the student’s own question #${link.echoesQuestion}`
              }
            }
            return (
              <tr
                key={`${b.startIdx}-${b.endIdx}`}
                className={standout ? 'bg-amber-50/60 dark:bg-amber-900/10' : 'hover:bg-slate-50 dark:hover:bg-slate-800/60'}
              >
                <td className="px-2 py-1 tabular-nums text-slate-500 dark:text-slate-400">{clockTime(b.startTs)}</td>
                <td className={`px-2 py-1 ${meta.tone}`}>
                  <span className="inline-flex items-center gap-1">
                    <Icon size={10} aria-hidden />
                    {burstLabel(b)}
                    {aiNote && <span className="font-normal">{aiNote}</span>}
                  </span>
                </td>
                <td className={`px-2 py-1 text-right tabular-nums ${d.tone}`}>{d.sign}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </details>
  )
}

// ── Replay (Time Flow) ──────────────────────────────────────────────────────

/**
 * Ask AI question markers in their own lane under the scrubber (never on top
 * of the paste / AI-insert / deletion markers). Same index-based positions as
 * the scrubber: ((idx + 1) / total). Questions anchored to the same edit share
 * one marker with a count.
 */
const LANE_MERGE = 0.015

export function PromptLane({
  alignment,
  total,
  currentIdx,
  onSeek,
}: {
  alignment: InteractionAlignment
  total: number
  currentIdx: number
  onSeek: (idx: number) => void
}) {
  const groups = useMemo(() => {
    // Questions closer than LANE_MERGE of the track share one marker (in a
    // long session a few keystrokes apart would otherwise overlap and block
    // each other's clicks). The marker sits at, and seeks to, the first.
    const out: Array<[number, AlignedTurn[]]> = []
    for (const t of alignment.turns) {
      if (t.role !== 'user' || total === 0) continue
      const last = out[out.length - 1]
      if (last && (t.afterIdx - last[0]) / total < LANE_MERGE) last[1].push(t)
      else out.push([t.afterIdx, [t]])
    }
    return out
  }, [alignment, total])
  if (groups.length === 0 || total === 0) return null
  return (
    <div role="group" aria-label="Ask AI questions on the timeline" className="relative mt-1 h-6">
      <span aria-hidden className="absolute inset-x-0 top-1/2 h-px -translate-y-1/2 bg-yellow-200 dark:bg-yellow-900/50" />
      {groups.map(([idx, list]) => {
        const first = list[0]
        const nums = list.length > 1 ? `questions #${first.promptNo}–#${list[list.length - 1].promptNo}` : `question #${first.promptNo}`
        const label = `Ask AI ${nums}, ${fmtElapsed(first.elapsedMs)}: “${preview(first.content, 50)}”. Show the document at this point.`
        const reached = idx <= currentIdx
        return (
          <button
            key={idx}
            type="button"
            title={label}
            aria-label={label}
            onClick={() => onSeek(idx)}
            style={{ left: `${((idx + 1) / total) * 100}%` }}
            className={`absolute top-1/2 inline-flex h-5 min-w-[1.25rem] -translate-x-1/2 -translate-y-1/2 items-center justify-center gap-0.5 rounded-full border px-1 text-[11px] font-semibold tabular-nums shadow-sm transition-transform hover:scale-110 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 motion-reduce:transition-none ${
              reached
                ? 'border-yellow-500 bg-yellow-400 text-yellow-950 dark:border-yellow-400 dark:bg-yellow-500'
                : 'border-yellow-400 bg-white text-yellow-800 dark:border-yellow-600 dark:bg-slate-900 dark:text-yellow-200'
            }`}
          >
            <MessageCircle size={10} aria-hidden />
            {list.length > 1 && <span>{list.length}</span>}
          </button>
        )
      })}
    </div>
  )
}

/**
 * Replay context line: how many questions the student had asked by the
 * playhead, and — on an Ask AI insert — which answer it matches. The full
 * question and answer text opens on request (one click).
 */
export function ReplayAskAiStrip({
  alignment,
  events,
  currentIdx,
}: {
  alignment: InteractionAlignment
  events: ServerEvent[]
  currentIdx: number
}) {
  const [shown, setShown] = useState<string | null>(null)
  const panelId = useId()
  const current = currentIdx >= 0 ? events[currentIdx] : undefined
  const link = current?.source === 'ai' ? alignment.links.get(current.id) : undefined
  const answer = link?.messageId ? alignment.turnById.get(link.messageId) : undefined
  const asked = questionsUpTo(alignment.turns, currentIdx)
  const latest = asked[asked.length - 1]
  if (alignment.questions === 0 && !link) return null

  const showPair = (id: string) => setShown((prev) => (prev === id ? null : id))
  const shownTurn = shown ? alignment.turnById.get(shown) : undefined
  const question = shownTurn?.role === 'user' ? shownTurn : shownTurn?.questionId ? alignment.turnById.get(shownTurn.questionId) : undefined
  const reply = shownTurn?.role === 'assistant' ? shownTurn : question?.replyId ? alignment.turnById.get(question.replyId) : undefined
  const btn = 'rounded px-1 font-medium text-indigo-700 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 dark:text-indigo-300'

  return (
    <div className="mb-2 rounded-md border border-yellow-200 bg-yellow-50/60 px-2.5 py-1.5 text-[11px] leading-snug text-slate-700 dark:border-yellow-900/40 dark:bg-yellow-900/10 dark:text-slate-200">
      {alignment.questions > 0 && (
        <p className="flex flex-wrap items-center gap-x-1.5">
          <MessageCircle size={11} aria-hidden className="text-yellow-700 dark:text-yellow-300" />
          <span>
            Ask AI: {asked.length} of {alignment.questions} question{alignment.questions === 1 ? '' : 's'} asked by this point
            {latest ? ` · latest #${latest.promptNo}, ${fmtElapsed(latest.elapsedMs)}` : ''}
            {alignment.clock.basis === 'server' ? ' (times approximate)' : ''}
          </span>
          {latest && (
            <button type="button" className={btn} aria-expanded={shown === latest.id} aria-controls={panelId} onClick={() => showPair(latest.id)}>
              {shown === latest.id ? 'Hide question' : 'Show question'}
            </button>
          )}
        </p>
      )}
      {link && (
        <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5">
          <Sparkles size={11} aria-hidden className="text-yellow-700 dark:text-yellow-300" />
          {answer ? (
            <>
              <span>
                This insert matches the answer{answer.promptNo != null ? ` to question #${answer.promptNo}` : ''}.
                {link.echoesQuestion != null
                  ? ` ${echoPart(link.echoShare) == null ? 'Its text' : `Part of its text (about ${echoPart(link.echoShare)}%)`} also appears in the student’s own question #${link.echoesQuestion}; the category is unchanged.`
                  : ''}
              </span>
              <button type="button" className={btn} aria-expanded={shown === answer.id} aria-controls={panelId} onClick={() => showPair(answer.id)}>
                {shown === answer.id ? 'Hide answer' : 'Show answer'}
              </button>
            </>
          ) : link.laterMatches > 0 ? (
            <span>This Ask AI insert is not matched: its text is only in an answer saved after the insert.</span>
          ) : (
            <span>No saved answer contains the text of this Ask AI insert.</span>
          )}
        </p>
      )}
      <div id={panelId} hidden={!shownTurn} className="mt-1.5 max-h-40 space-y-1.5 overflow-y-auto">
        {question && (
          <p className="rounded bg-white/80 px-2 py-1 dark:bg-slate-900/60">
            <span className="font-semibold">Question #{question.promptNo}: </span>
            <span className="whitespace-pre-wrap break-words">{question.content}</span>
          </p>
        )}
        {shownTurn && (
          <p className="rounded bg-white/80 px-2 py-1 dark:bg-slate-900/60">
            <span className="font-semibold">Answer: </span>
            {reply ? <span className="whitespace-pre-wrap break-words">{reply.content}</span> : <span className="italic">No saved answer.</span>}
          </p>
        )}
      </div>
    </div>
  )
}

/** Replay indices just after a question was asked: auto speed slows there. */
export function questionAnchors(alignment: InteractionAlignment): Set<number> {
  return new Set(alignment.turns.filter((t) => t.role === 'user').map((t) => t.afterIdx + 1))
}
