/**
 * Shared access states for the instructor pages: signed out (no session, an
 * expired cookie, or a revoked sign-in code) and "could not load" with a retry.
 * Without these the pages sat on "Loading…" forever for anyone not signed in.
 */
import { useEffect, useState } from 'react'
import { AlertTriangle, LockKeyhole, RefreshCw } from '../ui/icons'
import { api } from '../lib/api'
import { detectCodeSignIn, signedOutCopy } from '../lib/instructorUi'

export function SignedOutNotice() {
  // null until the server says whether code sign-in exists here. On a
  // Canvas-only deployment the code route is a raw JSON 404, so the button
  // must never be the main call to action there.
  const [codeSignIn, setCodeSignIn] = useState<boolean | null>(null)
  useEffect(() => {
    let cancelled = false
    void detectCodeSignIn(fetch.bind(window), api.me).then((on) => {
      if (!cancelled) setCodeSignIn(on)
    })
    return () => { cancelled = true }
  }, [])
  const copy = signedOutCopy(codeSignIn)
  return (
    <div className="mx-auto max-w-md rounded-xl border border-slate-200 bg-white px-6 py-8 text-center shadow-sm dark:border-slate-800 dark:bg-slate-900">
      <LockKeyhole size={22} className="mx-auto text-slate-400" />
      <h2 className="mt-3 text-base font-semibold text-slate-800 dark:text-slate-100">You are signed out</h2>
      <p className="mt-2 text-sm leading-relaxed text-slate-600 dark:text-slate-400">{copy.main}</p>
      {copy.codeButton && (
        <a
          href="/api/auth/admin-login"
          className="mt-4 inline-flex items-center justify-center rounded-md bg-indigo-600 px-4 py-2 text-sm font-medium text-white transition hover:bg-indigo-700"
        >
          Sign in with a code
        </a>
      )}
      {copy.hint && (
        <p className="mt-3 text-xs leading-relaxed text-slate-500 dark:text-slate-400">{copy.hint}</p>
      )}
    </div>
  )
}

export function LoadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-3 rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900/40 dark:bg-red-900/20 dark:text-red-300">
      <AlertTriangle size={14} className="shrink-0" />
      <span className="min-w-0 flex-1">{message}</span>
      <button
        type="button"
        onClick={onRetry}
        className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-red-300 bg-white px-2.5 py-1 text-xs font-medium text-red-700 transition hover:bg-red-50 dark:border-red-800 dark:bg-slate-900 dark:text-red-300 dark:hover:bg-slate-800"
      >
        <RefreshCw size={12} /> Try again
      </button>
    </div>
  )
}
