import { useEffect, useState } from 'react'

/** Tailwind's `md` breakpoint: at and above it the writing page shows its
 *  document list and assistant panel beside the editor; below it they open
 *  over the editor instead. */
export const WIDE_LAYOUT_QUERY = '(min-width: 768px)'

export function matchesMedia(query: string): boolean {
  try {
    return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(query).matches
  } catch {
    return false
  }
}

/** Live result of a CSS media query. Defaults to `fallback` where there is no
 *  window (server render, tests). */
export function useMediaQuery(query: string, fallback = true): boolean {
  const [matches, setMatches] = useState(() => (typeof window === 'undefined' ? fallback : matchesMedia(query)))
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mql = window.matchMedia(query)
    const update = () => setMatches(mql.matches)
    update()
    mql.addEventListener?.('change', update)
    return () => mql.removeEventListener?.('change', update)
  }, [query])
  return matches
}
