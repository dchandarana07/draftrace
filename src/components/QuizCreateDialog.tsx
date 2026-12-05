/**
 * Instructor "New quiz" dialog — authoring the in-class pilot without Canvas
 * or curl. Two steps: the form, then the anonymous entry link ready to copy
 * onto a slide. Opinionated defaults (quiz mode, 15 min, ~300 words, 2
 * questions, published). Students read the data notice by default: blind mode
 * withholds it and is an explicit research choice, never pre-ticked. Ask AI
 * starts at Coach, or Off when the server says no AI provider is set up
 * (students would only meet an error). Publish state, the link, and a
 * replacement link stay manageable afterwards from the assignment list.
 */
import { useEffect, useId, useRef, useState } from 'react'
import { Check, Copy, Link2, Plus, Trash2, X } from '../ui/icons'
import { api, type InstructorAssignment } from '../lib/api'
import { friendlyError, validateQuizForm } from '../lib/instructorUi'
import { ASK_AI_SETTINGS, ASK_AI_SETTING_HELP, ASK_AI_SETTING_LABEL, askAiSettingPatch, type AskAiSetting } from '../lib/aiLevel'
import { when } from '../lib/dateFormat'

type Props = { onClose: () => void; onCreated: () => void }

/** Whether this server can answer Ask AI: `askAiAvailable` on /api/auth/me
 *  (read past the client type, which predates it). undefined when the server
 *  does not say or cannot be asked, so the dialog keeps its usual default. */
export async function askAiAvailability(me: () => Promise<object> = api.me): Promise<boolean | undefined> {
  try {
    const v = ((await me()) as { askAiAvailable?: unknown }).askAiAvailable
    return typeof v === 'boolean' ? v : undefined
  } catch {
    return undefined
  }
}

/** Where Tab should move focus inside a modal, or null to let the browser
 *  move it. Wraps at both ends, and pulls focus back in when it sits outside
 *  the dialog (on the page behind, or on body after the focused control was
 *  removed). */
export function trapTabTarget<T>(focusables: T[], active: T | null, inside: boolean, shift: boolean): T | null {
  if (focusables.length === 0) return null
  const first = focusables[0]
  const last = focusables[focusables.length - 1]
  if (!inside || active == null || !focusables.includes(active)) return shift ? last : first
  if (shift && active === first) return last
  if (!shift && active === last) return first
  return null
}

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

