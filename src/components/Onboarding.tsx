/**
 * First-run onboarding flows (production readiness).
 *
 * Role-segmented because the needs diverge sharply: the student's flow leads
 * with transparency ("this is YOUR evidence, not surveillance") and ends on an
 * explicit consent gate (the FERPA-meaningful moment for keystroke recording);
 * the instructor's flow teaches interpretation literacy ("signals, not a
 * verdict — investigate, then talk").
 *
 * The student flow ends on the data notice (src/lib/dataNotice.ts) and an
 * acknowledgement. Whether a student still needs it is decided per identity
 * by the server (useDataNotice), not by a browser flag, so a shared computer
 * asks every student; the acknowledgement is stored on the server and each
 * new session is stamped with it. The instructor flow is still shown once per
 * browser (localStorage flag).
 */
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { Shield, Eye, BarChart3, Scale, Clapperboard, MessageCircle, Code2, X } from '../ui/icons'
import { DataNotice } from './DataNotice'
import { CATEGORY_META } from '../lib/categories'
import { REVIEW_BAND_LABEL } from '../lib/verdict'

type Step = { icon: ReactNode; title: string; body: ReactNode; long?: boolean }

function useSeenOnce(key: string): [boolean, () => void] {
  const [seen, setSeen] = useState<boolean>(() => {
    try {
      return localStorage.getItem(key) === '1'
    } catch {
      return true // if storage is unavailable, don't nag
    }
  })
  const markSeen = () => {
    try {
      localStorage.setItem(key, '1')
    } catch {
      /* ignore */
    }
    setSeen(true)
  }
  return [seen, markSeen]
}

