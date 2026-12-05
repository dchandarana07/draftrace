/**
 * Instructor dialog for creating or editing a coding assignment.
 *
 *   <CodeAssignmentDialog mode="create" onClose={...} onSaved={...} />
 *   <CodeAssignmentDialog mode="edit" assignmentId={id} onClose={...} onSaved={...} />
 *   <CodeAssignmentDialog mode="setup" assignmentId={id} initial={{ title }} onClose={...} onSaved={...} />
 *
 * Props
 *   mode          'create' | 'edit'.
 *   assignmentId  edit: the code assignment to load (GET /api/code/assignments/:id);
 *                 setup: the course's assignment (tied to Canvas) that becomes a
 *                 coding assignment (POST /api/code/assignments/:id/setup).
 *   initial       setup only: fields to start from (the Canvas title and dates).
 *   onClose()     the dialog wants to go away (Close, Cancel, Done, Escape, or
 *                 after an edit is saved). The parent unmounts it.
 *   onSaved(row)  optional; called once a save succeeds, with the assignment
 *                 row the server returned. Create mode then stays open on the
 *                 student link; edit mode calls onClose right after.
 *
 * The form rules live in ./assignmentForm.ts and match server/routes/code.ts,
 * so problems appear next to the field. Edit mode sends only what changed;
 * once students have started, the fields the server would refuse
 * (language, starter files, Run file, time limit) are shown read-only.
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { AlertTriangle, Check, Copy, Link2, Loader2, Lock, Play, Plus, Trash2, X } from '../ui/icons'
import { CodeApiError, codeApi, codeEntryLink } from './api'
import { LANGUAGE_NAME, type CodeAssignmentRow, type CodeLanguage } from './types'
import { when } from './format'
import {
  FORM_LIMITS,
  LANGUAGES,
  changeLanguage,
  emptyForm,
  fromServer,
  indentEdit,
  indentUnit,
  newId,
  nextFileName,
  nextTest,
  restoreLocked,
  sameForm,
  toBody,
  toUpdateBody,
  validate,
  warnings,
  type FormState,
  type StarterFile,
  type TestCase,
} from './assignmentForm'

export type CodeAssignmentDialogProps = {
  onClose: () => void
  onSaved?: (assignment: CodeAssignmentRow) => void
} & ({ mode: 'create' } | { mode: 'edit'; assignmentId: string } | { mode: 'setup'; assignmentId: string; initial?: Partial<FormState> })

type Phase = 'loading' | 'load-error' | 'form' | 'created'

const fieldBase =
  'w-full rounded-lg border bg-white px-3 py-2 text-sm text-slate-900 outline-none placeholder:text-slate-400 focus:border-indigo-500 disabled:cursor-not-allowed disabled:bg-slate-50 disabled:text-slate-500 dark:bg-slate-950 dark:text-slate-100 dark:placeholder:text-slate-600 dark:disabled:bg-slate-900 dark:disabled:text-slate-400'
const field = (invalid: boolean) =>
  `${fieldBase} ${invalid ? 'border-red-400 focus:border-red-500 dark:border-red-500/70' : 'border-slate-300 dark:border-slate-700'}`
const mono = 'font-mono text-[13px] leading-5'
const labelText = 'text-xs font-medium text-slate-600 dark:text-slate-300'
const hintText = 'mt-1 text-xs text-slate-500 dark:text-slate-400'
const quietButton =
  'inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-slate-500 hover:bg-slate-100 hover:text-slate-800 disabled:opacity-40 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100'
const addButton =
  'inline-flex items-center gap-1 text-xs font-medium text-indigo-600 hover:text-indigo-700 disabled:opacity-40 dark:text-indigo-400 dark:hover:text-indigo-300'

/** What to tell the instructor when a request fails. */
function readableError(err: unknown): string {
  if (err instanceof CodeApiError) {
    if (err.status === 413) return 'Too large to save. Shorten the largest starter files or tests.'
    if (err.status === 401) return 'You are signed out. Sign in again in another tab, then save here.'
    return err.message || `The server refused the request (${err.status}).`
  }
  if (err instanceof TypeError) return 'Could not reach the server. Check your connection and try again.'
  return (err as Error)?.message || 'Something went wrong. Try again.'
}

/** Same starter files and Run file, ignoring order. */
const sameStarter = (a: FormState, b: FormState) => {
  const key = (f: FormState) =>
    JSON.stringify([
      f.files.map((x) => [x.path.trim(), x.content]).sort((p, q) => (p[0] < q[0] ? -1 : p[0] > q[0] ? 1 : 0)),
      f.files.find((x) => x.id === f.entryId)?.path.trim(),
    ])
  return key(a) === key(b)
}

/** Arrow keys move the choice in a row of role="radio" buttons. */
function radioKeys(e: KeyboardEvent<HTMLElement>) {
  const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0
  if (!step) return
  const radios = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]:not(:disabled)'))
  const i = radios.indexOf(document.activeElement as HTMLButtonElement)
  if (i === -1) return
  e.preventDefault()
  const next = radios[(i + step + radios.length) % radios.length]
  next.focus()
  next.click()
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
const near = (n: number, limit: number) => n > limit * 0.8
/** Rows for a test's input/output box: its line count, within 2..8. */
const ioRows = (s: string) => Math.min(8, Math.max(2, s.replace(/\n$/, '').split('\n').length))

function FieldError({ id, text }: { id: string; text?: string }) {
  if (!text) return null
  return (
    <p id={id} className="mt-1 text-xs text-red-600 dark:text-red-400">
      {text}
    </p>
  )
}

function FieldWarning({ text }: { text?: string }) {
  if (!text) return null
  return <p className="mt-1 text-xs text-amber-700 dark:text-amber-400">{text}</p>
}

function Section({ title, intro, children }: { title: string; intro?: ReactNode; children: ReactNode }) {
  return (
    <section className="border-t border-slate-200 px-5 py-5 sm:px-6 dark:border-slate-800">
      <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">{title}</h3>
      {intro && <div className="mt-1 max-w-prose text-xs leading-5 text-slate-500 dark:text-slate-400">{intro}</div>}
      <div className="mt-4">{children}</div>
    </section>
  )
}

