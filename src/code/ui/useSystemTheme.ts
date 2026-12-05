/**
 * Dark or light as the operating system is set, for the student's coding
 * pages (the entry page and the student's own record). The workspace they
 * open, and come back from, follows the same setting (ide/src/session), so a
 * student on a dark system does not go from a dark workspace to a light page.
 *
 * The writing app sets the `dark` class on <html> from its own toggle; this
 * adds the class only while the page is mounted and only if it was not
 * already there, and removes only what it added, so the writing app's choice
 * is left as it was.
 */
import { useLayoutEffect } from 'react'

export function useSystemTheme(): void {
  useLayoutEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const root = document.documentElement
    const query = window.matchMedia('(prefers-color-scheme: dark)')
    let added = false
    const apply = () => {
      if (query.matches && !root.classList.contains('dark')) {
        root.classList.add('dark')
        added = true
      } else if (!query.matches && added) {
        root.classList.remove('dark')
        added = false
      }
    }
    apply()
    query.addEventListener('change', apply)
    return () => {
      query.removeEventListener('change', apply)
      if (added) root.classList.remove('dark')
    }
  }, [])
}
