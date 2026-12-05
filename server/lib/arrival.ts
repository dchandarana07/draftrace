/**
 * When a request reached the server: stamped once its body has been read (server/index.ts mounts
 * stampArrival right after smallBodyParser), and before the caller is identified (a database
 * query), so a submit is judged by the moment it arrived even when the server is busy
 * (routes/code.ts submit).
 *
 * Not before the body: a client can send its headers in time and finish the body (which says how
 * far its work goes) minutes later. The recorder's uploads have their body read only after the
 * caller is identified (recorderBody.ts), so they are not stamped here; nothing reads their stamp,
 * and arrivedAt gives now for them, which is after their body too.
 */
import type { NextFunction, Request, Response } from 'express'
import { RECORDER_UPLOAD } from './recorderBody'

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Date.now() once the request's body had reached the server (stampArrival). */
      arrivedAt?: number
    }
  }
}

export function stampArrival(req: Request, _res: Response, next: NextFunction): void {
  if (!RECORDER_UPLOAD.test(req.path)) req.arrivedAt = Date.now()
  next()
}

/** The request's arrival stamp; now, for a request that was not stamped (a handler called directly, a recorder upload). */
export const arrivedAt = (req: Pick<Request, 'arrivedAt'>): number => req.arrivedAt ?? Date.now()
