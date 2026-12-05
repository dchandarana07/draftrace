/**
 * Per-assignment review policy editor, on the submissions list (it changes
 * every student's review band, so it belongs to the assignment, not to one
 * student's report). An instructor sets the uncited-paste thresholds that
 * drive the advisory review band (e.g. "elevated at 20% uncited"). The band is
 * advisory only and always opens onto the evidence; this panel just moves
 * where the bands sit. Empty = engine defaults.
 */
import { useEffect, useRef, useState } from 'react'
import { SlidersHorizontal, RotateCcw } from '../ui/icons'
import { api, type PolicyOverrides } from '../lib/api'
import { DEFAULT_POLICY, REVIEW_BAND_LABEL, type AssignmentPolicy } from '../lib/verdict'
import { friendlyError } from '../lib/instructorUi'
import { READ_ONLY_NOTE } from '../lib/courseAccessCopy'

type Draft = { borderlineAt: number; likelyAt: number; copiedAt: number; minWords: number }

function toDraft(p: AssignmentPolicy): Draft {
  return { borderlineAt: p.borderlineAt, likelyAt: p.likelyAt, copiedAt: p.copiedAt, minWords: p.minWords }
}
/** Only keep keys that differ from the engine default → sparse override. */
function toOverrides(d: Draft): PolicyOverrides {
  const o: PolicyOverrides = {}
  if (d.borderlineAt !== DEFAULT_POLICY.borderlineAt) o.borderlineAt = d.borderlineAt
  if (d.likelyAt !== DEFAULT_POLICY.likelyAt) o.likelyAt = d.likelyAt
  if (d.copiedAt !== DEFAULT_POLICY.copiedAt) o.copiedAt = d.copiedAt
  if (d.minWords !== DEFAULT_POLICY.minWords) o.minWords = d.minWords
  return o
}

const pct = (v: number) => Math.round(v * 100)

/**
 * One threshold slider. Module-level on purpose: defined inside PolicyPanel it
 * was a new component type on every render, so each change remounted the
 * <input type="range"> and dropped the drag after one step.
 */
function ThresholdRow({
  label,
  hint,
  value,
  onChange,
  disabled = false,
}: {
  label: string
  hint: string
  /** fraction 0–1 */
  value: number
  onChange: (next: number) => void
  disabled?: boolean
}) {
  return (
    <div>
      <div className="flex items-baseline justify-between">
        <span className="text-[12px] font-medium text-slate-700 dark:text-slate-200">{label}</span>
        <span className="tabular-nums text-[12px] text-slate-500 dark:text-slate-400">≥ {pct(value)}% uncited</span>
      </div>
      <input
        type="range" min={0} max={100} step={1} value={pct(value)} disabled={disabled}
        aria-label={`${label}: starts at this percent of the text being uncited paste`}
        onChange={(e) => onChange(Number(e.target.value) / 100)}
        className="mt-1 w-full accent-slate-800 dark:accent-slate-200"
      />
      <p className="text-[11px] leading-snug text-slate-500 dark:text-slate-400">{hint}</p>
    </div>
  )
}

