import { useEffect, useRef, useState } from 'react'
import {
  Link2,
  Book,
  FileText,
  Sparkles,
  MessageCircle,
  StickyNote,
  User,
  HelpCircle,
  X,
  ChevronDown,
  ChevronUp,
} from '../ui/icons'
import type { SourceType, SourceInput, SourceUsage } from '../lib/api'

type Props = {
  open: boolean
  pasteTs: number | null
  pastedTextPreview: string
  pastedTextLength: number
  onSave: (input: SourceInput) => Promise<void> | void
  onSkip: () => void
  onClose: () => void
}

type TypeMeta = {
  type: SourceType
  label: string
  icon: React.ReactNode
  /** Label for the primary "title or description" field, per source type. */
  titleLabel: string
  /** Label for the secondary "url / locator / identifier" field. */
  locatorLabel: string
}

/**
 * Eight source types mapped to CSL-JSON on export. `self_work` is APA-7's
 * pattern for declaring reused prior work (see CSL `manuscript` + genre).
 */
const TYPES: TypeMeta[] = [
  { type: 'url', label: 'Link', icon: <Link2 size={14} />, titleLabel: 'Page title or description', locatorLabel: 'URL' },
  { type: 'book', label: 'Book', icon: <Book size={14} />, titleLabel: 'Book title', locatorLabel: 'ISBN or page' },
  { type: 'paper', label: 'Paper', icon: <FileText size={14} />, titleLabel: 'Paper title', locatorLabel: 'DOI or journal' },
  { type: 'ai_assistant', label: 'AI', icon: <Sparkles size={14} />, titleLabel: 'Tool + version (e.g., ChatGPT 5)', locatorLabel: 'Prompt or chat URL' },
  { type: 'conversation', label: 'Convo', icon: <MessageCircle size={14} />, titleLabel: 'Who you spoke with', locatorLabel: 'When (date or context)' },
  { type: 'personal_notes', label: 'Notes', icon: <StickyNote size={14} />, titleLabel: 'What notes (e.g., lecture, lab book)', locatorLabel: 'Date or section' },
  { type: 'self_work', label: 'Me', icon: <User size={14} />, titleLabel: 'Which prior work of yours', locatorLabel: 'Where it lives (link, file)' },
  { type: 'other', label: 'Other', icon: <HelpCircle size={14} />, titleLabel: 'Title or description', locatorLabel: 'Identifier or location' },
]

const REASSURANCE: Partial<Record<SourceType, string>> = {
  self_work: 'This is fine — we just want it on the record so your instructor knows.',
  ai_assistant: 'Disclosing AI use never penalizes you here. It just tags the passage.',
  personal_notes: 'Pasting from your own notes is normal. Tag it so your process reads cleanly.',
}

/** The light-core reflective field: makes the student articulate the provenance
 *  relationship. This is the intended (intrinsic) friction. */
const USAGE_OPTIONS: { value: SourceUsage; label: string }[] = [
  { value: 'quoted', label: 'Quoted it directly' },
  { value: 'paraphrased', label: 'Paraphrased or rewrote it' },
  { value: 'idea', label: 'Used the idea only' },
  { value: 'ai_edited', label: 'AI-generated, then I edited it' },
  { value: 'ai_asis', label: 'AI-generated, used as-is' },
  { value: 'other', label: 'Something else' },
]

