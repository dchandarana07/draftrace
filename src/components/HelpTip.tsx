/**
 * An explanation that does not depend on a mouse. `title` tooltips never show
 * for keyboard users, touch screens, or (reliably) screen readers, so every
 * metric explanation in the instructor report goes through this instead:
 *
 *  - a small "?" button, reachable with Tab, named "About <topic>";
 *  - the explanation is the button's accessible description (read aloud on
 *    focus) via a visually hidden copy that is always in the DOM;
 *  - a visible popover on hover, on focus, and on click or tap; Escape closes.
 *
 * The popover is portalled to <body> with fixed positioning, so scrolling side
 * panels (overflow: auto) and animated cards (transform) cannot clip it.
 */
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { HelpCircle } from '../ui/icons'

const WIDTH = 260

/** Where the popover goes for this button (fixed, viewport coordinates). */
function place(el: HTMLElement): { top: number; left: number; above: boolean } {
  const r = el.getBoundingClientRect()
  const vw = window.innerWidth
  const left = Math.max(8, Math.min(vw - WIDTH - 8, r.left + r.width / 2 - WIDTH / 2))
  // Open upward when the button sits in the lower part of the screen.
  const above = r.bottom > window.innerHeight * 0.65
  return { top: above ? r.top - 6 : r.bottom + 6, left, above }
}

/** Is the button's centre on screen and not clipped by a scrolling panel?
 *  (The popover itself is pointer-events: none, so it never answers here.) */
function inView(el: HTMLElement): boolean {
  const r = el.getBoundingClientRect()
  const x = r.left + r.width / 2
  const y = r.top + r.height / 2
  if (r.width === 0 || x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight) return false
  const hit = document.elementFromPoint(x, y)
  return !!hit && el.contains(hit)
}

export function HelpTip({
  topic,
  children,
  className = '',
}: {
  /** What is being explained, e.g. "Typing speed" (the button reads "About Typing speed"). */
  topic: string
  /** The explanation. Plain text or simple inline markup. */
  children: ReactNode
  className?: string
}) {
  const descId = useId()
  const btn = useRef<HTMLButtonElement>(null)
  const [pos, setPos] = useState<{ top: number; left: number; above: boolean } | null>(null)
  const pinned = useRef(false)

  const show = useCallback(() => {
    const el = btn.current
    if (!el) return
    setPos(place(el))
  }, [])
  const hide = useCallback(() => {
    pinned.current = false
    setPos(null)
  }, [])

  const open = pos !== null
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') hide() }
    // Follow the button when something scrolls (Tab into a tip below the fold
    // scrolls it into view right after focus opened it); close only once the
    // button is scrolled away or clipped out of its panel.
    let raf = 0
    const onMove = () => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => {
        const el = btn.current
        if (!el || !inView(el)) { hide(); return }
        const next = place(el)
        setPos((p) => (p && p.top === next.top && p.left === next.left && p.above === next.above ? p : next))
      })
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('scroll', onMove, true)
    window.addEventListener('resize', onMove)
    return () => {
      cancelAnimationFrame(raf)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('scroll', onMove, true)
      window.removeEventListener('resize', onMove)
    }
  }, [open, hide])

  // The wrapper is positioned so the visually hidden description (absolutely
  // positioned by sr-only) stays inside whatever scroll container holds the
  // tip: without it, a tip in a horizontally scrolling table pushed the whole
  // page wider than a phone screen.
  return (
    <span className={`relative inline-flex align-middle ${className}`}>
      <button
        ref={btn}
        type="button"
        aria-label={`About ${topic}`}
        aria-describedby={descId}
        onMouseEnter={show}
        onMouseLeave={() => { if (!pinned.current) hide() }}
        onFocus={show}
        onBlur={hide}
        onClick={(e) => {
          // Never trigger a clickable row or card this sits in.
          e.stopPropagation()
          if (pos && pinned.current) hide()
          else { pinned.current = true; show() }
        }}
        className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full align-middle text-slate-400 transition hover:text-slate-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-indigo-500 dark:text-slate-500 dark:hover:text-slate-200"
      >
        <HelpCircle size={13} aria-hidden />
      </button>
      <span id={descId} className="sr-only">{children}</span>
      {pos && typeof document !== 'undefined' &&
        createPortal(
          <div
            aria-hidden
            style={{
              position: 'fixed',
              top: pos.top,
              left: pos.left,
              width: WIDTH,
              transform: pos.above ? 'translateY(-100%)' : undefined,
            }}
            className="pointer-events-none z-[80] rounded-lg border border-slate-200 bg-white px-3 py-2 text-left text-xs font-normal normal-case leading-relaxed tracking-normal text-slate-700 shadow-lg dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
          >
            {children}
          </div>,
          document.body,
        )}
    </span>
  )
}

/** A label followed by its HelpTip, for table headers and stat labels. */
export function Explained({ label, children, className = '' }: { label: string; children: ReactNode; className?: string }) {
  return (
    <span className={`inline-flex items-center gap-1 ${className}`}>
      {label}
      <HelpTip topic={label}>{children}</HelpTip>
    </span>
  )
}
