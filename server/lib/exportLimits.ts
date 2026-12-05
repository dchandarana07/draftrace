import type { Request, Response, NextFunction } from 'express'

export const MAX_EXPORT_SESSIONS = 2000
export const MAX_EXPORT_BYTES = 64 * 1024 * 1024
export const MAX_SESSION_EXPORT_BYTES = 16 * 1024 * 1024
export class ExportLimitError extends Error {
  constructor(message: string) { super(message); this.name = 'ExportLimitError' }
}
/** One session is over the per-session bound. Class exports skip it and list
 * it, instead of letting a single oversized recording fail the whole class. */
export class SessionTooLargeError extends ExportLimitError {
  constructor(message: string) { super(message); this.name = 'SessionTooLargeError' }
}

let active = 0
/** The release callback belongs to the work's finally block: a disconnected
 * client does not release capacity while its database request still runs. */
export function admitExport(_req: Request, res: Response, next: NextFunction) {
  if (active >= 1) {
    res.setHeader('Retry-After', '10')
    res.status(503).json({ error: 'Another export is running. Please retry shortly.', code: 'export_busy' })
    return
  }
  active++
  let released = false
  res.locals.releaseExport = () => { if (!released) { released = true; active-- } }
  next()
}

export function releaseExport(res: Response) { res.locals.releaseExport?.() }
export function checkExportBytes(bytes: number, limit = MAX_EXPORT_BYTES) {
  if (bytes > limit) throw new ExportLimitError('Export exceeds the size limit. Export a smaller assignment.')
}
