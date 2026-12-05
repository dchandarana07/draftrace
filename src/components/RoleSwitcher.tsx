import { useCurrentUser } from '../hooks/useCurrentUser'
import { api } from '../lib/api'
import { IS_DEV_BUILD } from '../lib/studentUx'

/** True for accounts provisioned through an LMS launch — real users. */
export function isLtiUser(handle: string): boolean {
  return handle.startsWith('lti_')
}
/** Accounts that signed in with a code or the admin token (standalone hosts). */
export function isStandaloneAccount(handle: string): boolean {
  return handle.startsWith('instr_') || handle === 'pilot-instructor'
}

/** Where a standalone account lands after Sign out: the code sign-in form,
 *  unless the server's /me says code sign-in is off (that route would answer
 *  a raw JSON 404). No flag (an older server) or no answer within 3 s keeps
 *  the old destination; sign-out never waits on this for long. */
export async function signedOutDestination(
  me: () => Promise<{ codeSignIn?: boolean }>,
  timeoutMs = 3_000,
): Promise<string> {
  try {
    const r = await Promise.race([
      me(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs)),
    ])
    if (r && r.codeSignIn === false) return '/'
  } catch { /* keep the old destination */ }
  return '/api/auth/admin-login'
}

/**
 * Identity chip. For dev accounts it doubles as a role switcher; for real
 * (LTI-provisioned) users it is inert — students must never be one click away
 * from an instructor surface, and role flipping is a dev-only affordance.
 */
export function RoleSwitcher() {
  const state = useCurrentUser()
  if (state.status !== 'ready') return null
  const { user } = state

  if (isStandaloneAccount(user.handle)) {
    const signOut = async () => {
      await api.logout()
      window.location.href = await signedOutDestination(api.me)
    }
    return (
      <span className="inline-flex min-w-0 max-w-full items-center gap-2 text-[11px] text-slate-500 dark:text-slate-400">
        <span title={`${user.name} · ${user.role}`} className="min-w-0 max-w-[14rem] truncate rounded-md border border-slate-200 bg-white px-2 py-0.5 dark:border-slate-700 dark:bg-slate-800">{user.name} · {user.role}</span>
        <button type="button" onClick={signOut} className="shrink-0 rounded-md border border-slate-200 bg-white px-2 py-0.5 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:hover:bg-slate-700">Sign out</button>
      </span>
    )
  }

  // Role flipping calls the dev login, which the server disables in a
  // production build — there (demo guests included) the chip is inert too.
  if (isLtiUser(user.handle) || !IS_DEV_BUILD) {
    return (
      <span title={`${user.name} · ${user.role}`} className="inline-block min-w-0 max-w-full truncate rounded-md border border-slate-200 bg-white px-2 py-0.5 align-middle text-[11px] text-slate-500 sm:max-w-[16rem] dark:border-slate-700 dark:bg-slate-800 dark:text-slate-400">
        {user.name} · {user.role}
      </span>
    )
  }

  const other = user.role === 'instructor' ? 'student' : 'instructor'
  const switchRole = async () => {
    await api.devLogin(user.handle, other)
    window.location.reload()
  }
  return (
    <button
      type="button"
      onClick={switchRole}
      title={`Switch to ${other} (dev only)`}
      className="min-w-0 max-w-full truncate rounded-md border border-slate-200 bg-white px-2 py-0.5 text-[11px] text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
    >
      {user.handle} · {user.role}
    </button>
  )
}
