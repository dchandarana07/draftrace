import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import type { OriginKind } from '../../lib/code/origin'
import { ORIGIN_META } from '../originMeta'
import { HelpCircle } from '../../ui/icons'

export const card = 'rounded-xl border border-slate-200 bg-white shadow-sm dark:border-slate-800 dark:bg-slate-900'

export function Swatch({ kind, className = '' }: { kind: OriginKind; className?: string }) {
  const meta = ORIGIN_META[kind]
  const hatched = kind === 'unknown'
  return (
    <span
      aria-hidden
      className={`inline-block h-2.5 w-2.5 shrink-0 rounded-[3px] ${className}`}
      style={
        hatched
          ? { backgroundImage: `repeating-linear-gradient(135deg, ${meta.color} 0 1.5px, transparent 1.5px 3.5px)`, boxShadow: `inset 0 0 0 1px ${meta.color}` }
          : { backgroundColor: meta.color }
      }
    />
  )
}

/** Background for a stretch of a bar in origin `kind`. */
export function barFill(kind: OriginKind): React.CSSProperties {
  const c = ORIGIN_META[kind].color
  return kind === 'unknown'
    ? { backgroundImage: `repeating-linear-gradient(135deg, ${c} 0 2px, #e5e7eb 2px 4px)` }
    : { backgroundColor: c }
}

/**
 * A small "what does this mean" button. Opens on hover, focus or click;
 * Escape or a click elsewhere closes it. The text is always in the DOM for
 * screen readers through aria-describedby.
 */
export function InfoTip({ label, children, align = 'left' }: { label: string; children: ReactNode; align?: 'left' | 'right' }) {
  const [open, setOpen] = useState(false)
  const [pinned, setPinned] = useState(false)
  const [side, setSide] = useState(align)
  const id = useId()
  const ref = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    if (!pinned) return
    const onDoc = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) {
        setPinned(false)
        setOpen(false)
      }
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setPinned(false)
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', onDoc)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDoc)
      document.removeEventListener('keydown', onKey)
    }
  }, [pinned])
  /** Opens towards whichever side has room for the 18rem box. */
  const show = () => {
    const b = ref.current?.getBoundingClientRect()
    if (b) setSide(b.left + 300 > window.innerWidth ? 'right' : b.right - 300 < 0 ? 'left' : align)
    setOpen(true)
  }
  return (
    <span ref={ref} className="relative inline-flex" onMouseEnter={() => show()} onMouseLeave={() => !pinned && setOpen(false)}>
      <button
        type="button"
        aria-label={label}
        aria-describedby={id}
        aria-expanded={open}
        onFocus={() => show()}
        onBlur={() => !pinned && setOpen(false)}
        onClick={() => {
          setPinned(!pinned)
          if (pinned) setOpen(false)
          else show()
        }}
        className="rounded-full text-slate-500 hover:text-slate-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-indigo-500 dark:hover:text-slate-300 dark:text-slate-400"
      >
        <HelpCircle size={13} />
      </button>
      <span
        id={id}
        role="tooltip"
        className={`absolute top-full z-40 mt-1.5 w-72 max-w-[calc(100vw-2rem)] rounded-lg border border-slate-200 bg-white p-3 text-left text-xs font-normal normal-case leading-relaxed tracking-normal text-slate-600 shadow-lg dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 ${
          side === 'right' ? 'right-0' : 'left-0'
        } ${open ? 'cr-fade' : 'hidden'}`}
      >
        {children}
      </span>
    </span>
  )
}

export function Chip({ tone = 'slate', children, title }: { tone?: 'slate' | 'indigo' | 'amber' | 'emerald'; children: ReactNode; title?: string }) {
  const cls = {
    slate: 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300',
    indigo: 'bg-indigo-50 text-indigo-700 dark:bg-indigo-950/50 dark:text-indigo-300',
    amber: 'bg-amber-50 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300',
    emerald: 'bg-emerald-50 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300',
  }[tone]
  return (
    <span title={title} className={`inline-flex items-center gap-1 whitespace-nowrap rounded-md px-1.5 py-0.5 text-[11px] font-medium ${cls}`}>
      {children}
    </span>
  )
}
