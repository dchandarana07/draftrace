import { useEffect, useRef, useState } from 'react'
import { ConfirmDialog } from '../components/ConfirmDialog'
import { Link } from 'react-router-dom'
import { api, type InstructorAccount } from '../lib/api'
import { useCurrentUser } from '../hooks/useCurrentUser'
import { RoleSwitcher } from '../components/RoleSwitcher'
import { Plus, RefreshCw } from '../ui/icons'
import { LoadError, SignedOutNotice } from '../components/InstructorAccess'
import { friendlyError, isSignedOutError, reissueConfirmText } from '../lib/instructorUi'
import { when } from '../lib/dateFormat'

/**
 * Admin-only: the authorized set of instructors on a standalone (no-LMS)
 * host. Each instructor gets a sign-in code shown ONCE; they paste it into
 * the sign-in form and land on their own assignments page, where "New quiz"
 * and "New coding assignment" give them the entry link for the class. Codes can be re-issued or revoked,
 * each behind a confirmation: revoking signs the instructor out at once, and
 * re-issuing kills the code they currently hold.
 */
export default function InstructorAccounts() {
  const userState = useCurrentUser()
  const [rows, setRows] = useState<InstructorAccount[]>([])
  const [error, setError] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [busy, setBusy] = useState(false)
  const [issued, setIssued] = useState<{ name: string; code: string } | null>(null)
  // 'loading' until the first list arrives, so the table never claims
  // "No instructors yet." before it knows.
  const [listState, setListState] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [signedOut, setSignedOut] = useState(false)
  const [confirm, setConfirm] = useState<{ id: string; kind: 'reissue' | 'revoke' } | null>(null)
  const [copied, setCopied] = useState(false)
  const issuedRef = useRef<HTMLDivElement>(null)
  const nameRef = useRef<HTMLInputElement>(null)
  // A one-time code must not appear silently: move focus to its panel so a
  // screen reader reads it. Keyed on no dialog being open, because closing the
  // re-issue confirmation restores focus to its opener after the code is set.
  const focusedIssued = useRef<typeof issued>(null)
  useEffect(() => {
    if (!issued || confirm || focusedIssued.current === issued) return
    focusedIssued.current = issued
    issuedRef.current?.focus()
  }, [issued, confirm])

  /** Returns false when the list could not be loaded. */
  const load = async (): Promise<boolean> => {
    try {
      setRows((await api.instructorAccounts()).accounts)
      setError(null)
      setListState('ready')
      return true
    } catch (e) {
      const message = (e as Error).message
      if (isSignedOutError(message)) setSignedOut(true)
      else setError(`Could not load the instructor list: ${friendlyError(message)}`)
      setListState((prev) => (prev === 'ready' ? prev : 'failed'))
      return false
    }
  }
  const isAdmin = userState.status === 'ready' && userState.admin
  useEffect(() => { if (isAdmin) void load() }, [isAdmin])

  if (userState.status === 'anon' || signedOut) {
    return <main className="min-h-screen bg-slate-50 px-6 py-16 dark:bg-slate-950"><SignedOutNotice /></main>
  }
  if (userState.status === 'error') {
    return (
      <main className="min-h-screen bg-slate-50 px-6 py-16 dark:bg-slate-950">
        <div className="mx-auto max-w-xl">
          <LoadError message={`Could not check your sign-in: ${friendlyError(userState.error)}`} onRetry={() => window.location.reload()} />
        </div>
      </main>
    )
  }
  if (userState.status === 'ready' && !userState.admin) {
    return <main className="p-8 text-sm text-slate-600 dark:text-slate-300">Only the administrator can manage instructor accounts. <Link className="underline" to="/instructor">Back to assignments</Link></main>
  }

  const create = async (e: React.FormEvent) => {
    e.preventDefault()
    if (name.trim().length < 2) return
    setBusy(true)
    try {
      const r = await api.createInstructorAccount({ name: name.trim(), email: email.trim() || undefined })
      setIssued({ name: r.account.name, code: r.code }); setName(''); setEmail(''); await load()
    } catch (err) { setError(`Could not add the instructor: ${friendlyError((err as Error).message)}`) } finally { setBusy(false) }
  }
  const reissue = async (a: InstructorAccount) => {
    setBusy(true)
    try { const r = await api.reissueInstructorCode(a.id); setIssued({ name: a.name, code: r.code }); await load() } catch (err) { setError(`Could not re-issue the code for ${a.name}: ${friendlyError((err as Error).message)}`) } finally { setBusy(false); setConfirm(null) }
  }
  const revoke = async (a: InstructorAccount) => {
    setBusy(true)
    try { await api.revokeInstructorCode(a.id); await load() } catch (err) { setError(`Could not revoke access for ${a.name}: ${friendlyError((err as Error).message)}`) } finally { setBusy(false); setConfirm(null) }
  }
  const signInUrl = `${window.location.origin}/api/auth/admin-login`
  const confirmRow = confirm ? rows.find((r) => r.id === confirm.id) ?? null : null

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100">
      <header className="border-b border-slate-200 bg-white px-4 py-3 sm:px-6 dark:border-slate-800 dark:bg-slate-900">
        <div className="mx-auto flex max-w-4xl flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <div className="flex min-w-0 items-center gap-3">
            <Link to="/instructor" className="shrink-0 text-xs text-slate-500 hover:underline dark:text-slate-400">← Assignments</Link>
            <h1 className="min-w-0 text-base font-semibold">Instructors</h1>
          </div>
          <RoleSwitcher />
        </div>
      </header>
      <main className="mx-auto max-w-4xl space-y-6 px-4 py-6 sm:px-6">
        <p className="text-sm text-slate-600 dark:text-slate-400">
          Each instructor signs in at <code className="break-all rounded bg-slate-100 px-1 py-0.5 text-xs dark:bg-slate-800">{signInUrl}</code> with their
          code, then creates quizzes and coding assignments from their own assignments page. A code is shown once; re-issue it if it is lost, revoke it to remove access.
        </p>

        {issued && (
          <div
            ref={issuedRef}
            tabIndex={-1}
            role="region"
            aria-labelledby="issued-code-heading"
            className="rounded-lg border border-emerald-300 bg-emerald-50 p-4 text-sm outline-none focus-visible:ring-2 focus-visible:ring-emerald-400 dark:border-emerald-800 dark:bg-emerald-950/40"
          >
            <div id="issued-code-heading" className="font-medium">Sign-in code for {issued.name} — copy it now, it will not be shown again.</div>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <code aria-label={`One-time sign-in code for ${issued.name}`} className="min-w-0 flex-1 select-all break-all rounded bg-white px-2 py-1 text-xs dark:bg-slate-900">{issued.code}</code>
              <button
                type="button"
                className="rounded-md border border-slate-300 px-2 py-1 text-xs hover:bg-white dark:border-slate-700 dark:hover:bg-slate-900"
                onClick={() => {
                  void navigator.clipboard?.writeText(issued.code).then(() => {
                    setCopied(true)
                    window.setTimeout(() => setCopied(false), 1500)
                  }, () => undefined) // the code is selectable text right beside the button
                }}
              >
                {copied ? 'Copied' : 'Copy'}
              </button>
              <button type="button" className="rounded-md px-2 py-1 text-xs text-slate-500 hover:underline dark:text-slate-400" onClick={() => { setIssued(null); setCopied(false); nameRef.current?.focus() }}>Done</button>
            </div>
            <div className="mt-2 text-xs text-slate-600 dark:text-slate-400">Send them the sign-in link and the code separately.</div>
          </div>
        )}

        <form onSubmit={create} className="flex flex-wrap items-end gap-2 rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
          <label className="block text-xs">
            <span className="mb-1 block text-slate-500 dark:text-slate-400">Name</span>
            <input ref={nameRef} value={name} onChange={(e) => setName(e.target.value)} placeholder="Dr. A. Instructor" className="w-56 max-w-full rounded-md border border-slate-300 px-2 py-1.5 text-sm dark:border-slate-700 dark:bg-slate-950" />
          </label>
          <label className="block text-xs">
            <span className="mb-1 block text-slate-500 dark:text-slate-400">Email (optional)</span>
            <input value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@school.edu" className="w-64 max-w-full rounded-md border border-slate-300 px-2 py-1.5 text-sm dark:border-slate-700 dark:bg-slate-950" />
          </label>
          <button type="submit" disabled={busy || name.trim().length < 2} className="inline-flex items-center gap-1.5 rounded-md bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-50">
            <Plus size={12} /> Add instructor
          </button>
        </form>

        {error && (listState === 'failed'
          ? <LoadError message={error} onRetry={() => { setListState('loading'); setError(null); void load() }} />
          : <div role="alert" className="text-sm text-rose-600 dark:text-rose-400">{error}</div>)}

        <div className="relative overflow-x-auto rounded-lg border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
          <table className="w-full text-left text-sm">
            <thead className="text-xs uppercase text-slate-500 dark:text-slate-400">
              <tr><th className="px-3 py-2">Instructor</th><th className="px-3 py-2">Email</th><th className="px-3 py-2">Access</th><th className="px-3 py-2">Last sign-in</th><th className="px-3 py-2" title="Quizzes, coding assignments and course assignments this instructor created">Assignments</th><th className="px-3 py-2"></th></tr>
            </thead>
            <tbody>
              {listState === 'loading' && <tr><td colSpan={6} className="px-3 py-6 text-center text-slate-400">Loading instructors…</td></tr>}
              {listState === 'failed' && <tr><td colSpan={6} className="px-3 py-6 text-center text-slate-500 dark:text-slate-400">The instructor list could not be loaded.</td></tr>}
              {listState === 'ready' && rows.length === 0 && <tr><td colSpan={6} className="px-3 py-6 text-center text-slate-500 dark:text-slate-400">No instructors yet. Add one above to issue their sign-in code.</td></tr>}
              {rows.map((a) => (
                <tr key={a.id} className="border-t border-slate-100 dark:border-slate-800">
                  <td className="px-3 py-2 font-medium">{a.name}</td>
                  <td className="px-3 py-2 text-slate-500 dark:text-slate-400">{a.email ?? '—'}</td>
                  <td className="px-3 py-2">{a.active ? <span className="text-emerald-600">active</span> : <span className="text-slate-400">revoked</span>}</td>
                  <td className="px-3 py-2 text-slate-500 dark:text-slate-400">{a.lastUsedAt ? when(a.lastUsedAt) : 'never'}</td>
                  <td className="px-3 py-2">{a.assignments}</td>
                  <td className="px-3 py-2 text-right">
                    <button type="button" disabled={busy} onClick={() => setConfirm({ id: a.id, kind: 'reissue' })} className="mr-2 inline-flex items-center gap-1 rounded-md border border-slate-200 px-2 py-1 text-xs hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:hover:bg-slate-800"><RefreshCw size={11} /> Re-issue code</button>
                    {a.active && <button type="button" disabled={busy} onClick={() => setConfirm({ id: a.id, kind: 'revoke' })} className="rounded-md border border-rose-200 px-2 py-1 text-xs text-rose-600 hover:bg-rose-50 disabled:opacity-50 dark:border-rose-900 dark:hover:bg-rose-950/40">Revoke</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {confirmRow && confirm && (
          <ConfirmDialog
            title={confirm.kind === 'revoke' ? `Revoke access for ${confirmRow.name}?` : `Issue a new sign-in code for ${confirmRow.name}?`}
            confirmLabel={busy ? 'Working…' : confirm.kind === 'revoke' ? 'Revoke access' : 'Issue new code'}
            tone={confirm.kind === 'revoke' ? 'danger' : 'primary'}
            busy={busy}
            onConfirm={() => void (confirm.kind === 'revoke' ? revoke(confirmRow) : reissue(confirmRow))}
            onCancel={() => { if (!busy) setConfirm(null) }}
          >
            {confirm.kind === 'revoke'
              ? 'They are signed out right away and their code stops working. Their assignments and student data are kept, and you can issue a new code later to restore access.'
              : reissueConfirmText(!!confirmRow.active)}
          </ConfirmDialog>
        )}
      </main>
    </div>
  )
}
