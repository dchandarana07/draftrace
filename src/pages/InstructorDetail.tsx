/**
 * DraftTrace instructor report — one attempt, three tabs under a persistent
 * header (attempt status + verdict + composition donut):
 *
 *   Type Flow   (default) the unified forensic view: every character colored
 *               by category (typed / internal AI / attributed / unattributed /
 *               residual), deletion ghosts behind a toggle (struck through in
 *               the color of what was deleted), hover cards, source⇄text
 *               linking, and the process/attribution side panel.
 *   Time Flow   the temporal view — the replay lives here.
 *   Comparisons this student in context: vs the class, vs their own previous
 *               work. (The assignment's review policy is on the submissions
 *               list: it changes every student's band, not just this one's.)
 *
 * The tab is kept in ?view= so a link opens the same view.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useLocation, useParams, useSearchParams } from 'react-router-dom'
import { ReportQueueNav, queueAssignmentFor } from '../components/ReportQueueNav'
import { HelpTip } from '../components/HelpTip'
import { safeListSearch, type FromListState } from '../lib/submissionsList'
import { useEditor, EditorContent } from '@tiptap/react'
import { DecorationSet, Decoration } from '@tiptap/pm/view'
import {
  ArrowLeft,
  AlertTriangle,
  Clipboard,
  Link2,
  Book,
  FileText,
  Sparkles,
  MessageCircle,
  StickyNote,
  User,
  HelpCircle,
  Layers,
  Clock,
  BarChart3,
  type LucideIcon,
} from '../ui/icons'
import {
  api,
  type Source,
  type SourceType,
  type SourceUsage,
  type SubmissionDisclosure,
} from '../lib/api'
import { useCurrentUser } from '../hooks/useCurrentUser'
import { RoleSwitcher } from '../components/RoleSwitcher'
import { fmtDuration } from '../lib/aggregate'
import { extensions } from '../editor/extensions'
import { computeParagraphMetrics, type ParagraphMetrics } from '../lib/paragraphMetrics'
import {
  computeProvenance,
  coalesceDeletions,
  type ProvenanceResult,
  type DeletionRun,
} from '../lib/provenance'
import {
  CATEGORY_META,
  CATEGORY_ORDER,
  SOURCE_JOIN_MS,
  refineSpans,
  categoryCompositionFor,
  paragraphSignal,
  type Category,
} from '../lib/categories'
import {
  computeSessionMetrics,
  type SessionMetrics,
  type PausePlace,
} from '../lib/sessionMetrics'
import { buildInstructorReport, type InstructorReport } from '../lib/instructorReport'
import { computeTypeDetection } from '../lib/typeDetection'
import { derivePositiveSignals } from '../lib/positiveSignals'
import { computeCategoryProcess } from '../lib/categoryProcess'
import { emptyCategoryTotals, type CategoryTotals } from '../lib/categories'
import { templateDoc, templatePromptTexts } from '../lib/quizTemplate'
import { computeReadability, type Readability } from '../lib/readability'
import { computeWritingProcess } from '../lib/writingProcess'
import { askAiReportForDetail } from '../lib/aiLevel'
import { versusOlderEngineNote } from '../lib/categoryEngine'
import { WritingProcessPanel } from '../components/WritingProcessPanel'
import { InstructorReportHeader } from '../components/InstructorReportHeader'
import { TypingAutomationPanel } from '../components/TypingAutomationPanel'
import { LoadError, SignedOutNotice } from '../components/InstructorAccess'
import { attemptStatus, friendlyError, isSignedOutError, noPasteMessage, type AttemptStatus } from '../lib/instructorUi'
import { usePrefsStore } from '../store/prefs'
import { DEFAULT_POLICY, sharePct, type AssignmentPolicy } from '../lib/verdict'
import type { CohortStats } from '../lib/api'
import {
  ProvenanceHighlight,
  buildCategoryDecorations,
  buildDeletionDecorations,
  provenanceKey,
} from '../editor/extensions/ProvenanceHighlight'
import { ParagraphTooltip } from '../components/ParagraphTooltip'
import { AttemptDataPanel } from '../components/DataControls'
import { TimeFlowView } from '../components/TimeFlowView'
import { ActivityTimeline, AskAiPanel, useInteractionAlignment } from '../components/InteractionTimeline'
import { useVersusData, VersusCoarse, VersusFine } from '../components/VersusView'
import {
  PASTE_OUTCOME_NOTE,
  PROCESS_HELP,
  aiInsertMatches,
  keptAiInsertTs,
  locateInsert,
  pasteOutcomes,
  promptParagraphIdx,
  leftTabValue,
  detailFingerprint,
  snapshotCountText,
  LIVE_REFRESH_MS,
  liveRefreshAction,
  liveRefreshDelay,
  retryFailedFetch,
  replayNotice,
  setAsideCount,
  statusInput,
  studentParagraphs,
  type AiInsertMatchCounts,
  type PasteOutcome,
} from '../components/reportEvidence'
import type { InteractionAlignment } from '../lib/interactionAlign'
import { clock, when } from '../lib/dateFormat'

/** Side-panel Ask AI notes: amber when they bear on the final document's
 *  Ask AI share; muted for context only. */
const NOTE_AMBER = 'border-t border-slate-100 px-3 py-2 text-[11px] font-medium leading-snug text-amber-700 dark:border-slate-800 dark:text-amber-300'
const NOTE_MUTED = 'border-t border-slate-100 px-3 py-2 text-[11px] leading-snug text-slate-500 dark:border-slate-800 dark:text-slate-400'

type Detail = Awaited<ReturnType<typeof api.instructorSessionDetail>>
/** Stable empty list, so the alignment memo does not rerun before load. */
const EMPTY_EVENTS: Detail['events'] = []
/** Sentinel error: no session at all (as opposed to a failed load). */
const SIGNED_OUT = 'signed-out'
/** Sentinel error: signed in, but as a student (retrying cannot help). */
const NOT_INSTRUCTOR = 'not-instructor'
/** How often the status of an attempt that is not final is re-read against the clock. */
const REFRESH_MS = LIVE_REFRESH_MS

// The class/own-history comparison ("Versus") is the Comparisons tab.
type ViewTab = 'typeflow' | 'timeflow' | 'comparisons'

const VIEW_TABS: Array<{ key: ViewTab; label: string; icon: LucideIcon }> = [
  { key: 'typeflow', label: 'Type Flow', icon: Layers },
  { key: 'timeflow', label: 'Time Flow', icon: Clock },
  { key: 'comparisons', label: 'Comparisons', icon: BarChart3 },
]

const TYPE_ICON: Record<SourceType, React.ReactNode> = {
  url: <Link2 size={12} />,
  book: <Book size={12} />,
  paper: <FileText size={12} />,
  ai_assistant: <Sparkles size={12} />,
  conversation: <MessageCircle size={12} />,
  personal_notes: <StickyNote size={12} />,
  self_work: <User size={12} />,
  other: <HelpCircle size={12} />,
}

const TYPE_LABEL: Record<SourceType, string> = {
  url: 'Link',
  book: 'Book',
  paper: 'Paper',
  ai_assistant: 'AI assistant',
  conversation: 'Conversation',
  personal_notes: 'Notes',
  self_work: 'Prior work',
  other: 'Other',
}

const USAGE_LABEL: Record<SourceUsage, string> = {
  quoted: 'Quoted directly',
  paraphrased: 'Paraphrased / rewrote',
  idea: 'Idea only',
  ai_edited: 'AI-generated, then edited',
  ai_asis: 'AI-generated, as-is',
  other: 'Other use',
}

/** A paste's time in the Attribution list: the product's time form
 *  (src/lib/dateFormat.ts); the list itself gives the order. */
function fmtTs(ts: number): string {
  return clock(ts)
}

export default function InstructorDetail() {
  const { id } = useParams<{ id: string }>()
  // A different attempt must never inherit the previous student's document,
  // hover state or late network responses while its report is loading.
  return <InstructorDetailSession key={id} />
}