function StudentLink({ token }: { token: string }) {
  const link = codeEntryLink(token)
  const [copied, setCopied] = useState(false)
  return (
    <div className="flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 dark:border-slate-700 dark:bg-slate-950">
      <Link2 size={14} className="shrink-0 text-slate-400" aria-hidden />
      <code className="min-w-0 flex-1 truncate text-sm text-slate-800 dark:text-slate-200" title={link}>
        {link}
      </code>
      <button
        type="button"
        onClick={() => {
          navigator.clipboard
            ?.writeText(link)
            .then(() => {
              setCopied(true)
              window.setTimeout(() => setCopied(false), 1500)
            })
            .catch(() => window.prompt('Copy this link:', link))
        }}
        className="flex shrink-0 items-center gap-1 rounded-md border border-slate-300 bg-white px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
      >
        {copied ? <Check size={12} /> : <Copy size={12} />} {copied ? 'Copied' : 'Copy link'}
      </button>
    </div>
  )
}

export function CodeAssignmentDialog(props: CodeAssignmentDialogProps) {
  const { onClose, onSaved } = props
  const assignmentId = props.mode === 'edit' ? props.assignmentId : null
  /** Setup: the course's assignment this dialog turns into a coding assignment. */
  const setupId = props.mode === 'setup' ? props.assignmentId : null
  const setupInitial = props.mode === 'setup' ? props.initial : undefined

  const [phase, setPhase] = useState<Phase>(assignmentId ? 'loading' : 'form')
  // A course's assignment takes course launches only unless the instructor says otherwise.
  const [form, setForm] = useState<FormState>(() => (setupId ? { ...emptyForm('python'), lmsOnly: true, ...setupInitial } : emptyForm('python')))
  /** Tied to a course (setup, or an edit of such an assignment): the course-launch option applies. */
  const [lmsLinked, setLmsLinked] = useState(!!setupId)
  /** Edit mode: the form as loaded, to send only what changed. */
  const [loaded, setLoaded] = useState<FormState | null>(null)
  const [initial] = useState(() => form)
  const [row, setRow] = useState<CodeAssignmentRow | null>(null)
  const [attempts, setAttempts] = useState(0)
  const [loadError, setLoadError] = useState('')
  const [loadNotFound, setLoadNotFound] = useState(false)
  const [selectedFile, setSelectedFile] = useState(form.files[0]?.id ?? '')
  const [touched, setTouched] = useState<Set<string>>(() => new Set())
  const [submitted, setSubmitted] = useState(false)
  const [saving, setSaving] = useState(false)
  const [serverError, setServerError] = useState('')
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  /** Starter files the instructor edited but the server refused after a student started (409). */
  const [refusedFiles, setRefusedFiles] = useState<StarterFile[] | null>(null)
  const [publishing, setPublishing] = useState(false)

  const dialogRef = useRef<HTMLDivElement>(null)
  const pathRef = useRef<HTMLInputElement>(null)
  /** After Escape in the code editor, the next Tab moves focus instead of indenting. */
  const tabEscapes = useRef(false)

  const locked = attempts > 0
  const errors = useMemo(() => validate(form, { locked }), [form, locked])
  const warns = useMemo(() => warnings(form), [form])
  const errorCount = Object.keys(errors).length
  const show = (key: string) => (submitted || touched.has(key) ? errors[key] : undefined)
  const touch = (key: string) => setTouched((t) => (t.has(key) ? t : new Set(t).add(key)))
  /** Fields typed in since the dialog opened. A field's problems show once it
   *  was edited and then left, or after a save attempt; leaving an untouched
   *  field shows nothing (no layout jump under the pointer on the way out). */
  const edited = useRef(new Set<string>())
  const fieldOf = (target: EventTarget) => (target as HTMLElement).dataset?.field

  const updateBody = useMemo(() => (loaded ? toUpdateBody(form, loaded, { locked }) : null), [form, loaded, locked])
  const dirty =
    phase === 'form' && (assignmentId ? !!updateBody && Object.keys(updateBody).length > 0 : !sameForm(form, initial))

  /** Setup: coding assignments the instructor can read, to copy from. */
  const [sources, setSources] = useState<Array<{ id: string; title: string }>>([])
  const [source, setSource] = useState('')
  const [copying, setCopying] = useState(false)
  useEffect(() => {
    if (!setupId) return
    let live = true
    codeApi.codeAssignments().then((list) => live && setSources(list.filter((a) => a.id !== setupId)), () => {})
    return () => {
      live = false
    }
  }, [setupId])
  /** Take another assignment's content; keep this one's title, dates, publishing and course-launch choice. */
  async function copyFrom(id: string) {
    setSource(id)
    if (!id) return
    setCopying(true)
    setServerError('')
    try {
      const r = await codeApi.assignment(id)
      const from = fromServer(r.assignment, r.config)
      setForm((f) => ({
        ...from,
        title: f.title,
        opensAt: f.opensAt,
        closesAt: f.closesAt,
        published: f.published,
        lmsOnly: f.lmsOnly,
      }))
      setSelectedFile(from.files[0]?.id ?? '')
    } catch (err) {
      setServerError(readableError(err))
    } finally {
      setCopying(false)
    }
  }

  const loadSeq = useRef(0)
  async function load(id: string) {
    const seq = ++loadSeq.current
    setPhase('loading')
    try {
      const r = await codeApi.assignment(id)
      if (seq !== loadSeq.current) return
      const f = fromServer(r.assignment, r.config)
      setForm(f)
      setLoaded(f)
      setRow(r.assignment)
      setAttempts(r.attempts)
      setLmsLinked(r.lmsLinked === true)
      setSelectedFile(f.files[0]?.id ?? '')
      setPhase('form')
    } catch (err) {
      if (seq !== loadSeq.current) return
      setLoadError(
        err instanceof CodeApiError && err.status === 404
          ? 'It may have been deleted, or it belongs to another instructor.'
          : readableError(err),
      )
      setLoadNotFound(err instanceof CodeApiError && err.status === 404)
      setPhase('load-error')
    }
  }

  useEffect(() => {
    if (assignmentId) void load(assignmentId)
    return () => {
      loadSeq.current++
    }
  }, [assignmentId])

  // Focus: start inside the dialog, and give it back to whatever opened it.
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null
    if (!dialogRef.current?.contains(document.activeElement)) dialogRef.current?.focus()
    return () => {
      if (opener && document.contains(opener)) opener.focus()
    }
  }, [])
  // When the content is swapped (loaded, created) and focus fell out, bring it back.
  useEffect(() => {
    const el = dialogRef.current
    if (el && !el.contains(document.activeElement)) el.focus()
  }, [phase])

  // The page behind should not scroll under the dialog.
  useEffect(() => {
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = prev
    }
  }, [])

  const set = (patch: Partial<FormState>) => {
    setForm((f) => ({ ...f, ...patch }))
    setServerError('')
  }

  function requestClose() {
    if (saving) return
    if (dirty) setConfirmDiscard(true)
    else onClose()
  }

  /* ── starter files ── */

  const current = form.files.find((f) => f.id === selectedFile) ?? form.files[0]

  const updateFile = (id: string, patch: Partial<StarterFile>) =>
    set({ files: form.files.map((f) => (f.id === id ? { ...f, ...patch } : f)) })

  function addFile() {
    const file: StarterFile = { id: newId('f'), path: nextFileName(form.files, form.language), content: '' }
    set({ files: [...form.files, file] })
    setSelectedFile(file.id)
    requestAnimationFrame(() => {
      pathRef.current?.focus()
      pathRef.current?.select()
    })
  }

  function removeFile(id: string) {
    const i = form.files.findIndex((f) => f.id === id)
    const files = form.files.filter((f) => f.id !== id)
    const entryId = form.entryId === id ? (files[0]?.id ?? '') : form.entryId
    set({ files, entryId })
    setSelectedFile(files[Math.min(i, files.length - 1)]?.id ?? '')
  }

  function onCodeKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Escape') {
      if (!tabEscapes.current) {
        tabEscapes.current = true
        e.stopPropagation()
      }
      return
    }
    if (e.key !== 'Tab' || e.ctrlKey || e.metaKey || e.altKey) {
      tabEscapes.current = false
      return
    }
    if (tabEscapes.current) {
      tabEscapes.current = false
      return // let the browser move focus
    }
    const el = e.currentTarget
    if (el.readOnly) return
    e.preventDefault()
    const edit = indentEdit(el.value, el.selectionStart, el.selectionEnd, indentUnit(form.language), e.shiftKey)
    if (!edit) return
    el.setSelectionRange(edit.from, edit.to)
    // insertText keeps the browser's own undo history; it fires the input
    // event React's onChange listens to.
    const ok = document.execCommand('insertText', false, edit.insert)
    if (!ok) {
      const value = el.value.slice(0, edit.from) + edit.insert + el.value.slice(edit.to)
      updateFile(current.id, { content: value })
      requestAnimationFrame(() => el.setSelectionRange(edit.selStart, edit.selEnd))
      return
    }
    el.setSelectionRange(edit.selStart, edit.selEnd)
  }

  /* ── tests ── */

  const updateTest = (id: string, patch: Partial<TestCase>) =>
    set({ tests: form.tests.map((t) => (t.id === id ? { ...t, ...patch } : t)) })

  function addTest() {
    const t = nextTest(form.tests)
    set({ tests: [...form.tests, t] })
    requestAnimationFrame(() => document.getElementById(`test-${t.id}-stdin`)?.focus())
  }

  /* ── save ── */

  function revealFirstError() {
    const fileWithError = form.files.find((f) => errors[`file:${f.id}:path`] || errors[`file:${f.id}:content`])
    const currentHasError = current && (errors[`file:${current.id}:path`] || errors[`file:${current.id}:content`])
    if (fileWithError && !currentHasError) setSelectedFile(fileWithError.id)
    requestAnimationFrame(() => {
      const el = dialogRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')
      if (el) {
        el.focus({ preventScroll: true })
        el.scrollIntoView({ block: 'center', behavior: 'smooth' })
      }
    })
  }

  async function save() {
    setSubmitted(true)
    setServerError('')
    setConfirmDiscard(false)
    if (errorCount) {
      revealFirstError()
      return
    }
    setSaving(true)
    try {
      if (setupId) {
        const r = await codeApi.setupAssignment(setupId, toBody(form))
        onSaved?.(r.assignment)
        onClose()
      } else if (!assignmentId) {
        const r = await codeApi.createAssignment(toBody(form))
        setRow(r.assignment)
        setPhase('created')
        onSaved?.(r.assignment)
      } else {
        if (!updateBody || Object.keys(updateBody).length === 0) {
          onClose()
          return
        }
        const r = await codeApi.updateAssignment(assignmentId, updateBody)
        onSaved?.(r.assignment)
        onClose()
      }
    } catch (err) {
      const message = readableError(err)
      if (assignmentId && err instanceof CodeApiError && err.code === 'attempts_exist') {
        // A student started between loading and saving.
        try {
          const r = await codeApi.assignment(assignmentId)
          const fresh = fromServer(r.assignment, r.config)
          setLoaded(fresh)
          setAttempts(Math.max(1, r.attempts))
          if (!sameStarter(form, fresh)) setRefusedFiles(form.files)
          setForm((f) => restoreLocked(f, fresh))
          setSelectedFile(fresh.files[0]?.id ?? '')
          setServerError(`${message} Those fields are back to their saved values. Save again to keep your other changes.`)
        } catch {
          setAttempts((n) => Math.max(1, n))
          setServerError(message)
        }
      } else {
        setServerError(message || 'Saving failed. Try again.')
      }
    } finally {
      setSaving(false)
    }
  }

  async function publishCreated() {
    if (!row) return
    setPublishing(true)
    setServerError('')
    try {
      const r = await codeApi.updateAssignment(row.id, { published: true })
      setRow(r.assignment)
      onSaved?.(r.assignment)
    } catch (err) {
      setServerError(readableError(err))
    } finally {
      setPublishing(false)
    }
  }

  /** Keep Tab inside the dialog while it is open. */
  function trapTab(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key !== 'Tab' || e.defaultPrevented || !dialogRef.current) return
    const items = Array.from(
      dialogRef.current.querySelectorAll<HTMLElement>('button, input, textarea, select, a[href], [tabindex]:not([tabindex="-1"])'),
    ).filter((el) => !(el as HTMLButtonElement).disabled && el.offsetParent !== null)
    if (!items.length) return
    const first = items[0]
    const last = items[items.length - 1]
    const active = document.activeElement
    if (e.shiftKey && (active === first || active === dialogRef.current)) {
      e.preventDefault()
      last.focus()
    } else if (!e.shiftKey && active === last) {
      e.preventDefault()
      first.focus()
    }
  }

  /* ── render ── */

  const heading =
    phase === 'created' ? 'Assignment created' : assignmentId ? 'Edit coding assignment' : setupId ? 'Set up the coding assignment' : 'New coding assignment'

  const visibleTests = form.tests.filter((t) => !t.hidden).length
  const hiddenTests = form.tests.length - visibleTests
  const totalChars = form.files.reduce((n, f) => n + f.content.length, 0)
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'local time'

  return (
    <div
      className="fixed inset-0 z-50 overflow-y-auto bg-slate-900/40 px-2 pt-2 sm:px-4 sm:pt-10"
      onKeyDown={(e) => {
        trapTab(e)
        if (e.key === 'Escape') {
          e.stopPropagation()
          if (confirmDiscard) setConfirmDiscard(false)
          else if (phase === 'created') onClose()
          else requestClose()
        }
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="code-dialog-title"
        tabIndex={-1}
        onInputCapture={(e) => {
          const key = fieldOf(e.target)
          if (key) edited.current.add(key)
        }}
        onBlurCapture={(e) => {
          const key = fieldOf(e.target)
          if (key && edited.current.has(key)) touch(key)
        }}
        className="mx-auto mb-2 w-full max-w-3xl rounded-xl bg-white outline-none sm:mb-10 text-slate-900 shadow-xl dark:bg-slate-900 dark:text-slate-100"
      >
        <header className="flex items-start justify-between gap-4 px-5 pb-4 pt-5 sm:px-6">
          <div className="min-w-0">
            <h2 id="code-dialog-title" className="text-base font-semibold">
              {heading}
            </h2>
            {phase === 'form' && assignmentId && row && (
              <p className="mt-0.5 truncate text-xs text-slate-500 dark:text-slate-400">{row.title}</p>
            )}
          </div>
          <button
            type="button"
            onClick={() => (phase === 'created' ? onClose() : requestClose())}
            className="rounded-md p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200 dark:text-slate-400"
            aria-label="Close"
            title="Close"
          >
            <X size={16} />
          </button>
        </header>

        {phase === 'loading' && (
          <div className="flex items-center gap-2 border-t border-slate-200 px-6 py-10 text-sm text-slate-500 dark:border-slate-800 dark:text-slate-400">
            <Loader2 size={16} className="animate-spin" /> Loading the assignment…
          </div>
        )}

        {phase === 'load-error' && (
          <div className="border-t border-slate-200 px-6 py-8 dark:border-slate-800">
            <p className="text-sm text-slate-700 dark:text-slate-300">This assignment could not be loaded.</p>
            <p className="mt-1 text-sm text-slate-500 dark:text-slate-400" role="alert">
              {loadError}
            </p>
            <div className="mt-4 flex gap-2">
              {!loadNotFound && (
                <button
                  type="button"
                  onClick={() => assignmentId && void load(assignmentId)}
                  className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700"
                >
                  Try again
                </button>
              )}
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg border border-slate-300 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                Close
              </button>
            </div>
          </div>
        )}

        {phase === 'created' && row && (
          <div className="border-t border-slate-200 px-5 py-5 sm:px-6 dark:border-slate-800">
            <p className="text-sm text-slate-600 dark:text-slate-400">
              Share this link with students. They open it, type their name and start working in the browser. They do
              not need an account.
            </p>
            {row.entryToken && (
              <div className="mt-3">
                <StudentLink token={row.entryToken} />
              </div>
            )}
            {row.published === 'false' ? (
              <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 dark:border-amber-900/40 dark:bg-amber-900/20">
                <p className="min-w-0 flex-1 basis-60 text-xs text-amber-800 dark:text-amber-300">
                  Not published yet. Students who open the link cannot start until you publish it.
                </p>
                <button
                  type="button"
                  disabled={publishing}
                  onClick={() => void publishCreated()}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-amber-300 bg-white px-2.5 py-1 text-xs font-medium text-amber-900 hover:bg-amber-100 disabled:opacity-50 dark:border-amber-800 dark:bg-transparent dark:text-amber-200 dark:hover:bg-amber-900/40"
                >
                  {publishing && <Loader2 size={12} className="animate-spin" />}
                  {publishing ? 'Publishing…' : 'Publish now'}
                </button>
              </div>
            ) : (
              <p className="mt-3 text-xs text-slate-500 dark:text-slate-400" role="status">
                Published.{' '}
                {row.unlockAt && new Date(row.unlockAt).getTime() > Date.now()
                  ? `Students can start from ${when(row.unlockAt)}.`
                  : 'Students can start now.'}
              </p>
            )}
            {serverError && (
              <p role="alert" className="mt-3 text-xs text-red-600 dark:text-red-400">
                {serverError}
              </p>
            )}
            <button
              type="button"
              onClick={onClose}
              autoFocus
              className="mt-5 w-full rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white"
            >
              Done
            </button>
          </div>
        )}

        {phase === 'form' && (
          <>
            {setupId && sources.length > 0 && (
              <div className="px-5 pb-4 sm:px-6">
                <label className={labelText} htmlFor="code-setup-source">Start from one of your coding assignments (optional)</label>
                <select
                  id="code-setup-source"
                  value={source}
                  disabled={copying}
                  onChange={(e) => void copyFrom(e.target.value)}
                  className={`${field(false)} mt-1`}
                >
                  <option value="">A new coding assignment</option>
                  {sources.map((a) => (
                    <option key={a.id} value={a.id}>{a.title}</option>
                  ))}
                </select>
                <p className={hintText}>Copies its instructions, starter files, tests and settings. Its attempts stay with it.</p>
              </div>
            )}
            {assignmentId && row?.entryToken && (
              <div className="px-5 pb-4 sm:px-6">
                <StudentLink token={row.entryToken} />
              </div>
            )}

            {locked && (
              <div className="mx-5 mb-4 flex gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5 text-xs leading-5 text-slate-700 sm:mx-6 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-300">
                <Lock size={14} className="mt-0.5 shrink-0 text-slate-500" aria-hidden />
                <p>
                  {plural(attempts, 'student has', 'students have')} started, so the language, starter files, Run file
                  and time limit can no longer change. Everything else can.
                </p>
              </div>
            )}

            {refusedFiles && (
              <details className="mx-5 mb-4 rounded-lg border border-slate-200 px-3 py-2 text-xs sm:mx-6 dark:border-slate-700">
                <summary className="cursor-pointer font-medium text-slate-700 dark:text-slate-300">
                  Your edited starter files were not saved. Open to copy them.
                </summary>
                <div className="mt-2 space-y-2">
                  {refusedFiles.map((f) => (
                    <label key={f.id} className="block">
                      <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400">{f.path}</span>
                      <textarea
                        readOnly
                        value={f.content}
                        rows={Math.min(10, f.content.split('\n').length + 1)}
                        wrap="off"
                        className={`mt-0.5 ${field(false)} ${mono}`}
                      />
                    </label>
                  ))}
                </div>
              </details>
            )}

            <fieldset disabled={saving} className="m-0 min-w-0 border-0 p-0">
              {/* ── basics ── */}
              <div className="space-y-4 border-t border-slate-200 px-5 py-5 sm:px-6 dark:border-slate-800">
                <label className="block">
                  <span className={labelText}>Title</span>
                  <input
                    value={form.title}
                    onChange={(e) => set({ title: e.target.value })}
                    data-field="title"
                    autoFocus={!assignmentId}
                    maxLength={FORM_LIMITS.titleChars + 50}
                    placeholder="Lab 3: Word frequencies"
                    aria-invalid={!!show('title')}
                    aria-describedby="err-title"
                    className={`mt-1 ${field(!!show('title'))}`}
                  />
                  <FieldError id="err-title" text={show('title')} />
                </label>

                <label className="block">
                  <span className={labelText}>Instructions shown to students</span>
                  <textarea
                    value={form.instructions}
                    onChange={(e) => set({ instructions: e.target.value })}
                    data-field="instructions"
                    rows={4}
                    placeholder="What the program should do, what input it gets and what it should print."
                    aria-invalid={!!errors.instructions}
                    aria-describedby="err-instructions"
                    className={`mt-1 ${field(!!errors.instructions)} leading-6`}
                  />
                  <FieldError id="err-instructions" text={errors.instructions} />
                  {!errors.instructions && near(form.instructions.length, FORM_LIMITS.instructionsChars) && (
                    <p className={hintText}>
                      {form.instructions.length.toLocaleString()} of {FORM_LIMITS.instructionsChars.toLocaleString()} characters
                    </p>
                  )}
                </label>
              </div>

              {/* ── language and starter files ── */}
              <Section
                title="Language and starter files"
                intro={
                  locked
                    ? 'Fixed now that students have started. Every student began from these files.'
                    : 'Every student starts from these files. Run executes the file marked with the play icon.'
                }
              >
                <div>
                  <span className={`block ${labelText}`} id="lang-label">
                    Language
                  </span>
                  <div
                    role="radiogroup"
                    onKeyDown={radioKeys}
                    aria-labelledby="lang-label"
                    className="mt-1 inline-flex rounded-lg border border-slate-300 p-0.5 dark:border-slate-700"
                  >
                    {LANGUAGES.map((lang: CodeLanguage) => {
                      const on = form.language === lang
                      return (
                        <button
                          key={lang}
                          type="button"
                          role="radio"
                          aria-checked={on}
                          tabIndex={on ? 0 : -1}
                          disabled={locked}
                          onClick={() => {
                            const next = changeLanguage(form, lang)
                            set(next)
                            if (next.files !== form.files) setSelectedFile(next.files[0].id)
                          }}
                          className={`rounded-md px-3 py-1.5 text-sm font-medium transition-colors disabled:cursor-not-allowed ${
                            on
                              ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                              : 'text-slate-600 hover:bg-slate-100 disabled:hover:bg-transparent dark:text-slate-300 dark:hover:bg-slate-800'
                          } ${locked && !on ? 'opacity-50' : ''}`}
                        >
                          {LANGUAGE_NAME[lang]}
                        </button>
                      )
                    })}
                  </div>
                </div>

                <div className="mt-4 overflow-hidden rounded-lg border border-slate-300 dark:border-slate-700">
                  <div className="flex items-stretch border-b border-slate-200 bg-slate-50 dark:border-slate-700 dark:bg-slate-950">
                    <div role="tablist" aria-label="Starter files" className="flex min-w-0 flex-1 overflow-x-auto">
                      {form.files.map((f) => {
                        const on = current?.id === f.id
                        const bad = !!(errors[`file:${f.id}:path`] || errors[`file:${f.id}:content`])
                        return (
                          <button
                            key={f.id}
                            type="button"
                            role="tab"
                            id={`tab-${f.id}`}
                            aria-controls="starter-panel"
                            aria-selected={on}
                            onClick={() => setSelectedFile(f.id)}
                            className={`-mb-px flex shrink-0 items-center gap-1.5 border-b-2 px-3 py-2 font-mono text-xs ${
                              on
                                ? 'border-indigo-500 bg-white text-slate-900 dark:bg-slate-900 dark:text-slate-100'
                                : 'border-transparent text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200'
                            } ${bad ? 'text-red-600 dark:text-red-400' : ''}`}
                          >
                            {f.id === form.entryId && (
                              <>
                                <Play size={10} className="shrink-0 text-indigo-600 dark:text-indigo-400" aria-hidden />
                                <span className="sr-only">Run file:</span>
                              </>
                            )}
                            <span className="max-w-[14rem] truncate">{f.path.trim() || 'untitled'}</span>
                            {bad && (
                              <>
                                <span className="h-1.5 w-1.5 rounded-full bg-red-500" aria-hidden />
                                <span className="sr-only">(has a problem)</span>
                              </>
                            )}
                          </button>
                        )
                      })}
                    </div>
                    {!locked && (
                      <button
                        type="button"
                        onClick={addFile}
                        disabled={form.files.length >= FORM_LIMITS.files}
                        className="flex shrink-0 items-center gap-1 border-l border-slate-200 px-3 text-xs font-medium text-indigo-600 hover:bg-white disabled:opacity-40 dark:border-slate-700 dark:text-indigo-400 dark:hover:bg-slate-900"
                      >
                        <Plus size={12} /> Add file
                      </button>
                    )}
                  </div>

                  {current ? (
                    <div role="tabpanel" id="starter-panel" aria-labelledby={`tab-${current.id}`}>
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2">
                        <label className="flex min-w-0 flex-1 basis-56 items-center gap-2">
                          <span className="shrink-0 text-xs text-slate-500 dark:text-slate-400">Path</span>
                          <input
                            ref={pathRef}
                            value={current.path}
                            disabled={locked}
                            onChange={(e) => updateFile(current.id, { path: e.target.value })}
                            data-field={`file:${current.id}:path`}
                            spellCheck={false}
                            autoCapitalize="off"
                            autoCorrect="off"
                            aria-invalid={!!show(`file:${current.id}:path`)}
                            aria-describedby={`err-path-${current.id}`}
                            className={`${field(!!show(`file:${current.id}:path`))} ${mono} py-1`}
                          />
                        </label>
                        <div className="flex items-center gap-1">
                          {current.id === form.entryId ? (
                            <span className="inline-flex items-center gap-1 px-2 py-1 text-xs text-slate-500 dark:text-slate-400">
                              <Play size={12} className="text-indigo-600 dark:text-indigo-400" aria-hidden /> Run file
                            </span>
                          ) : (
                            <button
                              type="button"
                              disabled={locked}
                              onClick={() => set({ entryId: current.id })}
                              className={quietButton}
                            >
                              <Play size={12} /> Make this the Run file
                            </button>
                          )}
                          {!locked && (
                            <button
                              type="button"
                              onClick={() => removeFile(current.id)}
                              disabled={form.files.length <= 1}
                              className={`${quietButton} hover:text-red-600 dark:hover:text-red-400`}
                              title={form.files.length <= 1 ? 'An assignment needs at least one file' : `Remove ${current.path.trim()}`}
                            >
                              <Trash2 size={12} /> Remove
                            </button>
                          )}
                        </div>
                      </div>
                      {show(`file:${current.id}:path`) && (
                        <div className="-mt-1 px-3 pb-2">
                          <FieldError id={`err-path-${current.id}`} text={show(`file:${current.id}:path`)} />
                        </div>
                      )}
                      <textarea
                        key={current.id}
                        value={current.content}
                        readOnly={locked}
                        onChange={(e) => updateFile(current.id, { content: e.target.value })}
                        onKeyDown={onCodeKeyDown}
                        onBlur={() => {
                          tabEscapes.current = false
                        }}
                        spellCheck={false}
                        autoCapitalize="off"
                        autoCorrect="off"
                        wrap="off"
                        aria-label={`Contents of ${current.path.trim() || 'the file'}`}
                        aria-invalid={!!errors[`file:${current.id}:content`]}
                        className={`block h-72 w-full resize-y border-t border-slate-200 bg-white px-3 py-2.5 text-slate-900 outline-none focus:shadow-[inset_0_0_0_2px_rgb(99_102_241)] dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 ${mono} ${
                          locked ? 'text-slate-600 dark:text-slate-400' : ''
                        }`}
                        style={{ tabSize: indentUnit(form.language).length }}
                      />
                      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 px-3 py-1.5 text-[11px] text-slate-500 dark:border-slate-700 dark:text-slate-400">
                        <span>
                          {locked ? 'Read only.' : 'Tab indents. Press Esc, then Tab, to move to the next field.'}
                        </span>
                        <span className={near(current.content.length, FORM_LIMITS.fileChars) ? '' : 'hidden sm:inline'}>
                          {current.content ? plural(current.content.split('\n').length, 'line') : 'Empty file'}
                          {near(current.content.length, FORM_LIMITS.fileChars) &&
                            ` · ${current.content.length.toLocaleString()} of ${FORM_LIMITS.fileChars.toLocaleString()} characters`}
                        </span>
                      </div>
                    </div>
                  ) : (
                    <p className="px-3 py-6 text-sm text-slate-500 dark:text-slate-400">No files. Add one to continue.</p>
                  )}
                </div>
                {current && <FieldError id={`err-content-${current.id}`} text={errors[`file:${current.id}:content`]} />}
                <FieldError id="err-files" text={errors.files} />
                <FieldError id="err-entry" text={show('entry')} />
                <FieldError id="err-size" text={errors.size} />
                {!errors.entry && <FieldWarning text={warns.entry} />}
                {!errors.files && near(totalChars, FORM_LIMITS.starterChars) && (
                  <p className={hintText}>
                    {totalChars.toLocaleString()} of {FORM_LIMITS.starterChars.toLocaleString()} characters across all files
                  </p>
                )}
              </Section>

              {/* ── tests ── */}
              <Section
                title="Tests"
                intro={
                  <>
                    <p>
                      Each test is an input for the program and the output it should print. Optional.
                    </p>
                    <p className="mt-1">
                      <span className="font-medium text-slate-700 dark:text-slate-300">Visible</span> tests are part of
                      the student&apos;s workspace, so they double as examples of what you expect.{' '}
                      <span className="font-medium text-slate-700 dark:text-slate-300">Hidden</span> tests are never sent
                      to students.
                    </p>
                  </>
                }
              >
                {form.tests.length > 0 && (
                  <ol className="space-y-3">
                    {form.tests.map((t, i) => {
                      const nameErr = show(`test:${t.id}:name`)
                      return (
                        <li
                          key={t.id}
                          className={`rounded-lg border p-3 ${
                            t.hidden
                              ? 'border-dashed border-slate-300 bg-slate-50/60 dark:border-slate-700 dark:bg-slate-950/50'
                              : 'border-slate-200 dark:border-slate-700'
                          }`}
                        >
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="w-5 shrink-0 text-xs tabular-nums text-slate-500 dark:text-slate-400">{i + 1}</span>
                            <input
                              value={t.name}
                              onChange={(e) => updateTest(t.id, { name: e.target.value })}
                              data-field={`test:${t.id}:name`}
                              aria-label={`Name of test ${i + 1}`}
                              aria-invalid={!!nameErr}
                              aria-describedby={`err-test-${t.id}`}
                              className={`min-w-0 flex-1 basis-40 ${field(!!nameErr)} py-1.5`}
                            />
                            <div
                              role="radiogroup"
                              onKeyDown={radioKeys}
                              aria-label={`Who sees test ${i + 1}`}
                              className="inline-flex shrink-0 rounded-md border border-slate-300 p-0.5 text-xs dark:border-slate-700"
                            >
                              {[false, true].map((hidden) => (
                                <button
                                  key={String(hidden)}
                                  type="button"
                                  role="radio"
                                  aria-checked={t.hidden === hidden}
                                  tabIndex={t.hidden === hidden ? 0 : -1}
                                  onClick={() => updateTest(t.id, { hidden })}
                                  className={`inline-flex items-center gap-1 rounded px-2 py-1 font-medium ${
                                    t.hidden === hidden
                                      ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                                      : 'text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800'
                                  }`}
                                >
                                  {hidden ? 'Hidden' : 'Visible'}
                                </button>
                              ))}
                            </div>
                            <button
                              type="button"
                              onClick={() => set({ tests: form.tests.filter((x) => x.id !== t.id) })}
                              className="shrink-0 rounded-md p-1.5 text-slate-500 hover:bg-slate-100 hover:text-red-600 dark:hover:bg-slate-800 dark:hover:text-red-400 dark:text-slate-400"
                              aria-label={`Remove test ${i + 1}`}
                              title="Remove test"
                            >
                              <Trash2 size={14} />
                            </button>
                          </div>
                          {nameErr && (
                            <div className="pl-7">
                              <FieldError id={`err-test-${t.id}`} text={nameErr} />
                            </div>
                          )}
                          <div className="mt-2 grid gap-2 sm:grid-cols-2 sm:pl-7">
                            <label className="block min-w-0">
                              <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">Input (stdin)</span>
                              <textarea
                                id={`test-${t.id}-stdin`}
                                value={t.stdin}
                                onChange={(e) => updateTest(t.id, { stdin: e.target.value })}
                                rows={Math.max(ioRows(t.stdin), ioRows(t.expected))}
                                wrap="off"
                                spellCheck={false}
                                placeholder="No input"
                                aria-invalid={!!errors[`test:${t.id}:stdin`]}
                                aria-describedby={`err-stdin-${t.id}`}
                                className={`mt-0.5 resize-y ${field(!!errors[`test:${t.id}:stdin`])} ${mono}`}
                              />
                              <FieldError id={`err-stdin-${t.id}`} text={errors[`test:${t.id}:stdin`]} />
                            </label>
                            <label className="block min-w-0">
                              <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">Expected output</span>
                              <textarea
                                value={t.expected}
                                onChange={(e) => updateTest(t.id, { expected: e.target.value })}
                                rows={Math.max(ioRows(t.stdin), ioRows(t.expected))}
                                wrap="off"
                                spellCheck={false}
                                placeholder="No output"
                                aria-invalid={!!errors[`test:${t.id}:expected`]}
                                aria-describedby={`err-expected-${t.id}`}
                                className={`mt-0.5 resize-y ${field(!!errors[`test:${t.id}:expected`])} ${mono}`}
                              />
                              <FieldError id={`err-expected-${t.id}`} text={errors[`test:${t.id}:expected`]} />
                            </label>
                          </div>
                        </li>
                      )
                    })}
                  </ol>
                )}
                <div className={`flex flex-wrap items-center gap-x-4 gap-y-1 ${form.tests.length ? 'mt-3' : ''}`}>
                  <button type="button" onClick={addTest} disabled={form.tests.length >= FORM_LIMITS.tests} className={addButton}>
                    <Plus size={12} /> Add test
                  </button>
                  {form.tests.length > 0 && (
                    <span className="text-xs text-slate-500 dark:text-slate-400">
                      {visibleTests} visible, {hiddenTests} hidden
                      {form.tests.length >= FORM_LIMITS.tests && ` · ${FORM_LIMITS.tests} is the most allowed`}
                    </span>
                  )}
                </div>
                <FieldError id="err-tests" text={errors.tests} />
              </Section>

              {/* ── timing and access ── */}
              <Section title="Timing and access">
                <div className="grid gap-4 sm:grid-cols-2">
                  <NumberField
                    label="Run time limit"
                    unit="seconds"
                    value={form.runSeconds}
                    onChange={(runSeconds) => set({ runSeconds })}
                    error={show('runSeconds')}
                    hint="A single run that takes longer is stopped."
                    id="runSeconds"
                  />
                  <NumberField
                    label="Time limit per student (optional)"
                    unit="minutes"
                    value={form.timeLimit}
                    onChange={(timeLimit) => set({ timeLimit })}
                    error={show('timeLimit')}
                    hint={
                      locked
                        ? 'Fixed now that students have started.'
                        : 'Counted from when each student starts, and cut short by the closing time. Empty means no limit.'
                    }
                    disabled={locked}
                    placeholder="No limit"
                    id="timeLimit"
                  />
                  <DateField
                    label="Opens (optional)"
                    value={form.opensAt}
                    onChange={(opensAt) => set({ opensAt })}
                    error={show('opensAt')}
                    hint="Before this, the link shows when it opens."
                    id="opensAt"
                  />
                  <DateField
                    label="Closes (optional)"
                    value={form.closesAt}
                    onChange={(closesAt) => set({ closesAt })}
                    error={show('closesAt') ?? errors.closesAt}
                    warning={warns.closesAt}
                    hint={
                      locked && form.timeLimit
                        ? 'Work still open is submitted automatically after this. Moving it later does not add time for students already on the time limit.'
                        : 'Nobody can start after this, and work still open is submitted automatically.'
                    }
                    id="closesAt"
                  />
                </div>

                <p className={hintText}>Times are in your time zone ({timeZone}).</p>

                <div className="mt-5 space-y-3">
                  <Toggle
                    checked={form.reflection}
                    onChange={(reflection) => set({ reflection })}
                    label="Ask for a reflection at submit"
                    hint="Students write a few sentences about their work when they submit. It is saved with their record."
                  />
                  <Toggle
                    checked={form.published}
                    onChange={(published) => set({ published })}
                    label={assignmentId ? 'Published' : 'Publish now'}
                    hint="Students can start only once it is published. To open at a set time, publish and set an opening time."
                  />
                  {lmsLinked && (
                    <Toggle
                      checked={form.lmsOnly}
                      onChange={(lmsOnly) => set({ lmsOnly })}
                      label="Students start only from Canvas"
                      hint="Every new attempt is then under the name Canvas gives the student. The student link starts nothing; attempts that already exist can still be continued."
                    />
                  )}
                </div>
              </Section>

            </fieldset>

            {/* ── footer ── */}
            <footer className="sticky bottom-0 rounded-b-xl border-t border-slate-200 bg-white/95 px-5 py-3 backdrop-blur sm:px-6 dark:border-slate-800 dark:bg-slate-900/95">
              {serverError && (
                <p
                  role="alert"
                  className="mb-3 flex gap-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs leading-5 text-red-700 dark:border-red-900/50 dark:bg-red-950/40 dark:text-red-300"
                >
                  <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden />
                  <span>{serverError}</span>
                </p>
              )}
              {confirmDiscard ? (
                <div className="flex flex-wrap items-center justify-end gap-2">
                  <span className="mr-auto text-sm text-slate-700 dark:text-slate-300">Discard your changes?</span>
                  <button
                    type="button"
                    onClick={() => setConfirmDiscard(false)}
                    className="rounded-lg border border-slate-300 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                    autoFocus
                  >
                    Keep editing
                  </button>
                  <button
                    type="button"
                    onClick={onClose}
                    className="rounded-lg bg-red-600 px-4 py-2 text-sm font-semibold text-white hover:bg-red-700"
                  >
                    Discard
                  </button>
                </div>
              ) : (
                <div className="flex flex-wrap items-center justify-end gap-2">
                  {submitted && errorCount > 0 && (
                    <span className="mr-auto text-xs text-red-600 dark:text-red-400" role="status">
                      {errorCount === 1 ? 'Fix the field marked in red to save.' : `Fix the ${errorCount} fields marked in red to save.`}
                    </span>
                  )}
                  {!(submitted && errorCount > 0) && assignmentId && !dirty && (
                    <span className="mr-auto text-xs text-slate-500 dark:text-slate-400">No changes yet.</span>
                  )}
                  <button
                    type="button"
                    onClick={requestClose}
                    className="rounded-lg border border-slate-300 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={saving || (!!assignmentId && !dirty)}
                    onClick={() => void save()}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {saving && <Loader2 size={14} className="animate-spin" />}
                    {assignmentId ? (saving ? 'Saving…' : 'Save changes') : setupId ? (saving ? 'Setting up…' : 'Set up') : saving ? 'Creating…' : 'Create assignment'}
                  </button>
                </div>
              )}
            </footer>
          </>
        )}
      </div>
    </div>
  )
}

function NumberField(p: {
  id: string
  label: string
  unit: string
  value: string
  onChange: (v: string) => void
  error?: string
  hint: string
  disabled?: boolean
  placeholder?: string
}) {
  return (
    <label className="block">
      <span className={labelText}>{p.label}</span>
      <div className="relative mt-1">
        <input
          type="text"
          inputMode="numeric"
          value={p.value}
          disabled={p.disabled}
          placeholder={p.placeholder}
          onChange={(e) => p.onChange(e.target.value)}
          data-field={p.id}
          aria-invalid={!!p.error}
          aria-describedby={`err-${p.id}`}
          className={`${field(!!p.error)} pr-20 tabular-nums`}
        />
        <span className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-xs text-slate-500 dark:text-slate-400">{p.unit}</span>
      </div>
      {p.error ? <FieldError id={`err-${p.id}`} text={p.error} /> : <p className={hintText}>{p.hint}</p>}
    </label>
  )
}

function DateField(p: {
  id: string
  label: string
  value: string
  onChange: (v: string) => void
  error?: string
  warning?: string
  hint: string
}) {
  return (
    <div>
      <label className="block">
        <span className={labelText}>{p.label}</span>
        <div className="mt-1 flex gap-1.5">
          <input
            type="datetime-local"
            value={p.value}
            onChange={(e) => p.onChange(e.target.value)}
            data-field={p.id}
            aria-invalid={!!p.error}
            aria-describedby={`err-${p.id}`}
            className={`min-w-0 flex-1 ${field(!!p.error)}`}
          />
          {p.value && (
            <button
              type="button"
              onClick={() => p.onChange('')}
              className="shrink-0 rounded-lg px-2 text-xs font-medium text-slate-500 hover:bg-slate-100 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
            >
              Clear
            </button>
          )}
        </div>
      </label>
      {p.error ? (
        <FieldError id={`err-${p.id}`} text={p.error} />
      ) : p.warning ? (
        <FieldWarning text={p.warning} />
      ) : (
        <p className={hintText}>{p.hint}</p>
      )}
    </div>
  )
}

function Toggle(p: { checked: boolean; onChange: (v: boolean) => void; label: string; hint: string }) {
  return (
    <label className="flex cursor-pointer items-start gap-2.5">
      <input
        type="checkbox"
        checked={p.checked}
        onChange={(e) => p.onChange(e.target.checked)}
        className="mt-0.5 h-4 w-4 shrink-0 rounded border-slate-300 accent-indigo-600 dark:border-slate-600"
      />
      <span className="text-sm">
        <span className="font-medium text-slate-800 dark:text-slate-200">{p.label}</span>
        <span className="block text-xs leading-5 text-slate-500 dark:text-slate-400">{p.hint}</span>
      </span>
    </label>
  )
}

export default CodeAssignmentDialog
