/**
 * File downloads that can fail politely. A bare <a href> to an export lands
 * the instructor on a raw JSON error page ("403 not your assignment",
 * "Another export is running") with no way back; fetching first lets the page
 * say what went wrong in a sentence and keep the instructor where they were.
 *
 * Exports are capped server-side (64 MB, server/lib/exportLimits.ts), so
 * holding one in memory as a Blob before saving it is fine.
 */
import { friendlyError } from './instructorUi'

export type DownloadResult = { ok: true; filename: string } | { ok: false; message: string }

/** The filename from a Content-Disposition header, or the fallback. */
export function filenameFromDisposition(header: string | null, fallback: string): string {
  if (!header) return fallback
  const star = /filename\*\s*=\s*(?:UTF-8'')?([^;]+)/i.exec(header)
  if (star) {
    try {
      const name = decodeURIComponent(star[1].trim().replace(/^"|"$/g, ''))
      if (name) return name
    } catch { /* fall through to the plain parameter */ }
  }
  const plain = /filename\s*=\s*"([^"]*)"|filename\s*=\s*([^;]+)/i.exec(header)
  const name = (plain?.[1] ?? plain?.[2] ?? '').trim()
  // Never let a header pick a path.
  return name ? name.replace(/[\\/]/g, '_') : fallback
}

/** What to tell the instructor when the server refused an export. */
export function downloadErrorMessage(status: number, body: { error?: unknown; code?: unknown } | null): string {
  const code = typeof body?.code === 'string' ? body.code : null
  const error = typeof body?.error === 'string' ? body.error : ''
  if (status === 401) return 'Your sign-in has expired. Reload the page to sign in again, then retry the download.'
  if (code === 'export_busy') {
    return 'Another download is being prepared on the server right now (perhaps by a colleague). Try again in about 10 seconds.'
  }
  if (code === 'export_too_large' || status === 413) {
    return 'This export is larger than the server can produce in one file. The Summary download is much smaller and should still work.'
  }
  if (status >= 500 && !error) return `The server could not prepare the download (error ${status}). Try again in a moment.`
  return friendlyError(`${status} ${error}`)
}

type Deps = {
  fetch: typeof fetch
  /** Hands the finished file to the browser. */
  save: (blob: Blob, filename: string) => void
}

function saveWithAnchor(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.rel = 'noopener'
  a.style.display = 'none'
  document.body.appendChild(a)
  a.click()
  a.remove()
  // Revoking at once can cancel the save in some browsers.
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
}

/** Fetch `url` and save it, or explain why not. Never throws. */
export async function downloadFile(
  url: string,
  fallbackName: string,
  deps: Deps = { fetch: (...args) => fetch(...args), save: saveWithAnchor },
): Promise<DownloadResult> {
  let res: Response
  try {
    res = await deps.fetch(url, { credentials: 'include' })
  } catch {
    return { ok: false, message: 'The download could not reach the server. Check your connection and try again.' }
  }
  if (!res.ok) {
    let body: { error?: unknown; code?: unknown } | null = null
    try { body = await res.json() } catch { body = null }
    return { ok: false, message: downloadErrorMessage(res.status, body) }
  }
  let blob: Blob
  try {
    blob = await res.blob()
  } catch {
    // The server stops a streamed export it cannot finish by cutting the
    // connection, so a partial file must never be saved as if complete.
    return { ok: false, message: 'The download was interrupted before it finished, so nothing was saved. Try again.' }
  }
  const filename = filenameFromDisposition(res.headers.get('Content-Disposition'), fallbackName)
  try {
    deps.save(blob, filename)
  } catch {
    return { ok: false, message: 'Your browser blocked the download. Allow downloads for this site and try again.' }
  }
  return { ok: true, filename }
}