export function QuizCreateDialog({ onClose, onCreated }: Props) {
  const headingId = useId()
  const wordTargetHintId = useId()
  const panelRef = useRef<HTMLDivElement>(null)
  const titleRef = useRef<HTMLInputElement>(null)
  const copyRef = useRef<HTMLButtonElement>(null)
  const addQuestionRef = useRef<HTMLButtonElement>(null)
  /** Question to focus after one is removed (the removed one's button is gone). */
  const focusQuestion = useRef<number | null>(null)
  const [title, setTitle] = useState('')
  const [instructions, setInstructions] = useState(
    'Answer in your own words, based on your understanding of the lecture.',
  )
  const [questions, setQuestions] = useState<string[]>(['', ''])
  const [timeLimit, setTimeLimit] = useState<string>('15')
  const [wordTarget, setWordTarget] = useState<string>('300')
  // Off by default: a new quiz shows students the data notice (and the Ask AI
  // provider disclosure in it). Existing quizzes keep their own setting.
  const [blind, setBlind] = useState(false)
  // Off / Clarify only / Coach. Coach is today's assistant and the default
  // when this server has an AI provider.
  const [askAi, setAskAi] = useState<AskAiSetting>('coach')
  /** False only when the server says Ask AI has no provider here. */
  const [aiAvailable, setAiAvailable] = useState<boolean | undefined>(undefined)
  const askAiTouched = useRef(false)
  useEffect(() => {
    let live = true
    void askAiAvailability().then((available) => {
      if (!live) return
      setAiAvailable(available)
      // Never overrides a choice the instructor already made.
      if (available === false && !askAiTouched.current) setAskAi('off')
    })
    return () => { live = false }
  }, [])
  const askAiDefault: AskAiSetting = aiAvailable === false ? 'off' : 'coach'
  const [unlockAt, setUnlockAt] = useState('')
  const [lockAt, setLockAt] = useState('')
  // On by default: an unpublished quiz stays shut even after its open time
  // (the server checks published first), which surprised instructors in class.
  const [publishNow, setPublishNow] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [created, setCreated] = useState<InstructorAssignment | null>(null)
  const [copied, setCopied] = useState(false)

  // Focus starts on the title and goes back to whatever opened the dialog
  // ("New quiz") when it closes, including after a successful create.
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null
    titleRef.current?.focus()
    return () => { if (opener && opener.isConnected) opener.focus() }
  }, [])

  // Escape closes the dialog (not mid-save, so a create is never orphaned),
  // and Tab stays inside it. The focusable controls are read at key time:
  // questions come and go, and the form is replaced by the link step.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (!saving) {
          e.stopPropagation()
          onClose()
        }
        return
      }
      if (e.key !== 'Tab' || !panelRef.current) return
      const panel = panelRef.current
      const focusables = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE))
      const active = document.activeElement as HTMLElement | null
      const target = trapTabTarget(focusables, active, !!active && panel.contains(active), e.shiftKey)
      if (target) {
        e.preventDefault()
        target.focus()
      }
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [onClose, saving])

  // After a remove, focus the question that took its place (or Add question).
  useEffect(() => {
    const i = focusQuestion.current
    if (i == null) return
    focusQuestion.current = null
    const box = panelRef.current?.querySelector<HTMLTextAreaElement>(`textarea[data-question="${Math.min(i, questions.length - 1)}"]`)
    ;(box ?? addQuestionRef.current)?.focus()
  }, [questions])

  const create = async () => {
    const qs = questions.map((q) => q.trim()).filter(Boolean)
    const problem = validateQuizForm({ title, questions, timeLimit, wordTarget, unlockAt, lockAt })
    if (problem) {
      setError(problem)
      return
    }
    setSaving(true)
    setError('')
    try {
      const { assignment } = await api.createAssignment({
        title: title.trim(),
        instructions: instructions.trim() || null,
        mode: 'quiz',
        questions: qs.map((prompt) => ({ prompt })),
        timeLimitMin: Number(timeLimit),
        wordTarget: wordTarget ? Number(wordTarget) : null,
        blind,
        ...askAiSettingPatch(askAi),
        published: publishNow,
        // datetime-local values are local time; Date converts to a real instant.
        unlockAt: unlockAt ? new Date(unlockAt).toISOString() : null,
        lockAt: lockAt ? new Date(lockAt).toISOString() : null,
      })
      setCreated(assignment)
      onCreated()
      // The form (and the focused button) is replaced by the link step.
      window.setTimeout(() => copyRef.current?.focus(), 0)
    } catch (err) {
      setError(friendlyError((err as Error).message))
    } finally {
      setSaving(false)
    }
  }

  const link = created?.entryToken ? `${window.location.origin}/q/${created.entryToken}` : ''
  const heading = created ? 'Quiz created' : 'New in-class quiz'

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/40 p-4 pt-12" role="dialog" aria-modal="true" aria-labelledby={headingId}>
      <div ref={panelRef} className="w-full max-w-lg rounded-xl bg-white p-6 shadow-xl dark:bg-slate-900">
        <div className="flex items-start justify-between">
          <h2 id={headingId} className="text-base font-semibold">{heading}</h2>
          <button type="button" onClick={onClose} className="rounded-md p-1 text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800" title="Close" aria-label="Close">
            <X size={16} />
          </button>
        </div>

        {created ? (
          <div className="mt-4">
            <p className="text-sm text-slate-600 dark:text-slate-400">
              Share this link with the class (slide, QR code, or Canvas announcement). Students
              click it, type their name, and start — no account needed.
            </p>
            <div className="mt-3 flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5 dark:border-slate-700 dark:bg-slate-950">
              <Link2 size={14} className="shrink-0 text-slate-400" />
              <code className="min-w-0 flex-1 select-all truncate text-sm">{link}</code>
              <button
                ref={copyRef}
                type="button"
                aria-label={copied ? 'Copied' : 'Copy student link'}
                onClick={() => {
                  void navigator.clipboard.writeText(link).then(() => {
                    setCopied(true)
                    window.setTimeout(() => setCopied(false), 1500)
                  }).catch(() => undefined) // the link is selectable text right beside the button
                }}
                className="flex shrink-0 items-center gap-1 rounded-md border border-slate-300 px-2 py-1 text-xs font-medium hover:bg-white dark:border-slate-600 dark:hover:bg-slate-800"
              >
                {copied ? <Check size={12} /> : <Copy size={12} />} {copied ? 'Copied' : 'Copy'}
              </button>
            </div>
            {created.blind && (
              <p className="mt-3 rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-300">
                <span className="mr-1.5 rounded bg-slate-800 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-white dark:bg-slate-200 dark:text-slate-900">Blind</span>
                Students will not see the data notice for this quiz.
              </p>
            )}
            {created.published !== 'true' ? (
              <p className="mt-3 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-700 dark:border-amber-900/40 dark:bg-amber-900/20 dark:text-amber-300">
                Still unpublished — students who open the link cannot start until you publish it,
                even after the open time. Publish it from the assignment list when you are ready.
              </p>
            ) : (
              <p className="mt-3 text-xs text-slate-500 dark:text-slate-400">
                Published{created.unlockAt ? ` — students can start from ${when(created.unlockAt)}` : ' — students can start now'}.
                You can copy this link again, replace it, or unpublish the quiz from the assignment list.
              </p>
            )}
            <button
              type="button"
              onClick={onClose}
              className="mt-4 w-full rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white"
            >
              Done
            </button>
          </div>
        ) : (
          <div className="mt-4 space-y-4">
            <label className="block">
              <span className="text-xs font-medium text-slate-600 dark:text-slate-300">Title</span>
              <input
                ref={titleRef}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Quiz 1 — Prompting techniques"
                className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-950"
              />
            </label>

            <label className="block">
              <span className="text-xs font-medium text-slate-600 dark:text-slate-300">Instructions shown to students</span>
              <textarea
                value={instructions}
                onChange={(e) => setInstructions(e.target.value)}
                rows={2}
                className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-950"
              />
            </label>

            <div>
              <span className="text-xs font-medium text-slate-600 dark:text-slate-300">Questions</span>
              <div className="mt-1 space-y-2">
                {questions.map((q, i) => (
                  <div key={i} className="flex gap-2">
                    <textarea
                      value={q}
                      onChange={(e) => setQuestions(questions.map((v, j) => (j === i ? e.target.value : v)))}
                      rows={2}
                      data-question={i}
                      aria-label={`Question ${i + 1}`}
                      placeholder={`Question ${i + 1}`}
                      className="min-w-0 flex-1 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-950"
                    />
                    {questions.length > 1 && (
                      <button
                        type="button"
                        title={`Remove question ${i + 1}`}
                        aria-label={`Remove question ${i + 1}`}
                        onClick={() => {
                          focusQuestion.current = i
                          setQuestions(questions.filter((_, j) => j !== i))
                        }}
                        className="self-start rounded-md p-2 text-slate-400 hover:bg-slate-100 hover:text-red-600 dark:hover:bg-slate-800"
                      >
                        <Trash2 size={14} />
                      </button>
                    )}
                  </div>
                ))}
              </div>
              <button
                ref={addQuestionRef}
                type="button"
                onClick={() => setQuestions([...questions, ''])}
                className="mt-2 flex items-center gap-1 text-xs font-medium text-indigo-600 hover:text-indigo-700 dark:text-indigo-400"
              >
                <Plus size={12} /> Add question
              </button>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <label className="block">
                <span className="text-xs font-medium text-slate-600 dark:text-slate-300">Time limit (minutes)</span>
                <input
                  type="number"
                  min={1}
                  max={480}
                  value={timeLimit}
                  onChange={(e) => setTimeLimit(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-950"
                />
              </label>
              <label className="block">
                {/* One line, like the label beside it, so the two inputs line up. */}
                <span className="text-xs font-medium text-slate-600 dark:text-slate-300">Word target</span>
                <input
                  type="number"
                  min={1}
                  value={wordTarget}
                  onChange={(e) => setWordTarget(e.target.value)}
                  aria-describedby={wordTargetHintId}
                  className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-950"
                />
                <span id={wordTargetHintId} className="mt-1 block text-[11px] text-slate-500 dark:text-slate-400">For all answers together. Shown to students.</span>
              </label>
              <label className="block">
                <span className="text-xs font-medium text-slate-600 dark:text-slate-300">Opens at (optional)</span>
                <input
                  type="datetime-local"
                  value={unlockAt}
                  onChange={(e) => setUnlockAt(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-950"
                />
              </label>
              <label className="block">
                <span className="text-xs font-medium text-slate-600 dark:text-slate-300">Closes at (optional)</span>
                <input
                  type="datetime-local"
                  value={lockAt}
                  onChange={(e) => setLockAt(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm outline-none focus:border-indigo-500 dark:border-slate-700 dark:bg-slate-950"
                />
              </label>
            </div>

            <div className="space-y-2 rounded-lg border border-slate-200 p-3 dark:border-slate-700">
              <label className="flex items-start gap-2">
                <input type="checkbox" checked={blind} onChange={(e) => setBlind(e.target.checked)} className="mt-0.5" />
                <span className="text-xs text-slate-600 dark:text-slate-300">
                  <span className="font-medium">Blind mode (research only)</span> — students are not
                  shown the data notice, so the app does not tell them that their writing process is
                  recorded or that Ask AI questions and answers go to an outside AI provider. Use it
                  only for an approved data-collection study that tells students about the recording
                  another way. Leave it off for ordinary classes: students then read a short data
                  notice before they begin.
                </span>
              </label>
              <fieldset aria-describedby="quiz-askai-note">
                <legend className="text-xs font-medium text-slate-600 dark:text-slate-300">Ask AI</legend>
                <div className="mt-1 space-y-1">
                  {ASK_AI_SETTINGS.map((opt) => (
                    <label key={opt} className="flex items-start gap-2 pl-1">
                      <input
                        type="radio"
                        name="quiz-askai"
                        value={opt}
                        checked={askAi === opt}
                        onChange={() => { askAiTouched.current = true; setAskAi(opt) }}
                        className="mt-0.5"
                      />
                      <span className="text-xs text-slate-600 dark:text-slate-300">
                        <span className="font-medium">{ASK_AI_SETTING_LABEL[opt]}{opt === askAiDefault ? ' (default)' : ''}</span>
                        {' \u2014 '}{ASK_AI_SETTING_HELP[opt]}
                      </span>
                    </label>
                  ))}
                </div>
                <p id="quiz-askai-note" className="mt-1 pl-1 text-[11px] text-slate-500 dark:text-slate-400">
                  At every level the assistant refuses to write answers, and every prompt is saved. The
                  level is fixed once a student starts; you can still turn Ask AI off at any time.
                </p>
                {aiAvailable === false && (
                  <p role="status" className="mt-1 pl-1 text-[11px] text-amber-700 dark:text-amber-300">
                    Ask AI is not set up on this server (no AI provider is configured), so students
                    who open it would only see an error. It starts as Off here.
                  </p>
                )}
              </fieldset>
              <label className="flex items-start gap-2">
                <input type="checkbox" checked={publishNow} onChange={(e) => setPublishNow(e.target.checked)} className="mt-0.5" />
                <span className="text-xs text-slate-600 dark:text-slate-300">
                  <span className="font-medium">Publish</span> — students can start as soon as the
                  quiz is open (right away, or at the open time if you set one). Leave this off to
                  keep the quiz closed until you publish it from the assignment list; the open
                  time alone will not open an unpublished quiz.
                </span>
              </label>
            </div>

            {error && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{error}</p>}

            <div className="flex gap-2">
              <button
                type="button"
                disabled={saving}
                onClick={onClose}
                className="rounded-lg border border-slate-300 px-4 py-2.5 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() => void create()}
                className="flex-1 rounded-lg bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
              >
                {saving ? 'Creating…' : 'Create quiz & get link'}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
