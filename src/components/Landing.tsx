/**
 * The signed-out home at "/" in the production build, for anonymous visitors
 * AND for returning demo guests.
 *
 * Where the public demo is on (DEMO_ENABLED, reported by GET /api/auth/me as
 * `demo`), it is the demo chooser: coming back to the demo always offers
 * every option again (write, resume, finished example), never a lock-in to
 * whatever was chosen last time. The guest editor itself lives at /write, so
 * browser Back from the editor returns HERE, to the chooser. The finished
 * example is offered only when the server has one (`demoExample`).
 *
 * Where it is off (a school's own install), it is a plain page that sends
 * people to their course or their instructor's link: no guest editor, no
 * demo contact. Until the server has answered (or when it cannot be reached)
 * nothing demo-like is shown, so a school's students never see a flash of it.
 *
 * Navigation note: minting entries fetch `?nav=client` (cookie set server-side)
 * and then navigate normally (a real history entry) — Back keeps working at
 * every step of the demo.
 */
import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { api } from '../lib/api'
import { demoRequestMailto } from '../ui/contact'
import { ConfirmDialog } from './ConfirmDialog'

/** What the server says this deployment offers a signed-out visitor. */
export type LandingFlags = { demo: boolean; demoExample: boolean; codeSignIn: boolean; contactEmail?: string }

/** From GET /api/auth/me. A server that predates the demo flags still has
 *  its demo (today's behaviour), and its example link. */
export function landingFlags(me: { demo?: boolean; demoExample?: boolean; codeSignIn?: boolean; contactEmail?: string }): LandingFlags {
  const demo = me.demo !== false
  const contactEmail = demo && typeof me.contactEmail === 'string' && me.contactEmail ? me.contactEmail : undefined
  return { demo, demoExample: demo && me.demoExample !== false, codeSignIn: me.codeSignIn === true, contactEmail }
}

/** What the demo says the tool does: what is recorded, not who wrote it.
 *  The report has five labels, the fifth for text it cannot trace. */
export const DEMO_DESCRIPTION =
  'DraftTrace records the writing process in its editor and labels each part of the final text by how it entered: ' +
  'typed here, inserted from the built-in Ask AI, or pasted, with or without a named source. ' +
  'Text it cannot trace is marked unknown. These labels describe the recording; they do not establish who wrote it.'

/** The page where there is no public demo (or before the server answered). */
export const NO_DEMO_MESSAGE = 'Open DraftTrace from your course, or use the link your instructor gave you.'

const PRIMARY_BUTTON =
  'inline-flex items-center justify-center rounded-lg bg-slate-900 px-6 py-3 text-[15px] font-semibold text-white shadow-sm transition hover:bg-slate-700 disabled:opacity-60 dark:bg-white dark:text-slate-900 dark:hover:bg-slate-200'
const QUIET_LINK =
  'text-[13px] font-medium text-slate-500 underline-offset-2 hover:text-slate-900 hover:underline disabled:opacity-60 dark:text-slate-400 dark:hover:text-slate-100'

export function SignedOutHome({ codeSignIn, onContinue }: { codeSignIn: boolean; onContinue?: () => void }) {
  return (
    <div className="flex min-h-screen w-full items-center justify-center bg-slate-50 px-4 dark:bg-slate-950">
      <main className="w-full max-w-md text-center">
        <h1 className="text-2xl font-semibold text-slate-900 dark:text-slate-100">DraftTrace</h1>
        <p className="mt-3 text-[15px] leading-relaxed text-slate-600 dark:text-slate-400">{NO_DEMO_MESSAGE}</p>
        <div className="mt-7 flex flex-col items-center gap-3">
          {onContinue && (
            <button type="button" onClick={onContinue} className={PRIMARY_BUTTON}>
              Continue writing →
            </button>
          )}
          {codeSignIn && (
            <a href="/api/auth/admin-login" className="text-[14px] font-medium text-indigo-600 underline-offset-2 hover:underline dark:text-indigo-400">
              Instructor sign-in
            </a>
          )}
        </div>
      </main>
    </div>
  )
}

