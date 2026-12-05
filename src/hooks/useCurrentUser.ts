import { useEffect, useState } from 'react'
import { api, type User } from '../lib/api'

type State =
  | { status: 'loading' }
  /** askAiAvailable: whether this server has an AI provider for Ask AI
   *  (undefined when the server does not say). */
  | { status: 'ready'; user: User; admin: boolean; askAiAvailable?: boolean; contactEmail?: string }
  | { status: 'anon' }
  | { status: 'error'; error: string }

/**
 * Returns the current logged-in user. In the DEV build only, if there is no
 * session we auto-log-in as "local"/student so the prototype feels frictionless
 * (switch roles via /api/auth/dev-login?...&role=instructor). In the PRODUCTION
 * build dev-login is disabled server-side, so we never call it — a visitor with
 * no session resolves to `anon`, and the app shows a landing / demo entry
 * instead of a 404.
 */
export function useCurrentUser() {
  const [state, setState] = useState<State>({ status: 'loading' })

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        let res = await api.me()
        const isDev = (import.meta as { env?: { DEV?: boolean } }).env?.DEV ?? false
        if (!res.user && isDev) {
          try { res = await api.devLogin('local', 'student') } catch { /* dev only */ }
        }
        if (cancelled) return
        if (res.user) setState({ status: 'ready', user: res.user, admin: res.admin === true, askAiAvailable: typeof res.askAiAvailable === 'boolean' ? res.askAiAvailable : undefined, contactEmail: typeof res.contactEmail === 'string' && res.contactEmail ? res.contactEmail : undefined })
        else setState({ status: 'anon' })
      } catch (err) {
        if (!cancelled)
          setState({ status: 'error', error: (err as Error).message })
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  return state
}
