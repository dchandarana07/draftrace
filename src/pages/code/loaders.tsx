/**
 * Ready-made loaders around the two pages: fetch, then render, with plain
 * loading and error states. Router-free on purpose; pass the id from your
 * route params.
 *
 *   <Route path="/instructor/code/attempts/:id" element={<AttemptFromParams />} />
 *   function AttemptFromParams() { const { id } = useParams(); return <CodeAttemptLoader attemptId={id!} back={...} /> }
 */
import { useEffect, useState, type ReactNode } from 'react'
import { codeApi, CodeApiError } from '../../code/api'
import type { AttemptRecord, RosterResponse } from '../../code/types'
import { CodeAttemptReport } from './CodeAttemptReport'
import { CodeRoster, type CodeRosterProps } from './CodeRoster'

function Shell({ children }: { children: ReactNode }) {
  return <div className="flex min-h-screen items-center justify-center bg-slate-100 px-6 text-center text-sm text-slate-600 dark:bg-slate-950 dark:text-slate-400">{children}</div>
}

function message(err: unknown): string {
  if (err instanceof CodeApiError && err.status === 410) return 'This attempt was deleted by the instructor or the site administrator, with everything recorded in it.'
  if (err instanceof CodeApiError && err.status === 404) return 'This record was not found, or it is not yours to see.'
  if (err instanceof CodeApiError && err.status === 401) return 'Please sign in again to see this record.'
  return err instanceof Error ? err.message : 'Something went wrong loading this page.'
}

function useLoad<T>(load: () => Promise<T>, key: string): { data: T | null; error: string | null } {
  const [state, setState] = useState<{ key: string; data: T | null; error: string | null }>({ key, data: null, error: null })
  useEffect(() => {
    let live = true
    setState({ key, data: null, error: null })
    load().then(
      (data) => live && setState({ key, data, error: null }),
      (err) => live && setState({ key, data: null, error: message(err) }),
    )
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  return state.key === key ? state : { data: null, error: null }
}

export function CodeAttemptLoader({ attemptId, back, attemptHref, onDeleted }: { attemptId: string; back?: ReactNode; attemptHref?: (attemptId: string) => string; onDeleted?: () => void }) {
  const { data, error } = useLoad<AttemptRecord>(() => codeApi.attemptRecord(attemptId), attemptId)
  if (error) return <Shell>{error}</Shell>
  if (!data) return <Shell>Loading the record…</Shell>
  return <CodeAttemptReport record={data} back={back} attemptHref={attemptHref} onDeleted={onDeleted} />
}

export function CodeRosterLoader({ assignmentId, actions, ...rest }: {
  assignmentId: string
  /** Built from the loaded roster, e.g. to show the assignment's student link. */
  actions?: (roster: RosterResponse) => ReactNode
} & Omit<CodeRosterProps, 'roster' | 'actions'>) {
  const { data, error } = useLoad<RosterResponse>(() => codeApi.roster(assignmentId), assignmentId)
  if (error) return <Shell>{error}</Shell>
  if (!data) return <Shell>Loading attempts…</Shell>
  return <CodeRoster roster={data} actions={actions?.(data)} {...rest} />
}