function InstructorDetailSession() {
  const { id } = useParams<{ id: string }>()
  const [searchParams, setSearchParams] = useSearchParams()
  const userState = useCurrentUser()
  const [detail, setDetail] = useState<Detail | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [seekRequest, setSeekRequest] = useState(0)
  // The submissions-list view the instructor came from (search, filter, sort),
  // for "back" and previous/next. It lives in the navigation state, so every
  // in-report query change (tab, replay seek) must carry it forward.
  const listSearch = safeListSearch(useLocation().state)
  const requestedView = searchParams.get('view')
  const view: ViewTab = requestedView === 'timeflow' || requestedView === 'comparisons' ? requestedView : 'typeflow'
  const setView = useCallback((next: ViewTab) => {
    setSearchParams(previous => {
      const params = new URLSearchParams(previous)
      params.set('view', next)
      return params
    }, { state: { listSearch } satisfies FromListState })
  }, [setSearchParams, listSearch])
  const inspectRecording = useCallback((ts?: number) => {
    setSeekRequest(request => request + 1)
    setSearchParams(previous => {
      const params = new URLSearchParams(previous)
      params.set('view', 'timeflow')
      if (ts != null && Number.isFinite(ts)) params.set('at', String(ts))
      else params.delete('at')
      return params
    }, { state: { listSearch } satisfies FromListState })
  }, [setSearchParams, listSearch])
  const at = searchParams.get('at')
  const seekTs = at != null && Number.isFinite(Number(at)) ? Number(at) : undefined
  const [hiddenCats, setHiddenCats] = useState<Set<Category>>(() => new Set())
  const [focusCat, setFocusCat] = useState<Category | null>(null)
  // Header-hover category — lights the matching text up in the document below.
  const [hotCat, setHotCat] = useState<Category | null>(null)
  const [showDeletions, setShowDeletions] = useState(false)
  const [hovered, setHovered] = useState<{
    idx: number
    x: number
    y: number
    category: Category | null
  } | null>(null)
  const [flash, setFlash] = useState<{ from: number; to: number } | null>(null)
  const [selectedTs, setSelectedTs] = useState<number | null>(null)
  const selectedTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [cohort, setCohort] = useState<CohortStats | null>(null)
  // The class comparison loads on its own: a failure is said, not hidden, and
  // its "Try again" reloads only the comparison.
  const [cohortState, setCohortState] = useState<'loading' | 'ready' | 'error'>('loading')
  const [cohortKey, setCohortKey] = useState(0)
  // Show the text the student submitted instead of the replayed document
  // (offered when the two differ or the replay skipped steps).
  const [showSubmitted, setShowSubmitted] = useState(false)
  // Bumped by "Try again" after a failed load.
  const [reloadKey, setReloadKey] = useState(0)
  // Public demo context (?demo=1): a guest viewing their own report. Instructor
  // chrome (roster links, attempts, role switcher) must not render — it dead-
  // ends a visitor on instructor-only screens with no way back.
  const isDemoView = searchParams.get('demo') === '1'
  const demoIsGuest =
    userState.status === 'ready' && userState.user.handle.startsWith('guest-')
  // Which class Previous/Next walk: the loaded report's assignment, or, while
  // it loads, the one whose cached list holds this attempt.
  const queueAssignment = detail ? detail.session.assignmentId ?? null : id ? queueAssignmentFor(id) : null
  const versus =useVersusData(detail?.session.id ?? '')
  // Per-user UI prefs (unit, expanded panels) — restored on login.
  const loadPrefs = usePrefsStore((s) => s.load)
  useEffect(() => {
    void loadPrefs()
  }, [loadPrefs])

  const editor = useEditor({
    extensions: [...extensions, ProvenanceHighlight],
    editable: false,
    content: { type: 'doc', content: [{ type: 'paragraph' }] },
    editorProps: { attributes: { class: 'ProseMirror' } },
  })

  useEffect(() => {
    if (!id) return
    // Read-only demo visitors carry a scoped demo cookie (no user account); the
    // API authorizes their GET of this one session, so we fetch without a login.
    let cancelled = false
    if (!isDemoView) {
      if (userState.status === 'loading') return
      if (userState.status !== 'ready' || userState.user.role !== 'instructor') {
        setError(
          userState.status === 'anon'
            ? SIGNED_OUT
            : userState.status === 'error'
              ? `Could not check your sign-in: ${friendlyError(userState.error)}`
              : NOT_INSTRUCTOR,
        )
        setLoading(false)
        return
      }
    }
    setError(null)
    setLoading(true)
    ;(async () => {
      try {
        const r = await api.instructorSessionDetail(id)
        if (!cancelled) setDetail(r)
      } catch (err) {
        // A sign-in that expired while the page was open is its own state
        // (sign in again), not a raw "401 not logged in"; anything else gets
        // a sentence and a working retry.
        const message = (err as Error).message
        // 413 report_too_large: the server's own sentence already says what
        // happened and that nothing was deleted; no "Could not load" prefix.
        const tooLarge = (err as { code?: unknown }).code === 'report_too_large'
        if (!cancelled) setError(isSignedOutError(message) ? SIGNED_OUT : tooLarge ? friendlyError(message) : `Could not load this report: ${friendlyError(message)}`)
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => { cancelled = true }
  }, [id, userState, isDemoView, reloadKey])

  useEffect(() => {
    if (!id) return
    if (!isDemoView && (userState.status !== 'ready' || userState.user.role !== 'instructor')) return
    let cancelled = false
    setCohortState('loading')
    api.instructorCohort(id)
      .then(value => { if (!cancelled) { setCohort(value); setCohortState('ready') } })
      .catch(() => { if (!cancelled) { setCohort(null); setCohortState('error') } })
    return () => { cancelled = true }
  }, [id, userState, isDemoView, reloadKey, cohortKey])

  const paragraphMetrics: ParagraphMetrics[] = useMemo(() => {
    if (!detail || !editor) return []
    return computeParagraphMetrics(editor.schema, detail.snapshots, detail.events, detail.sources)
  }, [detail, editor])

  const provenance: ProvenanceResult | null = useMemo(() => {
    if (!detail || !editor || detail.events.length === 0) return null
    // pasteStamps: pasteOutcomes reads each paste from this pass instead of
    // replaying the whole log a second time.
    return computeProvenance(editor.schema, detail.snapshots, detail.events, { pasteStamps: true })
  }, [detail, editor])

  const writingProcess = useMemo(() => {
    if (!detail || !editor) return null
    const firstTs = detail.events[0]?.ts
    // A later/equal-time snapshot may already include events under analysis.
    // Quiz scaffolds are known; ordinary writing uses a strictly earlier base.
    const baseline = firstTs == null ? undefined : [...detail.snapshots]
      .filter(s => s.ts < firstTs).sort((a, b) => b.ts - a.ts)[0]?.content
    return computeWritingProcess(editor.schema, detail.events, {
      initialDoc: detail.quizQuestions?.length ? templateDoc(detail.quizQuestions) : baseline,
      finalDoc: detail.submission?.content ?? provenance?.finalDoc.toJSON(),
    })
  }, [detail, editor, provenance])

  const sessionMetrics: SessionMetrics = useMemo(
    () => computeSessionMetrics(detail?.events ?? []),
    [detail],
  )

  // Product view: readability of the student's own text (quiz prompts excluded).
  const readability: Readability | null = useMemo(() => {
    if (!provenance) return null
    const prompts = new Set(templatePromptTexts(detail?.quizQuestions).map((t) => t.replace(/\s+/g, ' ').trim()))
    const blocks: string[] = []
    provenance.finalDoc.descendants((node) => {
      if (!node.isTextblock) return true
      const t = node.textContent.replace(/\s+/g, ' ').trim()
      if (t && !prompts.has(t)) blocks.push(t)
      return false
    })
    return computeReadability(blocks)
  }, [provenance, detail])

  const deletionRuns: DeletionRun[] = useMemo(
    () => (provenance ? coalesceDeletions(provenance.deletions) : []),
    [provenance],
  )

  // Attribution-aware spans: adjacent pastes with different attribution must
  // not share one categorization (see refineSpans).
  const refinedSpans = useMemo(
    () =>
      provenance && detail
        ? refineSpans(provenance.spans, provenance.liveMetas, detail.sources)
        : [],
    [provenance, detail],
  )

  const report: InstructorReport = useMemo(
    () => buildInstructorReport(provenance, detail?.sources ?? [], { excludeTexts: templatePromptTexts(detail?.quizQuestions) }),
    [provenance, detail],
  )

  // Low-confidence type-detection advisories (copy-typing / scripted) — fed to
  // the verdict as a non-decisive tone nudge. Pure over the recorded events.
  const typeDetection = useMemo(
    () => computeTypeDetection(detail?.events ?? [], { totalWords: report.totalWords }),
    [detail, report.totalWords],
  )

  // Affirmative "transparent process" signals (positive-AI framing).
  const positiveSignals = useMemo(
    () =>
      derivePositiveSignals(report, {
        chatTurns: detail?.chatMessages.length ?? 0,
        sourcesCount: detail?.sources.length ?? 0,
        disclosure: detail?.submission?.disclosure ?? null,
      }),
    [report, detail],
  )

  // The assignment's integrity policy (instructor-set verdict thresholds),
  // defaults merged with any sparse overrides — drives deriveVerdict everywhere.
  const effectivePolicy: AssignmentPolicy = useMemo(
    () => ({ ...DEFAULT_POLICY, ...(detail?.policy ?? {}) }),
    [detail?.policy],
  )

  const paraComposition = useMemo(() => {
    const m = new Map<number, Record<Category, number>>()
    if (!detail) return m
    for (const pm of paragraphMetrics) {
      m.set(pm.idx, categoryCompositionFor(pm, refinedSpans, detail.sources))
    }
    return m
  }, [paragraphMetrics, refinedSpans, detail])

  const categoryProcess = useMemo(() => {
    const totals: CategoryTotals = emptyCategoryTotals()
    for (const c of report.categories) {
      totals[c.key] = { chars: c.chars, words: c.words, sentences: c.sentences }
    }
    return computeCategoryProcess(detail?.events ?? [], deletionRuns, totals, detail?.sources ?? [])
  }, [report, detail, deletionRuns])

  // What became of each paste: kept as pasted text, the student's own text
  // moved or re-pasted (counted by its earlier origin), or deleted. Empty when
  // the replay skipped steps (nothing is claimed then).
  const pasteOutcomeMap: Map<number, PasteOutcome> = useMemo(
    () => (detail && editor ? pasteOutcomes(editor.schema, detail.snapshots, detail.events, provenance) : new Map()),
    [detail, editor, provenance],
  )

  // Ask AI turns placed on the edit log, each insert linked to the saved
  // answer it matches. Computed once here: the header (every tab) and the side
  // panel both read it.
  const interaction = useInteractionAlignment(detail?.events ?? EMPTY_EVENTS, detail?.chatMessages)
  // Only inserts the final document's Ask AI text still comes from can bear on
  // the Ask AI share in the headline (null when the replay is not usable: all
  // count).
  const aiMatch = useMemo(
    () => aiInsertMatches(detail?.events ?? [], interaction.links, keptAiInsertTs(provenance)),
    [detail, interaction, provenance],
  )

  // The quiz's own question blocks: not the student's paragraphs.
  const promptIdx = useMemo(
    () => promptParagraphIdx(paragraphMetrics, detail?.quizQuestions),
    [paragraphMetrics, detail],
  )

  // The document below may not be the student's: steps the replay skipped,
  // or a replay that differs from the text they submitted.
  const integrity = useMemo(
    () => (detail ? replayNotice(provenance?.stepsSkipped ?? 0, detail.submission, setAsideCount(detail.events)) : null),
    [detail, provenance],
  )
  // Whether the attempt is final. `now` ticks while it is not, so a draft
  // whose assignment closed (plus the late-write grace) reads as closed
  // without a reload.
  const [now, setNow] = useState(() => Date.now())
  const status: AttemptStatus | null = useMemo(
    () => (detail ? attemptStatus(statusInput(detail), detail.submission, now) : null),
    [detail, now],
  )
  const live = !!detail && !!status && !status.final && !isDemoView
  // The status is read against the clock from the moment a copy arrives.
  useEffect(() => { setNow(Date.now()) }, [detail])
  useEffect(() => {
    if (!live) return
    const t = setInterval(() => setNow(Date.now()), REFRESH_MS)
    return () => clearInterval(t)
  }, [live])
  // While the attempt is not final, look for new writing every minute. A
  // newer copy replaces the report only when the attempt has become final
  // (submitted or sealed); otherwise it waits behind a Refresh button, so
  // the page never re-renders under the instructor's eyes. A failed check
  // keeps the loaded report.
  const [newer, setNewer] = useState<Detail | null>(null)
  const detailRef = useRef<Detail | null>(null)
  detailRef.current = detail
  const mounted = useRef(true)
  // Set in the body too: StrictMode runs this cleanup once in development.
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  // The fingerprint of the newest copy seen (fetched or loaded), so a check
  // counts as quiet only when nothing changed since the previous check, even
  // while an earlier newer copy waits behind Refresh.
  const seenFingerprint = useRef<string | null>(null)
  useEffect(() => { seenFingerprint.current = null }, [detail])
  /** Resolves true when the fetched copy differs from the newest one seen,
   *  null when the fetch failed. */
  const fetchNewer = useCallback((closing: boolean): Promise<boolean | null> => {
    if (!id) return Promise.resolve(false)
    return api.instructorSessionDetail(id)
      .then((r) => {
        const current = detailRef.current
        if (!mounted.current || !current) return false
        const fp = detailFingerprint(r)
        const changed = fp !== (seenFingerprint.current ?? detailFingerprint(current))
        seenFingerprint.current = fp
        const action = liveRefreshAction(current, r, Date.now(), closing)
        if (action === 'apply') { setDetail(r); setNewer(null) }
        else if (action === 'hold') setNewer(r)
        return changed
      })
      .catch(() => null /* keep the loaded report */)
  }, [id])
  // Checks once a minute while there is new writing; after a few quiet
  // checks it waits longer, up to 15 minutes (liveRefreshDelay). Nothing is
  // fetched while the tab is hidden, and showing the tab again starts over
  // at once a minute.
  const liveDeadline = detail?.session.deadlineAt ? new Date(detail.session.deadlineAt).getTime() : null
  useEffect(() => {
    if (!live) return
    let quiet = 0
    let stopped = false
    let busy = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const hidden = () => typeof document !== 'undefined' && document.hidden
    const schedule = () => {
      clearTimeout(timer)
      timer = setTimeout(tick, liveRefreshDelay(quiet, { now: Date.now(), deadlineAt: liveDeadline }))
    }
    function tick() {
      // One download at a time: a check still running reschedules itself.
      if (stopped || busy || hidden()) return
      busy = true
      void fetchNewer(false).then((changed) => {
        busy = false
        if (stopped) return
        quiet = changed ? 0 : quiet + 1
        schedule()
      })
    }
    const onVisibility = () => {
      if (stopped || hidden()) return
      quiet = 0
      // A check in flight schedules the next one when it ends.
      if (!busy) schedule()
    }
    document.addEventListener('visibilitychange', onVisibility)
    schedule()
    return () => {
      stopped = true
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [live, fetchNewer, liveDeadline])
  // The attempt became final by the clock alone (the assignment closed while
  // the report was open): the loaded copy may be minutes old, so the last
  // recorded draft is fetched once and shown, whatever the poll had held.
  const wasLive = useRef(false)
  useEffect(() => {
    if (live) { wasLive.current = true; return }
    if (!wasLive.current || !detail || detail.session.submittedAt) return
    // A failed fetch is tried again (5 s, 15 s, then backing off), so one
    // dropped request does not leave an older copy up until a reload. Done
    // once a fetch answers; a cancelled run (unmount) starts over if remounted.
    return retryFailedFetch(() => fetchNewer(true).then((r) => {
      if (r !== null) wasLive.current = false
      return r
    }))
  }, [live, detail, fetchNewer])
  const canShowSubmitted = !!integrity && detail?.submission?.content != null
  const submittedView = showSubmitted && canShowSubmitted

  // Load the replay-reconstructed final doc so span positions align exactly.
  useEffect(() => {
    if (!editor || !detail) return
    const emptyDoc = { type: 'doc', content: [{ type: 'paragraph' }] } as unknown
    try {
      if (submittedView) {
        editor.commands.setContent(detail.submission!.content as never, false)
        return
      }
      if (provenance) {
        editor.commands.setContent(provenance.finalDoc.toJSON() as never, false)
        return
      }
      const fallback = detail.submission?.content ?? detail.snapshots[detail.snapshots.length - 1]?.content ?? emptyDoc
      editor.commands.setContent(fallback as never, false)
    } catch (err) {
      // A stored doc that no longer validates against the editor schema must
      // degrade to an empty document, not a blank report subtree.
      console.warn('[report] stored content failed to load; showing empty doc', err)
      try { editor.commands.setContent(emptyDoc as never, false) } catch { /* editor gone */ }
    }
  }, [editor, detail, provenance, submittedView])

  // Tag paragraph DOM nodes in Type Flow so the hover card can resolve them
  // (not the quiz's own questions, and not while the submitted text, which
  // the paragraph data does not describe, is shown).
  useEffect(() => {
    if (!editor) return
    const apply = () => {
      const root = editor.view.dom as HTMLElement
      const blocks = Array.from(root.children) as HTMLElement[]
      const on = view === 'typeflow' && !submittedView
      blocks.forEach((el, idx) => {
        if (on && paragraphMetrics[idx] && !promptIdx.has(idx)) el.setAttribute('data-para-idx', String(idx))
        else el.removeAttribute('data-para-idx')
      })
    }
    const raf = requestAnimationFrame(apply)
    return () => cancelAnimationFrame(raf)
  }, [editor, paragraphMetrics, promptIdx, view, submittedView])

  // The Type Flow overlay: category coloring (+ deletion ghosts when toggled,
  // + a temporary flash for source→text linking). Cleared in every other view.
  useEffect(() => {
    if (!editor) return
    const raf = requestAnimationFrame(() => {
      let decos: DecorationSet
      if (view === 'typeflow' && provenance && detail && !submittedView) {
        const all = [
          ...buildCategoryDecorations(editor.state.doc, refinedSpans, detail.sources, {
            hidden: hiddenCats,
            focus: hotCat ?? focusCat,
          }).find(),
          ...(showDeletions
            ? buildDeletionDecorations(editor.state.doc, deletionRuns, detail.sources).find()
            : []),
          ...(flash
            ? [
                Decoration.inline(flash.from, flash.to, {
                  class: 'cat-flash',
                  style:
                    'outline: 2px solid #7c3aed; outline-offset: 1px; border-radius: 2px; background-color: rgba(124,58,237,0.12);',
                }),
              ]
            : []),
        ]
        decos = DecorationSet.create(editor.state.doc, all)
      } else {
        decos = DecorationSet.empty
      }
      editor.view.dispatch(editor.state.tr.setMeta(provenanceKey, decos))
    })
    return () => cancelAnimationFrame(raf)
  }, [editor, provenance, refinedSpans, detail, view, hiddenCats, focusCat, hotCat, showDeletions, deletionRuns, flash, submittedView])

  // Click a colored segment → spotlight its attribution card in the panel
  // (the reverse direction of source→text linking).
  useEffect(() => {
    if (!editor) return
    const root = editor.view.dom as HTMLElement
    const onClick = (e: MouseEvent) => {
      const seg = (e.target as HTMLElement | null)?.closest?.('[data-ts]') as HTMLElement | null
      if (!seg) return
      const ts = Number(seg.getAttribute('data-ts'))
      if (!Number.isFinite(ts) || ts <= 0) return
      setSelectedTs(ts)
      if (selectedTimer.current) clearTimeout(selectedTimer.current)
      selectedTimer.current = setTimeout(() => setSelectedTs(null), 2500)
      requestAnimationFrame(() => {
        // The attribution card is keyed by the EVENT ts, which can differ
        // slightly from this char's ts — an exact-ts querySelector would
        // silently scroll to nothing. Scroll to the NEAREST card within a small
        // window (matching the tolerant window the spotlight ring uses).
        let best: HTMLElement | undefined
        let bestDelta = Infinity
        for (const c of Array.from(document.querySelectorAll<HTMLElement>('[data-attr-ts]'))) {
          const cardTs = Number(c.getAttribute('data-attr-ts'))
          if (!Number.isFinite(cardTs)) continue
          const delta = Math.abs(cardTs - ts)
          if (delta < bestDelta) {
            bestDelta = delta
            best = c
          }
        }
        if (best && bestDelta <= 200) best.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
      })
    }
    root.addEventListener('click', onClick)
    return () => root.removeEventListener('click', onClick)
  }, [editor])

  // Hover card wiring (Type Flow only — paragraph data + hovered segment category).
  useEffect(() => {
    if (!editor) return
    const root = editor.view.dom as HTMLElement
    const onMove = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null
      const para = target?.closest?.('[data-para-idx]') as HTMLElement | null
      if (!para) {
        setHovered(null)
        return
      }
      const idx = Number(para.getAttribute('data-para-idx') ?? -1)
      if (idx < 0) {
        setHovered(null)
        return
      }
      const seg = target?.closest?.('[data-category]') as HTMLElement | null
      const category = (seg?.getAttribute('data-category') as Category | null) ?? null
      setHovered({ idx, x: e.clientX, y: e.clientY, category })
    }
    const onLeave = () => setHovered(null)
    root.addEventListener('mousemove', onMove)
    root.addEventListener('mouseleave', onLeave)
    return () => {
      root.removeEventListener('mousemove', onMove)
      root.removeEventListener('mouseleave', onLeave)
    }
  }, [editor])

  /** Donut / category-card click → Type Flow focused on that category. */
  const onCategoryClick = useCallback((c: Category) => {
    setView('typeflow')
    setFocusCat((prev) => (prev === c ? null : c))
  }, [])

  /** Reveal a paste/AI insertion by its timestamp → scroll to + flash its span.
   *  Works for ANY insertion (cited paste, uncited paste, or Ask-AI), so an
   *  instructor can click any attribution entry — not just cited ones — and see
   *  exactly which text it produced. */
  const revealPasteAt = useCallback(
    (ts: number) => {
      if (!editor || !provenance || !Number.isFinite(ts)) return
      // By the insert's own characters, not span starts: two adjacent pastes
      // share one span, and the second has no span of its own.
      const span = locateInsert(provenance.liveMetas, ts)
      if (!span) return
      setShowSubmitted(false)
      setView('typeflow')
      setFlash({ from: span.from, to: span.to })
      if (flashTimer.current) clearTimeout(flashTimer.current)
      flashTimer.current = setTimeout(() => setFlash(null), 1800)
      requestAnimationFrame(() => {
        try {
          const dom = editor.view.domAtPos(span.from)
          const el =
            dom.node instanceof HTMLElement ? dom.node : dom.node.parentElement
          el?.scrollIntoView({ behavior: 'smooth', block: 'center' })
        } catch {
          /* position out of view bounds — ignore */
        }
      })
    },
    [editor, provenance, setView],
  )

  /** Source card click → reveal via the source's recorded paste timestamp. */
  const revealSource = useCallback(
    (source: Source) => {
      if (source.pasteTs == null) return
      revealPasteAt(source.pasteTs)
    },
    [revealPasteAt],
  )

  useEffect(() => () => {
    if (flashTimer.current) clearTimeout(flashTimer.current)
  }, [])

  return (
    <div className="min-h-screen bg-slate-100 dark:bg-slate-950">
      <header className="border-b border-slate-200 bg-white/90 px-4 py-3 sm:px-6 dark:border-slate-800 dark:bg-slate-900/90">
        <div className="mx-auto flex max-w-[1100px] flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-x-3 gap-y-1">
            {isDemoView ? (
              <a
                href={demoIsGuest ? '/write' : '/'}
                className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <ArrowLeft size={13} /> {demoIsGuest ? 'Your writing' : 'Demo home'}
              </a>
            ) : (
              <Link
                to={
                  detail?.session.assignmentId
                    ? `/instructor/assignments/${detail.session.assignmentId}${listSearch}`
                    : '/instructor'
                }
                className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-slate-500 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800"
              >
                <ArrowLeft size={13} /> Submissions
              </Link>
            )}
            {detail ? (
              <div className="min-w-0">
                <h1 className="break-words text-base font-semibold">{detail.session.title}</h1>
                <p className="flex flex-wrap items-center gap-x-1.5 text-xs text-slate-500 dark:text-slate-400">
                  <span>{detail.user.name}</span>
                  {/* A person's own handle helps tell two students with one
                      name apart; machine handles (LTI ids, anonymous quiz and
                      guest identities) and record counts are diagnostics, kept
                      one click away instead of in the headline. */}
                  {!/^(lti_|quiz-|guest-)/.test(detail.user.handle) && (
                    <span className="text-slate-500 dark:text-slate-400">@{detail.user.handle}</span>
                  )}
                  <HelpTip topic="this record">
                    {/^quiz-/.test(detail.user.handle)
                      ? 'Took the quiz through its link, without a course account. '
                      : /^lti_/.test(detail.user.handle)
                        ? 'Signed in through the course (LMS). '
                        : ''}
                    {snapshotCountText(detail.events.length - setAsideCount(detail.events), detail.snapshots.length, detail.snapshotsStored)}
                    {' '}Account ID, for support requests: {detail.user.handle}.
                  </HelpTip>
                  {detail.attempts.length > 1 && (
                    <span className="inline-flex items-center gap-1">
                      <span className="rounded-full border border-violet-200 bg-violet-50 px-1.5 py-px text-[11px] font-medium text-violet-700 dark:border-violet-800 dark:bg-violet-900/30 dark:text-violet-300">
                        Attempt{' '}
                        {detail.attempts.find((a) => a.sessionId === detail.session.id)?.attempt ??
                          '?'}{' '}
                        of {detail.attempts.length}
                      </span>
                      {!isDemoView && detail.attempts
                        .filter((a) => a.sessionId !== detail.session.id)
                        .map((a) => (
                          <Link
                            key={a.sessionId}
                            to={`/instructor/sessions/${a.sessionId}`}
                            state={{ listSearch } satisfies FromListState}
                            className="rounded px-1 py-px text-[11px] text-slate-500 underline-offset-2 hover:text-violet-600 hover:underline dark:text-slate-400 dark:hover:text-violet-300"
                            title={
                              a.submittedAt
                                ? `Attempt ${a.attempt} — submitted ${when(a.submittedAt)}`
                                : `Attempt ${a.attempt} — never submitted`
                            }
                          >
                            view attempt {a.attempt}
                          </Link>
                        ))}
                    </span>
                  )}
                </p>
              </div>
            ) : (
              <span className="text-sm text-slate-400">…</span>
            )}
          </div>
          <div className="flex min-w-0 max-w-full flex-wrap items-center justify-end gap-x-3 gap-y-2">
            {/* Before this report's detail arrives, the class list the nav
                cached on the previous report says which assignment it is in,
                so Previous/Next stay in place while the next student loads.
                Never shown over an error (signed out, not an instructor). */}
            {!isDemoView && !error && queueAssignment && id && (
              <ReportQueueNav
                assignmentId={queueAssignment}
                sessionId={detail?.session.id ?? id}
                listSearch={listSearch}
              />
            )}
            {!isDemoView && <RoleSwitcher />}
          </div>
        </div>
      </header>

      <div className="mx-auto max-w-[1100px] px-4 py-5 sm:px-6">
        {loading && <ReportSkeleton />}

        {error === SIGNED_OUT ? (
          <div className="py-8"><SignedOutNotice /></div>
        ) : error === NOT_INSTRUCTOR ? (
          <div role="alert" className="rounded-md border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800 dark:border-amber-900/40 dark:bg-amber-900/20 dark:text-amber-300">
            <AlertTriangle size={14} className="mr-2 inline" aria-hidden />
            You're signed in as a student, and this report is for instructors.
          </div>
        ) : error && !loading && (
          <LoadError
            message={error}
            // A failed sign-in check is only re-run by a page load.
            onRetry={() => (userState.status === 'error' ? window.location.reload() : setReloadKey((k) => k + 1))}
          />
        )}

        {detail && (
          <>
            {integrity && (
              <div
                role="status"
                data-replay-notice
                className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-[12px] leading-snug text-amber-900 dark:border-amber-900/50 dark:bg-amber-900/20 dark:text-amber-200"
              >
                <p className="flex items-start gap-2">
                  <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden />
                  <span>
                    {[integrity.skipped, integrity.mismatch, integrity.setAside].filter(Boolean).join(' ')}
                  </span>
                </p>
                {canShowSubmitted && (
                  <button
                    type="button"
                    aria-pressed={submittedView}
                    onClick={() => {
                      setShowSubmitted((v) => !v)
                      setView('typeflow')
                    }}
                    className="mt-2 rounded-md border border-amber-300 bg-white px-2.5 py-1 text-[11px] font-medium text-amber-900 hover:bg-amber-100 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200 dark:hover:bg-amber-900/40"
                  >
                    {submittedView ? 'Show the replayed text with colours' : 'Show the submitted text in Type Flow (no colours)'}
                  </button>
                )}
              </div>
            )}
            {/* View switcher. It stays at the top on an opaque strip of the
                page's own background, so the cards scroll away under the strip
                instead of showing their headings through and around it. */}
            <div data-report-views className="sticky top-0 z-30 mb-2 bg-slate-100 pb-2 pt-3 dark:bg-slate-950">
            <nav aria-label="Report views" className="inline-flex max-w-full flex-wrap rounded-lg border border-slate-200 bg-white p-1 shadow-sm dark:border-slate-700 dark:bg-slate-900">
              {VIEW_TABS.map(({ key, label, icon: Icon }) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setView(key)}
                  aria-current={view === key ? 'page' : undefined}
                  className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-xs font-medium transition ${
                    view === key
                      ? 'bg-indigo-600 text-white shadow-sm'
                      : 'text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200'
                  }`}
                >
                  <Icon size={13} />
                  {label}
                </button>
              ))}
            </nav>
            </div>

            {/* Persistent Decision Band — attempt status (final or not), verdict
                + composition donut, always visible above every tab, with the
                fine-grained process details collapsed. Hovering the donut is the shared
                "origin lens" that highlights the matching content in whichever
                tab is open. */}
            {newer && (
              <div
                role="status"
                data-report-newer
                className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg border border-violet-200 bg-violet-50 px-4 py-2 text-[12px] leading-snug text-violet-900 dark:border-violet-900/50 dark:bg-violet-900/20 dark:text-violet-200"
              >
                <span>New activity was recorded after this report opened.</span>
                <button
                  type="button"
                  onClick={() => { setDetail(newer); setNewer(null) }}
                  className="rounded-md border border-violet-300 bg-white px-2.5 py-1 text-[11px] font-medium text-violet-900 hover:bg-violet-100 dark:border-violet-800 dark:bg-violet-950/40 dark:text-violet-200 dark:hover:bg-violet-900/40"
                >
                  Refresh the report
                </button>
              </div>
            )}
            <div className="mb-5">
              <InstructorReportHeader
                report={report}
                process={categoryProcess}
                session={sessionMetrics}
                typeDetection={typeDetection}
                policy={effectivePolicy}
                positive={positiveSignals}
                firstTs={detail.events[0]?.ts}
                lastTs={detail.events[detail.events.length - 1]?.ts}
                status={status ?? undefined}
                askAiUnmatched={aiMatch.unmatchedKept > 0 || aiMatch.echoesKept > 0
                  ? { inserts: aiMatch.insertsKept, unmatched: aiMatch.unmatchedKept, echoes: aiMatch.echoesKept }
                  : undefined}
                onCategoryClick={onCategoryClick}
                hot={hotCat}
                onHot={setHotCat}
              />
            </div>

            <TypingAutomationPanel detection={typeDetection} session={sessionMetrics} onReplay={inspectRecording} firstTs={detail.events[0]?.ts} />
            {writingProcess && <WritingProcessPanel process={writingProcess} onReplay={() => inspectRecording()} />}

            <div key={view} className="view-enter">
            {view === 'comparisons' && (
              <div className="mx-auto max-w-4xl space-y-4">
                <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-slate-900">
                  <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-3">
                    <h3 className="text-sm font-semibold text-slate-800 dark:text-slate-100">
                      This submission vs. the class
                    </h3>
                    {versus.data?.class && (
                      <span className="text-xs text-slate-600 dark:text-slate-400">
                        {versus.data.class[0]?.n ?? 0} submissions
                      </span>
                    )}
                  </div>
                  {versus.error ? (
                    <p role="status" className="text-[11px] text-slate-500 dark:text-slate-400">
                      {versus.retrying
                        ? 'The class comparison is still being worked out. Trying again shortly…'
                        : `Comparison unavailable: ${friendlyError(versus.error)}`}{' '}
                      <button
                        type="button"
                        onClick={versus.retry}
                        className="font-medium text-indigo-700 underline-offset-2 hover:underline dark:text-indigo-300"
                      >
                        Try again now
                      </button>
                    </p>
                  ) : versus.data ? (
                    <>
                      <VersusCoarse data={versus.data} policy={effectivePolicy} />
                      {versusOlderEngineNote(versus.data) && (
                        <p className="mt-3 text-[11px] leading-snug text-slate-500 dark:text-slate-400">
                          {versusOlderEngineNote(versus.data)}
                        </p>
                      )}
                    </>
                  ) : (
                    <div className="h-24 animate-pulse rounded-lg bg-slate-100 dark:bg-slate-800" />
                  )}
                </section>
                {versus.data && (
                  <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-slate-900">
                    <h3 className="mb-3 text-sm font-semibold text-slate-800 dark:text-slate-100">
                      This student over time &amp; the whole-process comparison
                    </h3>
                    <VersusFine
                      data={versus.data}
                      cohort={cohort}
                      cohortState={cohortState}
                      onRetryCohort={() => setCohortKey((k) => k + 1)}
                    />
                  </section>
                )}
              </div>
            )}

            {view === 'typeflow' && (
              <div className="grid gap-5 lg:grid-cols-[1fr_340px]">
                <section className="rounded-lg border border-slate-200 bg-white p-1 dark:border-slate-800 dark:bg-slate-900">
                  <div className="mx-2 mt-2 mb-2 space-y-2">
                    {submittedView ? (
                      <div className="rounded-md border-l-4 border-amber-300 bg-amber-50/60 px-3 py-1.5 text-[11px] leading-snug text-slate-600 dark:border-amber-700 dark:bg-amber-900/15 dark:text-slate-300">
                        The text the student submitted, without colours. The percentages above and the side panel describe the replayed text.
                      </div>
                    ) : provenance ? (
                      <CategoryLegend
                        report={report}
                        hidden={hiddenCats}
                        focus={focusCat}
                        showDeletions={showDeletions}
                        deletionCount={deletionRuns.length}
                        onToggle={(c) =>
                          setHiddenCats((prev) => {
                            const next = new Set(prev)
                            if (next.has(c)) next.delete(c)
                            else next.add(c)
                            return next
                          })
                        }
                        onClearFocus={() => setFocusCat(null)}
                        onToggleDeletions={() => setShowDeletions((v) => !v)}
                      />
                    ) : (
                      <div className="rounded-md border-l-4 border-slate-300 bg-slate-50 px-3 py-1.5 text-[11px] leading-snug text-slate-500 dark:border-slate-600 dark:bg-slate-800/50 dark:text-slate-400">
                        No keystroke events recorded — nothing to split.
                      </div>
                    )}
                    {showDeletions && (
                      <div className="rounded-md border-l-4 border-rose-300 bg-rose-50/60 px-3 py-1.5 text-[11px] leading-snug text-slate-600 dark:border-rose-800 dark:bg-rose-900/15 dark:text-slate-300">
                        {deletionRuns.length > 0 ? (
                          <>
                            <strong className="text-rose-700 dark:text-rose-300">
                              {deletionRuns.length} deleted{' '}
                              {deletionRuns.length === 1 ? 'passage' : 'passages'}
                            </strong>{' '}
                            struck through in the color of what was deleted — red strikethrough
                            means removed uncited paste.
                          </>
                        ) : (
                          'No deletions recorded in this attempt.'
                        )}
                      </div>
                    )}
                  </div>
                  <div className="editor-paper editor-paper--fit mx-auto !my-3 !shadow-none">
                    <EditorContent editor={editor} />
                  </div>
                  {hovered && paragraphMetrics[hovered.idx] && (
                    <ParagraphTooltip
                      metrics={paragraphMetrics[hovered.idx]}
                      composition={paraComposition.get(hovered.idx)}
                      category={hovered.category}
                      x={hovered.x}
                      y={hovered.y}
                    />
                  )}
                </section>

                <SidePanel
                  detail={detail}
                  session={sessionMetrics}
                  readability={readability}
                  paragraphMetrics={paragraphMetrics}
                  paraComposition={paraComposition}
                  interaction={interaction}
                  pasteOutcomes={pasteOutcomeMap}
                  aiUnmatched={aiMatch}
                  onRevealSource={revealSource}
                  onRevealPaste={revealPasteAt}
                  onInspect={inspectRecording}
                  selectedTs={selectedTs}
                />
              </div>
            )}

            {view === 'timeflow' &&
              (detail.events.length > 0 ? (
                <TimeFlowView detail={detail} seekTs={seekTs} seekRequest={seekRequest} pasteOutcomes={pasteOutcomeMap} />
              ) : (
                <section className="rounded-lg border border-slate-200 bg-white p-8 text-center text-xs text-slate-500 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-400">
                  No keystroke events recorded — nothing to replay.
                </section>
              ))}

            </div>
            {!isDemoView && (
              <AttemptDataPanel
                session={detail.session}
                studentName={detail.user.name}
                backTo={detail.session.assignmentId ? `/instructor/assignments/${detail.session.assignmentId}` : '/instructor'}
                canDelete={detail.canEdit !== false}
              />
            )}
          </>
        )}
      </div>
    </div>
  )
}

/**
 * Loading placeholder shaped exactly like the report (tabs, verdict header
 * with donut + cards + table, document card) so arrival is a settle, not a
 * layout jump.
 */
function ReportSkeleton() {
  return (
    <div className="animate-pulse" aria-hidden>
      <div className="mb-4 h-9 w-80 rounded-lg bg-slate-200/70 dark:bg-slate-800/70" />
      <div className="mb-5 rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
        <div className="mb-4 h-4 w-2/3 rounded bg-slate-200/70 dark:bg-slate-800/70" />
        <div className="grid gap-6 lg:grid-cols-[180px_1fr]">
          <div className="flex items-center justify-center">
            <div className="h-40 w-40 rounded-full border-[22px] border-slate-200/70 dark:border-slate-800/70" />
          </div>
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {[0, 1, 2, 3].map((i) => (
                <div key={i} className="h-16 rounded-lg bg-slate-200/70 dark:bg-slate-800/70" />
              ))}
            </div>
            <div className="h-28 rounded-lg bg-slate-200/70 dark:bg-slate-800/70" />
            <div className="h-4 w-1/2 rounded bg-slate-200/70 dark:bg-slate-800/70" />
          </div>
        </div>
      </div>
      <div className="space-y-3 rounded-lg border border-slate-200 bg-white p-10 dark:border-slate-800 dark:bg-slate-900">
        {[0, 1, 2, 3, 4, 5].map((i) => (
          <div
            key={i}
            className="h-3.5 rounded bg-slate-200/70 dark:bg-slate-800/70"
            style={{ width: `${[96, 88, 92, 70, 94, 60][i]}%` }}
          />
        ))}
      </div>
    </div>
  )
}

// ── Type Flow legend ────────────────────────────────────────────────────────

function CategoryLegend({
  report,
  hidden,
  focus,
  showDeletions,
  deletionCount,
  onToggle,
  onClearFocus,
  onToggleDeletions,
}: {
  report: InstructorReport
  hidden: Set<Category>
  focus: Category | null
  showDeletions: boolean
  deletionCount: number
  onToggle: (c: Category) => void
  onClearFocus: () => void
  onToggleDeletions: () => void
}) {
  const items = report.categories.filter((c) => c.chars > 0)
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {items.map((it) => {
        const off = hidden.has(it.key)
        return (
          <button
            key={it.key}
            type="button"
            onClick={() => onToggle(it.key)}
            aria-pressed={!off}
            title={off ? 'Hidden — click to show' : 'Click to hide'}
            className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] transition ${
              off
                ? 'border-slate-200 bg-slate-50 text-slate-500 line-through dark:border-slate-700 dark:bg-slate-800/40 dark:text-slate-400'
                : 'border-slate-200 bg-white text-slate-600 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300'
            }`}
          >
            <span
              aria-hidden
              className="inline-block h-2.5 w-2.5 rounded-sm"
              style={{ backgroundColor: it.color, opacity: off ? 0.3 : 1 }}
            />
            {it.short}
            <span className="tabular-nums text-slate-500 dark:text-slate-400">{it.words.toLocaleString()}w</span>
            <span className="sr-only">{off ? ', hidden' : ', shown'}</span>
          </button>
        )
      })}
      <span aria-hidden className="mx-1 h-4 w-px bg-slate-200 dark:bg-slate-700" />
      <button
        type="button"
        onClick={onToggleDeletions}
        aria-pressed={showDeletions}
        title="Show deleted passages struck through, in the color of what was deleted"
        className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] transition ${
          showDeletions
            ? 'border-rose-300 bg-rose-50 font-medium text-rose-700 dark:border-rose-800 dark:bg-rose-900/20 dark:text-rose-300'
            : 'border-slate-200 bg-white text-slate-600 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300'
        }`}
      >
        <span aria-hidden className="line-through">abc</span>
        Show deletions
        {deletionCount > 0 && (
          <span className="tabular-nums text-slate-500 dark:text-slate-400">{deletionCount}</span>
        )}
      </button>
      {focus && (
        <button
          type="button"
          onClick={onClearFocus}
          aria-label={`Stop focusing on ${CATEGORY_META[focus].short}`}
          className="inline-flex items-center gap-1 rounded-full border border-indigo-300 bg-indigo-50 px-2 py-0.5 text-[11px] font-medium text-indigo-700 dark:border-indigo-700 dark:bg-indigo-900/20 dark:text-indigo-300"
        >
          Focused: {CATEGORY_META[focus].short} <span aria-hidden>✕</span>
        </button>
      )}
    </div>
  )
}

/** A labelled section header with a colored accent bar — gives the side panel
 *  visual hierarchy instead of a flat stack of faint uppercase text. */
function SectionLabel({
  children,
  accent = 'bg-slate-300 dark:bg-slate-600',
  className = '',
}: {
  children: React.ReactNode
  accent?: string
  className?: string
}) {
  return (
    <div className={`flex items-center gap-2 px-3 ${className}`}>
      <span className={`h-3.5 w-1 shrink-0 rounded-full ${accent}`} />
      <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-700 dark:text-slate-300">
        {children}
      </p>
    </div>
  )
}

// ── The single ordered side panel ───────────────────────────────────────────
// Order: writing process → final-text readability → per-paragraph table →
// Attribution (disclosure + pastes and their sources) → Ask AI (inserts +
// transcript) → Activity timeline (collapsed at the bottom).

function SidePanel({
  detail,
  session,
  readability,
  paragraphMetrics,
  paraComposition,
  interaction,
  pasteOutcomes,
  aiUnmatched,
  onRevealSource,
  onRevealPaste,
  onInspect,
  selectedTs,
}: {
  detail: Detail
  session: SessionMetrics
  readability: Readability | null
  paragraphMetrics: ParagraphMetrics[]
  paraComposition: Map<number, Record<Category, number>>
  /** Ask AI turns placed on the edit log, each insert linked to its answer. */
  interaction: InteractionAlignment
  pasteOutcomes: Map<number, PasteOutcome>
  aiUnmatched: AiInsertMatchCounts
  onRevealSource: (s: Source) => void
  onRevealPaste: (ts: number) => void
  onInspect: (ts?: number) => void
  selectedTs: number | null
}) {
  // The student's paragraphs only: a quiz's question blocks are left out.
  const visibleParas = studentParagraphs(paragraphMetrics, detail.quizQuestions)
  const aiEvents = detail.events.filter((e) => e.source === 'ai')
  // Reads the attempt's own Ask AI stamp, so a later switch is not reported
  // as the condition the attempt was written under.
  const askAi = askAiReportForDetail(detail, aiEvents.length, aiUnmatched)
  return (
    <aside className="max-h-[calc(100vh-120px)] self-start overflow-y-auto overscroll-contain rounded-lg border border-slate-200 bg-white lg:sticky lg:top-16 dark:border-slate-800 dark:bg-slate-900">
      {/* One writing-process block: session metrics + the per-paragraph view. */}
      <ProcessSummary s={session} />
      {readability && <ProductSummary r={readability} />}
      {visibleParas.length > 0 && (
        <ProcessParagraphTable visible={visibleParas} composition={paraComposition} />
      )}
      {/* Pastes and their sources. */}
      <AttributionSection
        detail={detail}
        onRevealSource={onRevealSource}
        onRevealPaste={onRevealPaste}
        pasteOutcomes={pasteOutcomes}
        selectedTs={selectedTs}
      />
      {askAi.unmatchedNote && (
        <p
          data-ai-unmatched
          className={aiUnmatched.unmatchedKept > 0 ? NOTE_AMBER : NOTE_MUTED}
        >
          {askAi.unmatchedNote}
        </p>
      )}
      {askAi.echoNote && (
        <p
          data-ai-echo
          className={NOTE_MUTED}
        >
          {askAi.echoNote}
        </p>
      )}
      {(askAi.offNote || askAi.unusedNote || askAi.startedOffNote) && (
        <p className="border-t border-slate-100 px-3 py-2 text-[11px] leading-snug text-slate-500 dark:border-slate-800 dark:text-slate-400">
          {askAi.offNote ?? askAi.unusedNote ?? askAi.startedOffNote}
          {askAi.insertsUnverified && (
            <span className="mt-1 block font-medium text-amber-700 dark:text-amber-300">
              {aiEvents.length} edit{aiEvents.length === 1 ? ' is' : 's are'} still labelled as Ask AI inserts. No answer
              saved in this attempt could have produced {aiEvents.length === 1 ? 'it' : 'them'}, so treat {aiEvents.length === 1 ? 'it' : 'them'} as unverified text, not sanctioned AI help.
            </span>
          )}
        </p>
      )}
      {/* Ask AI is its own sanctioned channel: the inserts (each linked to the
          saved answer it matches), then the transcript on the writing timeline. */}
      <AskAiPanel
        events={detail.events}
        chatMessages={detail.chatMessages}
        alignment={interaction}
        selectedTs={selectedTs}
        onRevealPaste={onRevealPaste}
        onInspect={onInspect}
        levelLabel={askAi.levelLabel}
        levelNote={askAi.levelNote}
      />
      <ActivityTimeline events={detail.events} alignment={interaction} onInspect={onInspect} />
    </aside>
  )
}

function AttributionSection({
  detail,
  onRevealSource,
  onRevealPaste,
  pasteOutcomes,
  selectedTs,
}: {
  detail: Detail
  onRevealSource: (s: Source) => void
  onRevealPaste: (ts: number) => void
  /** What became of each paste (empty = unknown: every paste reads as before). */
  pasteOutcomes: Map<number, PasteOutcome>
  selectedTs: number | null
}) {
  // Ask AI inserts live in their own section — this block is pastes and drops
  // only, so the empty state must not claim more than "no pastes".
  const pasteEvents = detail.events.filter((e) => e.source === 'paste' || e.source === 'drop')
  const empty = noPasteMessage({
    // Set-aside markers are a gap in the recording, not writing activity.
    events: detail.events.length - setAsideCount(detail.events),
    aiInserts: detail.events.filter((e) => e.source === 'ai').length,
  })
  const attributed = detail.sources.filter((s) => s.pasteTs != null)
  const findSource = (ts: number) =>
    attributed.find((s) => Math.abs((s.pasteTs as number) - ts) < SOURCE_JOIN_MS)
  const disclosure = detail.submission?.disclosure

  return (
    <div className="border-t border-slate-100 dark:border-slate-800">
      <SectionLabel accent="bg-orange-400 dark:bg-orange-500" className="pt-2.5">
        Attribution
      </SectionLabel>
      {pasteEvents.length === 0 && !disclosure ? (
        <p
          className={`px-3 py-4 text-center text-xs ${
            empty.clean ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400'
          }`}
        >
          {empty.clean ? '✓ ' : ''}{empty.text}
        </p>
      ) : (
        <ul className="divide-y divide-slate-100 dark:divide-slate-800">
          {disclosure && <DisclosureCard disclosure={disclosure} />}
          {pasteEvents.map((e) => {
            const src = findSource(e.ts)
            const chars = e.pastedTextLen ?? e.delta
            const spotlit = selectedTs != null && Math.abs(selectedTs - e.ts) < 150
            // Not in the final text as pasted text: say what became of it,
            // in grey, with no "find it in the text" button that finds nothing.
            const outcome = pasteOutcomes.get(e.id)
            const notKept = outcome != null && outcome !== 'kept' ? outcome : null
            return (
              <li
                key={e.id}
                data-attr-ts={e.ts}
                data-paste-outcome={outcome}
                className={`px-3 py-2.5 transition-colors ${
                  spotlit ? 'bg-indigo-50/80 ring-1 ring-inset ring-indigo-300 dark:bg-indigo-900/20 dark:ring-indigo-700' : ''
                }`}
              >
                <p
                  className={`flex items-center gap-1.5 text-[11px] font-medium ${
                    notKept
                      ? 'text-slate-600 dark:text-slate-300'
                      : src
                        ? 'text-orange-700 dark:text-orange-300'
                        : 'text-red-700 dark:text-red-400'
                  }`}
                >
                  <Clipboard size={11} />
                  {e.source === 'drop' ? 'Drop' : 'Paste'} · {fmtTs(e.ts)}
                  <span className="font-normal text-slate-500">· +{chars} chars</span>
                </p>
                {notKept && (
                  <p className="mt-1 rounded-md border border-slate-200 bg-slate-50 px-2 py-1.5 text-[11px] leading-snug text-slate-600 dark:border-slate-700 dark:bg-slate-800/60 dark:text-slate-300">
                    {PASTE_OUTCOME_NOTE[notKept]}
                    {notKept !== 'own' && !src ? ' No source was given.' : ''}
                  </p>
                )}
                {notKept && !src ? null : src ? (
                  // Nothing of this paste is left to highlight when it is not
                  // kept as pasted text, so the card is then not a button.
                  <SourceCardShell
                    onReveal={notKept ? undefined : () => onRevealSource(src)}
                  >
                    <span className="flex items-center gap-1 text-slate-500 dark:text-slate-400">
                      {TYPE_ICON[src.sourceType]}
                      <span className="font-medium uppercase tracking-wide">
                        {TYPE_LABEL[src.sourceType]}
                      </span>
                    </span>
                    {src.title && (
                      <span className="mt-0.5 block font-medium text-slate-800 dark:text-slate-100">
                        {src.title}
                      </span>
                    )}
                    {(src.url || src.locator) && (
                      <span className="mt-0.5 block truncate text-slate-500">
                        {src.url || src.locator}
                      </span>
                    )}
                    {src.usage && (
                      <span className="mt-1 inline-flex items-center gap-1 rounded bg-indigo-50 px-1.5 py-0.5 text-[11px] font-medium text-indigo-700 dark:bg-indigo-900/30 dark:text-indigo-300">
                        {USAGE_LABEL[src.usage]}
                      </span>
                    )}
                  </SourceCardShell>
                ) : (
                  <button
                    type="button"
                    onClick={() => onRevealPaste(e.ts)}
                    title="Click to highlight this uncited paste in the document"
                    className="mt-1 flex w-full items-center gap-1 rounded-md border border-red-200/70 bg-red-50/40 px-2 py-1.5 text-left text-[11px] italic text-red-700/90 transition hover:border-indigo-300 hover:bg-indigo-50/40 dark:border-red-900/40 dark:bg-red-900/10 dark:text-red-300/90 dark:hover:border-indigo-700"
                  >
                    Uncited paste: no source given. Click to find it in the text.
                  </button>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

/** A cited paste's source card: a button that highlights the pasted text,
 *  or plain when there is no pasted text left to highlight. */
function SourceCardShell({ onReveal, children }: { onReveal?: () => void; children: React.ReactNode }) {
  const cls = 'mt-1.5 block w-full rounded-md border border-slate-200 bg-slate-50 px-2 py-1.5 text-left text-[11px] dark:border-slate-700 dark:bg-slate-800/60'
  if (!onReveal) return <div className={cls}>{children}</div>
  return (
    <button
      type="button"
      onClick={onReveal}
      title="Click to highlight this pasted text in the document"
      className={`${cls} transition hover:border-indigo-300 hover:bg-indigo-50/40 dark:hover:border-indigo-700`}
    >
      {children}
    </button>
  )
}

function DisclosureCard({ disclosure }: { disclosure: SubmissionDisclosure }) {
  return (
    <li className="bg-slate-50 px-3 py-2.5 dark:bg-slate-800/40">
      <p className="text-[11px] font-semibold uppercase tracking-wider text-indigo-700 dark:text-indigo-300">
        Student disclosure
      </p>
      {disclosure.skipped ? (
        <p className="mt-1 text-[11px] italic text-slate-500 dark:text-slate-400">
          The student chose not to answer the pre-submit disclosure.
        </p>
      ) : (
        <ul className="mt-1 space-y-0.5 text-[11px] text-slate-700 dark:text-slate-200">
          {disclosure.selfOnly && <li>· Declared written entirely themselves.</li>}
          {disclosure.usedAI && (
            <li>
              · Used an AI assistant
              {disclosure.aiDetails ? (
                <span className="text-slate-500"> — {disclosure.aiDetails}</span>
              ) : null}
            </li>
          )}
          {disclosure.pastedExternal && (
            <li>
              · Included pasted text from another source
              {disclosure.pasteDetails ? (
                <span className="text-slate-500"> — {disclosure.pasteDetails}</span>
              ) : null}
            </li>
          )}
          {!disclosure.selfOnly && !disclosure.usedAI && !disclosure.pastedExternal && (
            <li className="italic text-slate-500">No specific declarations.</li>
          )}
        </ul>
      )}
    </li>
  )
}

function ProductSummary({ r }: { r: Readability }) {
  return (
    <div className="border-b border-slate-100 px-3 py-2.5 dark:border-slate-800">
      <div className="flex items-center gap-2">
        <span className="h-3.5 w-1 shrink-0 rounded-full bg-emerald-400 dark:bg-emerald-500" />
        <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-700 dark:text-slate-300">
          Final text
        </p>
      </div>
      {r.fleschReadingEase == null ? (
        <p className="mt-2 text-[11px] text-slate-500 dark:text-slate-400">Too little text to measure readability.</p>
      ) : (
        <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-2 sm:grid-cols-3">
          <Stat
            label="Reading ease"
            value={String(r.fleschReadingEase)}
            title="Flesch Reading Ease of the submitted text (higher is easier; quiz prompts excluded). Describes how the text is formulated, not who typed it. Context only."
          />
          <Stat label="Word length" value={`${r.meanWordLength} ch`} title="Mean letters per word in the submitted text." />
          <Stat label="Sentence length" value={`${r.meanSentenceLength} ch`} title="Mean characters per sentence in the submitted text." />
        </div>
      )}
    </div>
  )
}

const PAUSE_LABEL: Record<PausePlace, string> = {
  beforeSentence: 'before sentences',
  beforeParagraph: 'before paragraphs',
  beforeWord: 'before words',
  withinWord: 'within words',
  afterDeletion: 'right after a deletion',
}

function ProcessSummary({ s }: { s: SessionMetrics }) {
  // The display reads pauseLocations (pauses after a deletion counted apart).
  // s.pauses keeps the original rule for Flag A's guard and the export.
  const pauseParts = (Object.keys(s.pauseLocations) as PausePlace[])
    .filter((k) => s.pauseLocations[k] > 0)
    .sort((a, b) => s.pauseLocations[b] - s.pauseLocations[a])
    .map((k) => `${s.pauseLocations[k]} ${PAUSE_LABEL[k]}`)
  return (
    <div className="border-b border-slate-100 px-3 py-2.5 dark:border-slate-800">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <span className="h-3.5 w-1 shrink-0 rounded-full bg-blue-400 dark:bg-blue-500" />
          <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-700 dark:text-slate-300">
            Writing process
          </p>
        </div>
        {!s.measurable && (
          <span className="inline-flex items-center gap-0.5 rounded-full bg-amber-50 px-1.5 py-px text-[11px] font-medium text-amber-800 dark:bg-amber-900/20 dark:text-amber-300">
            short recording
            <HelpTip topic="short recording">
              Rate and burst measures are unreliable below about 150 typed characters and 2 minutes of writing (Allen et al. 2016 studied 25-minute essays). Read them as rough context only.
            </HelpTip>
          </span>
        )}
      </div>
      <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-2 sm:grid-cols-3">
        <Stat
          label="Typing speed"
          value={`${s.wpm} wpm`}
          title={PROCESS_HELP.typingSpeed}
        />
        <Stat
          label="Active time"
          value={fmtDuration(s.activeMs)}
          title={PROCESS_HELP.activeTime}
        />
        <Stat
          label="Sittings"
          value={s.sittings > 1 ? `${s.sittings} · gap ${fmtDuration(s.longestGapMs)}` : '1'}
          title={PROCESS_HELP.sittings}
        />
        <Stat
          label="Typing bursts"
          value={s.pBurstCount > 0 ? `${s.pBurstCount} · ~${s.pBurstMeanChars} ch` : '—'}
          title={PROCESS_HELP.bursts}
        />
        <Stat
          label="Pauses ≥2 s"
          value={String(s.planningPauses)}
          title={PROCESS_HELP.pauses}
        />
        <Stat
          label="Non-linear edits"
          value={String(s.nonLinearEdits)}
          title={PROCESS_HELP.nonLinear}
        />
        <Stat
          label="Deleting edits"
          value={s.typedChars > 0 ? `${s.revisions} · ${(s.revisions / (s.typedChars / 100)).toFixed(1)}/100 ch` : String(s.revisions)}
          title={PROCESS_HELP.deletingEdits}
        />
        <Stat
          label="Active / elapsed"
          value={s.elapsedMs > 0 ? `${Math.round(Math.min(1, s.activeMs / s.elapsedMs) * 100)}%` : '—'}
          title={PROCESS_HELP.activeElapsed}
        />
        <Stat
          label="Left the tab"
          value={leftTabValue(s)}
          title={`Times the writing tab was hidden (switched tab, minimized, screen locked, or the page reloaded or closed) and total time away. A reload or a closed tab has no recorded return, so it adds no time away. Sessions recorded by builds before 2026-11-18 also counted the window losing focus${
            s.attentionDefinition === 'window_or_visibility' ? ', and this attempt was recorded by one'
              : s.attentionDefinition === 'mixed' ? ', and part of this attempt was recorded by one' : ''
          }. Context only — checking the assignment sheet and opening another tool look identical here.`}
        />
        {s.windowFocusLosses > 0 && (
          <Stat
            label="Window unfocused"
            value={`${s.windowFocusLosses}× · ${fmtDuration(s.windowAwayMs)}`}
            title="Times the browser window lost focus while the writing tab stayed visible, and that time (not counting any time the tab was also hidden). Weaker than Left the tab: OS dictation and voice typing, input tools such as emoji or language pickers, screen readers, password-manager prompts, clicks on the LMS page around the editor, and a window placed beside the browser all cause it. Secondary context only, never evidence of anything."
          />
        )}
      </div>
      {pauseParts.length > 0 && (
        <p className="mt-2 text-[11px] leading-snug text-slate-500 dark:text-slate-400">
          Pauses landed{' '}
          <span className="text-slate-700 dark:text-slate-200">{pauseParts.join(', ')}</span>.{' '}
          <HelpTip topic="pause locations">
            {PROCESS_HELP.pauseLocations}
          </HelpTip>
        </p>
      )}
    </div>
  )
}

/** One measure. `title` is its explanation, reachable by keyboard, touch and
 *  screen reader through the HelpTip (a bare title attribute is mouse-only). */
function Stat({ label, value, title }: { label: string; value: string; title: string }) {
  return (
    <div>
      <p className="flex items-center gap-0.5 text-[11px] uppercase tracking-wide text-slate-500 dark:text-slate-400">
        {label}
        <HelpTip topic={label}>{title}</HelpTip>
      </p>
      <p className="tabular-nums text-[13px] font-semibold text-slate-700 dark:text-slate-100">
        {value}
      </p>
    </div>
  )
}

export function ProcessParagraphTable({
  visible,
  composition,
}: {
  visible: ParagraphMetrics[]
  composition: Map<number, Record<Category, number>>
}) {
  return (
    <div className="border-t border-slate-100 px-1 py-1 pt-2 dark:border-slate-800">
      <SectionLabel className="pb-1.5">Per paragraph · {visible.length}</SectionLabel>
      <table className="w-full text-[11px]">
        <thead className="text-slate-500 dark:text-slate-400">
          <tr>
            <th scope="col" className="px-2 py-1 text-left font-medium">
              <span aria-hidden>¶</span><span className="sr-only">Paragraph</span>
            </th>
            <th scope="col" className="px-2 py-1 text-right font-medium">
              <span className="inline-flex items-center gap-0.5">
                Chars<HelpTip topic="Chars">Characters in this paragraph of the final text.</HelpTip>
              </span>
            </th>
            <th scope="col" className="px-2 py-1 text-right font-medium">
              <span className="inline-flex items-center gap-0.5">
                Edits<HelpTip topic="Edits">Deleting edits that landed in this paragraph: each typed edit that left the text shorter, and each undo or redo, counts once (the same count as the side panel's Deleting edits). Revision detail groups nearby deletions into revisions.</HelpTip>
              </span>
            </th>
            <th scope="col" className="px-2 py-1 text-left font-medium">
              <span className="inline-flex items-center gap-0.5">
                Mix<HelpTip topic="Mix">Where this paragraph's characters came from: blue typed, yellow Ask AI, orange cited paste, red uncited paste, gray unknown.</HelpTip>
              </span>
            </th>
            <th scope="col" className="px-2 py-1 text-right font-medium">
              <span className="inline-flex items-center gap-0.5">
                Uncited<HelpTip topic="Uncited">The share of the paragraph's characters that is uncited paste; the square darkens as it grows. Ask AI text and cited pastes never raise it. A check mark means the paragraph includes a cited source; a star means it includes Ask AI text.</HelpTip>
              </span>
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
          {visible.map((m, displayIdx) => {
            const comp = composition.get(m.idx)
            const total = comp ? CATEGORY_ORDER.reduce((n, c) => n + comp[c], 0) : 0
            const signal = comp ? paragraphSignal(comp) : 0
            const hasAi = (comp?.internal_ai ?? 0) > 0
            const hasAttr = (comp?.external_attributed ?? 0) > 0
            return (
              <tr key={m.idx} className="hover:bg-slate-50 dark:hover:bg-slate-800/60">
                <td className="px-2 py-1 tabular-nums text-slate-400">{displayIdx + 1}</td>
                <td className="px-2 py-1 text-right tabular-nums text-slate-700 dark:text-slate-200">
                  {m.charCount}
                </td>
                <td className="px-2 py-1 text-right tabular-nums text-slate-500">
                  {m.revisionCount}
                </td>
                <td className="px-2 py-1">
                  {comp && total > 0 ? (
                    <div
                      className="flex h-2 w-full min-w-[64px] overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800"
                      title={CATEGORY_ORDER.filter((c) => comp[c] > 0)
                        .map((c) => `${CATEGORY_META[c].short} ${sharePct(comp[c] / total)}%`)
                        .join(' · ')}
                    >
                      <span className="sr-only">
                        {CATEGORY_ORDER.filter((c) => comp[c] > 0)
                          .map((c) => `${CATEGORY_META[c].short} ${sharePct(comp[c] / total)}%`)
                          .join(', ')}
                      </span>
                      {CATEGORY_ORDER.map((c) =>
                        comp[c] > 0 ? (
                          <span
                            aria-hidden
                            key={c}
                            style={{
                              width: `${(comp[c] / total) * 100}%`,
                              backgroundColor: CATEGORY_META[c].color,
                            }}
                          />
                        ) : null,
                      )}
                    </div>
                  ) : (
                    <span className="text-slate-300 dark:text-slate-600">—</span>
                  )}
                </td>
                <td className="px-2 py-1 text-right">
                  <span className="inline-flex items-center gap-1">
                    <span
                      aria-hidden
                      className="inline-block h-3 w-3 rounded ring-1 ring-slate-200 dark:ring-slate-700"
                      style={{
                        backgroundColor: ['#F8FAFC', '#FEE2E2', '#FECACA', '#F87171', '#DC2626'][
                          signal
                        ],
                      }}
                    />
                    {/* By characters, like every other share in the report. */}
                    <span className="tabular-nums text-slate-600 dark:text-slate-300">
                      {comp && total > 0 ? `${sharePct(comp.external_unattributed / total)}%` : '—'}
                    </span>
                    {hasAttr && (
                      <span title="Includes a cited source" className="text-emerald-600 dark:text-emerald-400">
                        <span aria-hidden>✓</span><span className="sr-only">, includes a cited source</span>
                      </span>
                    )}
                    {hasAi && (
                      <span title="Includes text labelled Ask AI (the Ask AI section shows whether it matches a saved answer)" style={{ color: CATEGORY_META.internal_ai.color }}>
                        <span aria-hidden>✦</span><span className="sr-only">, includes Ask AI text</span>
                      </span>
                    )}
                  </span>
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
