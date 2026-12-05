import { useEffect, useState } from 'react'
import { Image as ImageIcon, X } from '../ui/icons'
import { subscribeImageNotices, type ImageNotice } from './imageNotices'
import { imageNoticeCopy, showImageNotice } from '../lib/studentUx'

const AUTO_DISMISS_MS = 20_000

/**
 * Calm, non-blocking notice for images: refused at intake, added smaller, or
 * (from the server's imagesNotStored) kept in the record as a placeholder.
 * Bottom-left so it never covers the paste/source toast on the right. Repeat
 * "not stored" notices while it is showing add up into one count.
 * The quiz page passes `where="quiz"` (saving words, never "record") and
 * `blind`, where the "not stored" notice is withheld (showImageNotice).
 */
export function ImageNoticeToast({ where = 'document', blind = false }: { where?: 'document' | 'quiz'; blind?: boolean } = {}) {
  const [notice, setNotice] = useState<ImageNotice | null>(null)

  useEffect(() => subscribeImageNotices((n) => {
    // Filtered here, not at render, so a withheld notice never replaces one showing.
    if (!showImageNotice(n, { blind })) return
    // Repeat "not stored" notices of the same kind add up; a recovered one
    // (the page shows the placeholder) and a live one (the page still shows
    // the image) say different things, so the newer replaces the older.
    setNotice((cur) => cur && cur.kind === 'not-stored' && n.kind === 'not-stored' && !!cur.recovered === !!n.recovered
      ? { ...n, count: cur.count + n.count }
      : n)
  }), [blind])

  useEffect(() => {
    if (!notice) return
    const t = window.setTimeout(() => setNotice(null), AUTO_DISMISS_MS)
    return () => window.clearTimeout(t)
  }, [notice])

  if (!notice) return null
  const copy = imageNoticeCopy(notice, where)
  return (
    <div
      className="pointer-events-auto fixed bottom-6 left-4 z-40 w-[340px] max-w-[calc(100vw-2rem)] rounded-lg border border-slate-200 bg-white p-3 shadow-lg ring-1 ring-slate-900/5 sm:left-6 dark:border-slate-700 dark:bg-slate-900"
      role="status"
      aria-live="polite"
    >
      <div className="flex items-start gap-2.5">
        <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300">
          <ImageIcon size={14} />
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-xs font-medium text-slate-800 dark:text-slate-100">{copy.title}</p>
          <p className="mt-0.5 text-[11px] leading-snug text-slate-600 dark:text-slate-400">{copy.body}</p>
        </div>
        <button
          type="button"
          onClick={() => setNotice(null)}
          title="Dismiss"
          aria-label="Dismiss"
          className="-mr-1 -mt-1 rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800"
        >
          <X size={13} />
        </button>
      </div>
    </div>
  )
}
