import { Component, type ReactNode } from 'react'

/**
 * Catches a page that fails while loading or rendering, so the person sees a
 * short message and a Reload button instead of a blank screen.
 *
 * The instructor pages and the coding-assignment entry are loaded on demand
 * (React.lazy). After a redeploy the old file names are gone, and on weak
 * Wi-Fi a download can drop; the import then fails during render, and with
 * nothing to catch it React removes the whole page. React.lazy keeps the
 * failed import, so only a full reload can fetch the page again.
 *
 * Nothing reloads by itself: the writing and quiz pages share this app, and
 * an automatic reload must never interrupt a student's work.
 */

/** Does this error look like a page file that could not be downloaded? */
export function isChunkLoadError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as { name?: unknown; message?: unknown }
  if (e.name === 'ChunkLoadError') return true
  const msg = typeof e.message === 'string' ? e.message : ''
  return /dynamically imported module|Importing a module script failed|Unable to preload CSS|Failed to fetch dynamically|error loading dynamically/i.test(msg)
}

/** The words the boundary shows for an error. */
export function pageLoadMessage(err: unknown): { title: string; body: string } {
  return isChunkLoadError(err)
    ? {
        title: 'This page did not load.',
        body: 'DraftTrace may have been updated, or the connection dropped. Reload to try again.',
      }
    : {
        title: 'Something went wrong showing this page.',
        body: 'Reload to try again.',
      }
}

type State = { error: unknown }
type Props = {
  children: ReactNode
  /** When this changes (the person went to another page), a shown error is
   *  cleared and the page is tried again. The page itself is not remounted. */
  resetKey?: string
}

export class PageLoadBoundary extends Component<Props, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: unknown): State {
    return { error: error ?? new Error('unknown') }
  }

  componentDidUpdate(prev: Props) {
    if (this.state.error != null && prev.resetKey !== this.props.resetKey) this.setState({ error: null })
  }

  componentDidCatch(error: unknown) {
    // Kept in the console for support; nothing is sent anywhere.
    console.error('page_load_failed', error)
  }

  render() {
    if (this.state.error == null) return this.props.children
    const { title, body } = pageLoadMessage(this.state.error)
    return (
      <div role="alert" className="mx-auto max-w-md p-8 text-sm text-slate-700 dark:text-slate-300">
        <p className="font-semibold text-slate-900 dark:text-slate-100">{title}</p>
        <p className="mt-1">{body}</p>
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="mt-4 rounded-md border border-slate-300 bg-white px-3 py-1.5 font-medium text-slate-800 hover:bg-slate-50 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
        >
          Reload
        </button>
      </div>
    )
  }
}