function OnboardingModal({
  steps,
  ctaLabel,
  onDone,
  onDismiss,
  requireConsent,
  consentLabel,
  accent,
}: {
  steps: Step[]
  ctaLabel: string
  onDone: () => void | Promise<void>
  onDismiss: () => void
  requireConsent?: boolean
  consentLabel?: string
  accent: string
}) {
  const [i, setI] = useState(0)
  const [consented, setConsented] = useState(false)
  const [busy, setBusy] = useState(false)
  const titleId = useId()
  const last = i === steps.length - 1
  const step = steps[i]
  const blocked = (last && requireConsent && !consented) || busy
  const finish = async () => {
    setBusy(true)
    try { await onDone() } finally { setBusy(false) }
  }
  // A modal: focus starts inside it and Tab cannot wander to the page behind.
  const dialogRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    dialogRef.current?.focus()
    return () => previous?.focus?.()
  }, [])
  const trapTab = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Tab' || !dialogRef.current) return
    const items = Array.from(dialogRef.current.querySelectorAll<HTMLElement>(
      'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ))
    if (items.length === 0) return
    const first = items[0], last = items[items.length - 1]
    const active = document.activeElement
    if (e.shiftKey && (active === first || active === dialogRef.current)) { e.preventDefault(); last.focus() }
    else if (!e.shiftKey && active === last) { e.preventDefault(); first.focus() }
  }

  return (
    // The overlay scrolls and the card is centred with auto margins, not
    // items-center: on a short screen (a phone held sideways, a short LMS
    // iframe) the card can be taller than the window, and the student cannot
    // skip this dialog, so "Start writing" must stay reachable by scrolling.
    <div className="fixed inset-0 z-[60] flex justify-center overflow-y-auto overscroll-contain bg-slate-900/50 px-4 py-4 backdrop-blur-sm dark:bg-slate-950/70">
      <div
        className="my-auto w-full max-w-md shrink-0 overflow-hidden rounded-2xl bg-white shadow-2xl ring-1 ring-slate-900/5 focus:outline-none dark:bg-slate-900 dark:ring-white/10"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        ref={dialogRef}
        tabIndex={-1}
        onKeyDown={trapTab}
      >
        <div className="flex items-center justify-between px-5 pt-4">
          <div className="flex gap-1.5">
            {steps.map((_, n) => (
              <span
                key={n}
                className={`h-1.5 rounded-full transition-all ${
                  n === i ? 'w-6' : 'w-1.5'
                }`}
                style={{ backgroundColor: n <= i ? accent : 'rgb(203 213 225)' }}
              />
            ))}
          </div>
          {!requireConsent && (
            <button
              type="button"
              onClick={onDismiss}
              title="Skip"
              aria-label="Skip introduction"
              className="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800"
            >
              <X size={16} />
            </button>
          )}
        </div>

        <div className="px-6 pb-2 pt-5 text-center">
          <div
            className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl"
            style={{ backgroundColor: `${accent}1a`, color: accent }}
          >
            {step.icon}
          </div>
          <h2 id={titleId} className="mt-3 text-base font-semibold text-slate-900 dark:text-slate-100">
            {step.title}
          </h2>
          {step.long ? (
            // Long content (the data notice) scrolls inside the dialog; the
            // region is focusable so it can be scrolled from the keyboard.
            // svh, not vh: iOS sizes vh against the toolbar-less viewport.
            <div
              tabIndex={0}
              role="region"
              aria-label={step.title}
              className="mt-3 max-h-[min(45svh,24rem)] overflow-y-auto rounded-lg text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-500"
            >
              {step.body}
            </div>
          ) : (
            <div className="mt-2 text-[13px] leading-relaxed text-slate-600 dark:text-slate-300">
              {step.body}
            </div>
          )}
        </div>

        {last && requireConsent && (
          <label className="mx-6 mt-2 flex items-start gap-2 rounded-lg border border-slate-200 bg-slate-50 p-3 text-[12px] text-slate-700 dark:border-slate-700 dark:bg-slate-800/60 dark:text-slate-200">
            <input
              type="checkbox"
              checked={consented}
              onChange={(e) => setConsented(e.target.checked)}
              className="mt-0.5 h-4 w-4 accent-violet-600"
            />
            <span>{consentLabel}</span>
          </label>
        )}

        <div className="flex items-center justify-between gap-2 px-6 py-4">
          <button
            type="button"
            onClick={() => setI((n) => Math.max(0, n - 1))}
            disabled={i === 0}
            className="rounded-md px-3 py-1.5 text-[13px] font-medium text-slate-500 disabled:opacity-0 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            Back
          </button>
          <button
            type="button"
            disabled={blocked}
            onClick={() => (last ? void finish() : setI((n) => n + 1))}
            className="rounded-lg px-4 py-2 text-[13px] font-semibold text-white shadow-sm transition disabled:cursor-not-allowed disabled:opacity-40"
            style={{ backgroundColor: accent }}
          >
            {last ? (busy ? 'Saving…' : ctaLabel) : 'Next'}
          </button>
        </div>
      </div>
    </div>
  )
}

/** `ai`: what the notice says about Ask AI (noticeSections): aiEnabled false
 *  leaves the section out (its 'off' wording, as on a quiz with Ask AI off),
 *  aiLevel 'clarify' says the draft is not sent. */
type NoticeAi = { aiEnabled?: boolean; aiLevel?: 'clarify' | 'coach' }
const studentSteps = (ai: NoticeAi): Step[] => [
  {
    icon: <Shield size={22} />,
    title: 'Your writing process is recorded',
    body: (
      <>
        This editor keeps a record of <em>how</em> your work comes together, not just the final
        text. Your instructor can replay it to understand your process, and it can help show that
        the work is your own. If you paste something in, you can say where it came from.
      </>
    ),
  },
  {
    icon: <Eye size={22} />,
    title: 'About your data',
    long: true,
    body: <DataNotice headingLevel={3} aiEnabled={ai.aiEnabled ?? true} aiLevel={ai.aiLevel} title="What is recorded, how it is used, who sees it, how long it is kept" />,
  },
]