export default function Landing({ canResume = false }: { canResume?: boolean }) {
  const navigate = useNavigate()
  // null: not known yet. 'unreachable': /me failed, so nothing demo-like.
  const [flags, setFlags] = useState<LandingFlags | 'unreachable' | null>(null)
  useEffect(() => {
    let cancelled = false
    api.me().then(
      (me) => { if (!cancelled) setFlags(landingFlags(me)) },
      () => { if (!cancelled) setFlags('unreachable') },
    )
    return () => { cancelled = true }
  }, [])
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  // "Start over" mints a new guest identity, which wipes the current draft
  // from this browser — ask before doing that.
  const [confirmReset, setConfirmReset] = useState(false)

  const go = async (endpoint: string, label: string) => {
    if (busy) return
    setBusy(label)
    setError(null)
    try {
      const res = await fetch(`${endpoint}?nav=client`, { credentials: 'include' })
      if (res.status === 429) {
        setError('The demo is very popular right now — please try again in a few minutes.')
        return
      }
      if (!res.ok) throw new Error(`${res.status}`)
      const { to } = (await res.json()) as { to: string }
      // Full navigation on purpose: the new identity cookie must be picked up
      // by a fresh app boot (and /write needs the guest doc init to rerun).
      window.location.assign(to)
    } catch {
      setError("Couldn't start the demo — please try again.")
    } finally {
      setBusy(null)
    }
  }

  // Not known yet: an empty page of the same colour, never a flash of the demo.
  if (flags === null) return <div className="min-h-screen w-full bg-slate-50 dark:bg-slate-950" aria-busy="true" />
  if (flags === 'unreachable' || !flags.demo) {
    return (
      <SignedOutHome
        codeSignIn={flags !== 'unreachable' && flags.codeSignIn}
        onContinue={canResume ? () => navigate('/write') : undefined}
      />
    )
  }
  return (
    <div className="flex min-h-screen w-full items-center justify-center bg-slate-50 px-4 dark:bg-slate-950">
      <div className="w-full max-w-lg text-center">
        <div className="mb-3 text-sm font-semibold uppercase tracking-widest text-indigo-600 dark:text-indigo-400">
          DraftTrace
        </div>
        <h1 className="text-2xl font-semibold text-slate-900 dark:text-slate-100">
          See how a draft came together
        </h1>
        <p className="mt-3 text-[15px] leading-relaxed text-slate-600 dark:text-slate-400">
          {DEMO_DESCRIPTION}
          {flags.demoExample
            ? ' Try the student editor yourself, or explore a finished instructor report.'
            : ' Try the student editor yourself.'}
        </p>
        <div className="mt-7 flex flex-col items-center gap-3">
          {canResume ? (
            <>
              <button
                type="button"
                onClick={() => navigate('/write')}
                className={PRIMARY_BUTTON}
              >
                Continue writing →
              </button>
              <button
                type="button"
                onClick={() => setConfirmReset(true)}
                disabled={busy != null}
                className={QUIET_LINK}
              >
                {busy === 'try' ? 'Setting things up…' : 'start over with a blank page'}
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={() => void go('/api/demo/try', 'try')}
              disabled={busy != null}
              className={PRIMARY_BUTTON}
            >
              {busy === 'try' ? 'Setting things up…' : 'Try it yourself →'}
            </button>
          )}
          {flags.demoExample && (
            <button
              type="button"
              onClick={() => void go('/api/demo/launch', 'launch')}
              disabled={busy != null}
              className={QUIET_LINK}
            >
              {busy === 'launch' ? 'Opening…' : 'or explore a finished example'}
            </button>
          )}
          {error && (
            <p className="mt-1 text-[13px] font-medium text-rose-600 dark:text-rose-400">{error}</p>
          )}
          {flags.contactEmail && (
            <a
              href={demoRequestMailto(flags.contactEmail)}
              className="mt-2 text-[13px] font-medium text-indigo-600 underline-offset-2 hover:underline dark:text-indigo-400"
            >
              Want to see the analysis of your own writing? Request a live demo
            </a>
          )}
        </div>
      </div>
      {confirmReset && (
        <ConfirmDialog
          title="Start over with a blank page?"
          confirmLabel="Discard draft and start over"
          cancelLabel="Keep my draft"
          tone="danger"
          onCancel={() => setConfirmReset(false)}
          onConfirm={() => {
            setConfirmReset(false)
            void go('/api/demo/try', 'try')
          }}
        >
          The draft you were writing will be removed from this browser and cannot be recovered.
        </ConfirmDialog>
      )}
    </div>
  )
}