export function PolicyPanel({
  assignmentId,
  effective,
  isDefault,
  onSaved,
  readOnly = false,
}: {
  assignmentId: string
  /** the current effective policy (defaults merged with overrides) */
  effective: AssignmentPolicy
  /** true when no overrides are set */
  isDefault: boolean
  onSaved: (policy: PolicyOverrides | null) => void
  /** A viewer who may not change the assignment (a course's TA): the bands
   *  are shown, nothing can be saved (the server refuses it anyway). */
  readOnly?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [d, setD] = useState<Draft>(() => toDraft(effective))
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const ref = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)

  useEffect(() => setD(toDraft(effective)), [effective])
  useEffect(() => {
    if (!open) return
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    // Escape closes the popover and puts focus back on its button, as a
    // keyboard user expects of any popover.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      setOpen(false)
      buttonRef.current?.focus()
    }
    document.addEventListener('mousedown', onDoc)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDoc)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const ordered = d.borderlineAt <= d.likelyAt && d.likelyAt <= d.copiedAt
  const save = async () => {
    if (!ordered) { setErr('Each threshold must be at least as high as the one above it.'); return }
    setSaving(true)
    setErr(null)
    try {
      const res = await api.setAssignmentPolicy(assignmentId, toOverrides(d))
      onSaved(res.policy)
      setOpen(false)
    } catch (e) {
      setErr(`Could not save the policy: ${friendlyError((e as Error).message)}`)
    } finally {
      setSaving(false)
    }
  }
  const reset = () => setD(toDraft(DEFAULT_POLICY))

  return (
    <div className="relative" ref={ref}>
      <button
        ref={buttonRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-600 transition hover:border-slate-300 hover:text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
        aria-expanded={open}
        title="Where the review bands start for this assignment"
      >
        <SlidersHorizontal size={13} aria-hidden />
        Review policy{isDefault ? '' : ' · custom'}
      </button>
      {open && (
        <div role="group" aria-label="Review policy" className="absolute right-0 z-50 mt-2 w-72 rounded-xl border border-slate-200 bg-white p-4 shadow-xl dark:border-slate-700 dark:bg-slate-900">
          <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">Review policy</p>
          <p className="mt-0.5 text-[11px] leading-snug text-slate-600 dark:text-slate-400">
            Where each review band starts, by the share of a student's final text that is uncited paste (by characters). Applies to every student in this assignment. The bands describe recorded input, not authorship or misconduct.
          </p>
          <div className="mt-3 space-y-3">
            <ThresholdRow label={REVIEW_BAND_LABEL.borderline} hint="The first band worth a look." value={d.borderlineAt} disabled={readOnly} onChange={(v) => setD((s) => ({ ...s, borderlineAt: v }))} />
            <ThresholdRow label={REVIEW_BAND_LABEL.likely_copied} hint="Raised review priority." value={d.likelyAt} disabled={readOnly} onChange={(v) => setD((s) => ({ ...s, likelyAt: v }))} />
            <ThresholdRow label={REVIEW_BAND_LABEL.copied} hint="The highest review priority." value={d.copiedAt} disabled={readOnly} onChange={(v) => setD((s) => ({ ...s, copiedAt: v }))} />
            <div>
              <div className="flex items-baseline justify-between">
                <span className="text-[12px] font-medium text-slate-700 dark:text-slate-200">Minimum words</span>
                <span className="tabular-nums text-[12px] text-slate-500 dark:text-slate-400">{d.minWords}</span>
              </div>
              <input
                type="range" min={0} max={200} step={5} value={d.minWords} disabled={readOnly}
                aria-label="Minimum words before a review band is given"
                onChange={(e) => setD((s) => ({ ...s, minWords: Number(e.target.value) }))}
                className="mt-1 w-full accent-slate-800 dark:accent-slate-200"
              />
              <p className="text-[11px] text-slate-500 dark:text-slate-400">Shorter submissions are marked “{REVIEW_BAND_LABEL.insufficient}” instead of getting a band.</p>
            </div>
          </div>
          {err && <p role="alert" className="mt-2 text-[11px] text-rose-600 dark:text-rose-400">{err}</p>}
          {readOnly ? (
            <p className="mt-3 text-[11px] leading-snug text-slate-600 dark:text-slate-400">{READ_ONLY_NOTE}</p>
          ) : (
          <div className="mt-3 flex items-center justify-between">
            <button type="button" onClick={reset} className="inline-flex items-center gap-1 text-[11px] text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200">
              <RotateCcw size={12} /> Reset to default
            </button>
            <button
              type="button" onClick={save} disabled={saving || !ordered}
              className="rounded-md bg-slate-900 px-3 py-1.5 text-[12px] font-medium text-white transition hover:bg-slate-700 disabled:opacity-50 dark:bg-white dark:text-slate-900 dark:hover:bg-slate-200"
            >
              {saving ? 'Saving…' : 'Save policy'}
            </button>
          </div>
          )}
        </div>
      )}
    </div>
  )
}