export function SourcePopover({
  open,
  pasteTs,
  pastedTextPreview,
  pastedTextLength,
  onSave,
  onSkip,
  onClose,
}: Props) {
  const [sourceType, setSourceType] = useState<SourceType>('url')
  const [title, setTitle] = useState('')
  const [locator, setLocator] = useState('')
  const [authors, setAuthors] = useState('')
  const [publishedAt, setPublishedAt] = useState('')
  const [note, setNote] = useState('')
  const [usage, setUsage] = useState<SourceUsage | ''>('')
  const [expanded, setExpanded] = useState(false)
  const [saving, setSaving] = useState(false)
  const [showErrors, setShowErrors] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const titleRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (open) {
      setSourceType('url')
      setTitle('')
      setLocator('')
      setAuthors('')
      setPublishedAt('')
      setNote('')
      setUsage('')
      setExpanded(false)
      setSaving(false)
      setShowErrors(false)
      setSaveError(null)
      setTimeout(() => titleRef.current?.focus(), 50)
    }
  }, [open, pasteTs])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onSkip()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onSkip])

  if (!open) return null

  const meta = TYPES.find((t) => t.type === sourceType)!
  const reassurance = REASSURANCE[sourceType]

  // Light-core required fields: one "where from" field (URL for links, title
  // otherwise) + the reflective "how did you use this" field. The popover as a
  // whole stays optional (Skip is always available — soft prompt).
  const isUrl = sourceType === 'url'
  const whereFromValue = isUrl ? locator : title
  const whereFromFilled = whereFromValue.trim().length > 0
  const canSave = !!usage && whereFromFilled

  const handleSave = async () => {
    if (saving) return
    if (!canSave) {
      setShowErrors(true)
      return
    }
    setSaving(true)
    setSaveError(null)
    try {
      const input: SourceInput = {
        ...(pasteTs != null ? { pasteTs } : {}),
        sourceType,
        ...(title ? { title } : {}),
        ...(authors ? { authors } : {}),
        ...(isUrl && locator ? { url: locator } : {}),
        ...(!isUrl && locator ? { locator } : {}),
        ...(publishedAt ? { publishedAt } : {}),
        ...(note ? { note } : {}),
        ...(usage ? { usage } : {}),
      }
      await onSave(input)
    } catch (err) {
      // Don't close or discard — surface the failure and keep the student's input.
      setSaveError((err as Error)?.message || "Couldn't save — please try again.")
    } finally {
      setSaving(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 px-4 dark:bg-slate-950/70"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg overflow-hidden rounded-xl bg-white shadow-2xl ring-1 ring-slate-200 dark:bg-slate-900 dark:ring-slate-800"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="Add source for paste"
      >
        <header className="flex items-start justify-between border-b border-slate-200 px-5 py-3 dark:border-slate-800">
          <div>
            <h2 className="text-sm font-semibold text-slate-800 dark:text-slate-100">
              Where did this come from?
            </h2>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              A couple of quick fields, then you're done — or skip, it's your call.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800"
            title="Close"
          >
            <X size={16} />
          </button>
        </header>

        {pastedTextPreview && (
          <div className="mx-5 my-3 rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-xs italic text-slate-600 dark:border-slate-800 dark:bg-slate-800/50 dark:text-slate-300">
            <span className="text-slate-400">You pasted ({pastedTextLength} chars):</span>{' '}
            <span className="font-serif">
              “{pastedTextPreview.length > 140 ? pastedTextPreview.slice(0, 140) + '…' : pastedTextPreview}”
            </span>
          </div>
        )}

        <div className="px-5 pb-5">
          <div className="mb-3 grid grid-cols-4 gap-1.5">
            {TYPES.map((t) => {
              const active = t.type === sourceType
              return (
                <button
                  key={t.type}
                  type="button"
                  onClick={() => {
                    setSourceType(t.type)
                    setShowErrors(false) // don't flash 'Required' on an untouched field after a type switch
                  }}
                  className={`flex flex-col items-center justify-center gap-1 rounded-md border px-2 py-2 text-[11px] font-medium transition ${
                    active
                      ? 'border-violet-300 bg-violet-50 text-violet-700 dark:border-violet-700 dark:bg-violet-900/30 dark:text-violet-200'
                      : 'border-slate-200 bg-white text-slate-600 hover:border-violet-200 hover:bg-violet-50/50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:border-violet-800'
                  }`}
                >
                  {t.icon}
                  {t.label}
                </button>
              )
            })}
          </div>

          {reassurance && (
            <p className="mb-3 rounded-md bg-violet-50 px-2.5 py-1.5 text-[11px] text-violet-700 dark:bg-violet-900/20 dark:text-violet-300">
              {reassurance}
            </p>
          )}

          <Field
            label="How did you use this?"
            required
            error={showErrors && !usage ? 'Pick one so your instructor sees how it fits in.' : undefined}
          >
            <select
              value={usage}
              onChange={(e) => setUsage(e.target.value as SourceUsage)}
              className={inputClass}
            >
              <option value="" disabled>
                Choose one…
              </option>
              {USAGE_OPTIONS.map((u) => (
                <option key={u.value} value={u.value}>
                  {u.label}
                </option>
              ))}
            </select>
          </Field>

          <Field
            label={meta.titleLabel}
            required={!isUrl}
            error={showErrors && !isUrl && !whereFromFilled ? 'Required.' : undefined}
          >
            <input
              ref={titleRef}
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={isUrl ? 'Optional' : 'Required'}
              maxLength={500}
              className={inputClass}
            />
          </Field>

          <Field
            label={meta.locatorLabel}
            required={isUrl}
            error={showErrors && isUrl && !whereFromFilled ? 'Required.' : undefined}
          >
            <input
              type="text"
              value={locator}
              onChange={(e) => setLocator(e.target.value)}
              placeholder={isUrl ? 'Required' : 'Optional'}
              maxLength={isUrl ? 2000 : 500}
              className={inputClass}
            />
          </Field>

          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="mt-1 inline-flex items-center gap-1 text-[11px] font-medium text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
          >
            {expanded ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
            {expanded ? 'Hide extras' : 'Add author, date, or note'}
          </button>

          {expanded && (
            <div className="mt-2 space-y-2">
              <Field label="Author(s)">
                <input
                  type="text"
                  value={authors}
                  onChange={(e) => setAuthors(e.target.value)}
                  placeholder="Comma-separated, free text"
                  maxLength={500}
                  className={inputClass}
                />
              </Field>
              <Field label="Date">
                <input
                  type="text"
                  value={publishedAt}
                  onChange={(e) => setPublishedAt(e.target.value)}
                  placeholder="e.g., 2024 or Mar 2024"
                  maxLength={64}
                  className={inputClass}
                />
              </Field>
              <Field label="Note">
                <textarea
                  rows={2}
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder="Anything else worth saying"
                  maxLength={2000}
                  className={`${inputClass} resize-none`}
                />
              </Field>
            </div>
          )}
        </div>

        {saveError && (
          <p className="mx-5 mb-2 rounded-md border border-rose-200 bg-rose-50 px-3 py-1.5 text-[11px] font-medium text-rose-700 dark:border-rose-900/40 dark:bg-rose-900/20 dark:text-rose-300">
            {saveError}
          </p>
        )}

        <footer className="flex items-center justify-between gap-2 border-t border-slate-200 bg-slate-50 px-5 py-3 dark:border-slate-800 dark:bg-slate-900/60">
          <button
            type="button"
            onClick={onSkip}
            className="rounded-md px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-200 dark:text-slate-300 dark:hover:bg-slate-800"
          >
            Skip
          </button>
          <button
            type="button"
            onClick={handleSave}
            disabled={saving}
            className="rounded-md bg-violet-600 px-3 py-1.5 text-xs font-medium text-white shadow-sm transition hover:bg-violet-700 disabled:opacity-50"
          >
            {saving ? 'Saving…' : 'Attribute source'}
          </button>
        </footer>
      </div>
    </div>
  )
}

const inputClass =
  'w-full rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-sm text-slate-800 placeholder:text-slate-400 focus:border-violet-400 focus:outline-none focus:ring-2 focus:ring-violet-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:focus:border-violet-600 dark:focus:ring-violet-900/40'

function Field({
  label,
  children,
  required,
  error,
}: {
  label: string
  children: React.ReactNode
  required?: boolean
  error?: string
}) {
  return (
    <label className="mb-2 block">
      <span className="mb-1 flex items-center gap-1 text-[11px] font-medium uppercase tracking-wide text-slate-500 dark:text-slate-400">
        {label}
        {required && (
          <span className="text-rose-500" title="Required">
            *
          </span>
        )}
      </span>
      {children}
      {error && (
        <span className="mt-1 block text-[10.5px] font-medium text-rose-600 dark:text-rose-400">
          {error}
        </span>
      )}
    </label>
  )
}