// The tour names the report's own labels (CATEGORY_META, REVIEW_BAND_LABEL)
// rather than copies of them, so it cannot describe a report that no longer
// exists (test/onboardingTour.test.ts).
export const INSTRUCTOR_STEPS: Step[] = [
  {
    icon: <BarChart3 size={22} />,
    title: 'A record of how the text was written',
    body: (
      <>
        Each writing report has three views. <strong>Type Flow</strong> colours the final text by how it
        entered: {CATEGORY_META.typed.label}, {CATEGORY_META.internal_ai.label},{' '}
        {CATEGORY_META.external_attributed.label}, {CATEGORY_META.external_unattributed.label}, and{' '}
        {CATEGORY_META.residual.label} for text the recording cannot trace.{' '}
        <strong>Time Flow</strong> replays the writing. <strong>Comparisons</strong> sets the attempt beside
        the class and the student’s other work. These describe the <em>process</em>; they are never proof
        of misconduct on their own.
      </>
    ),
  },
  {
    icon: <Scale size={22} />,
    title: 'Review priority is advisory',
    body: (
      <>
        Each attempt gets a review priority from its share of uncited paste, from “{REVIEW_BAND_LABEL.fully_human}”
        to “{REVIEW_BAND_LABEL.copied}”, using thresholds you can change for each assignment. Quotations with a
        source and Ask AI text do not raise it. “{REVIEW_BAND_LABEL.insufficient}” means there was too little
        writing to say anything, not a concern. A priority is a reason to look closer, never a conclusion.
      </>
    ),
  },
  {
    icon: <Clapperboard size={22} />,
    title: 'Watch it get written',
    body: (
      <>
        The replay rebuilds the document from the recorded edits (the editor’s changes, sent in batches, not
        individual key presses), with chapters at long pauses, large pastes and large deletions. Text keeps
        the colour of its origin as it is moved.
      </>
    ),
  },
  {
    icon: <Code2 size={22} />,
    title: 'Coding assignments',
    body: (
      <>
        Coding assignments are marked <strong>Code</strong> in your assignment list. Opening one shows its own
        roster of attempts, and each attempt has its own report. The views above are for writing.
      </>
    ),
  },
  {
    icon: <MessageCircle size={22} />,
    title: 'Investigate, then talk',
    body: (
      <>
        If something looks off, open the replay and review the evidence — then have a conversation
        with the student. The tool informs that conversation; it doesn't replace it.
      </>
    ),
  },
]

/** `?welcome=1` in the URL force-replays onboarding even if already seen — handy
 * for demos/walkthroughs. (Once dismissed this session it stays closed.) */
function isForced(): boolean {
  try {
    return new URLSearchParams(window.location.search).has('welcome')
  } catch {
    return false
  }
}

/**
 * The student's first-run dialog, ending on the data notice. Controlled by
 * the caller (useDataNotice): `needed` comes from the server, per identity.
 * `?welcome=1` replays it for demos without recording anything new.
 */
export function StudentOnboarding({ needed, onAcknowledge, ai = {} }: { needed: boolean; onAcknowledge: () => Promise<void>; ai?: NoticeAi }) {
  const [closed, setClosed] = useState(false)
  const [forced] = useState(isForced)
  if (closed || (!needed && !forced)) return null
  const done = async () => {
    if (needed) await onAcknowledge()
    setClosed(true)
  }
  return (
    <OnboardingModal
      steps={studentSteps(ai)}
      ctaLabel="Start writing"
      accent="#7c3aed"
      requireConsent
      consentLabel="I've read what is recorded, how it is used, who can see it, and how long it is kept."
      onDone={done}
      onDismiss={() => setClosed(true)}
    />
  )
}

export function InstructorOnboarding() {
  const [seen, markSeen] = useSeenOnce('asu_onboarding_instructor_v1')
  const [closed, setClosed] = useState(false)
  if (closed || (seen && !isForced())) return null
  const done = () => {
    markSeen()
    setClosed(true)
  }
  return (
    <OnboardingModal
      steps={INSTRUCTOR_STEPS}
      ctaLabel="Got it"
      accent="#4f46e5"
      onDone={done}
      onDismiss={done}
    />
  )
}
