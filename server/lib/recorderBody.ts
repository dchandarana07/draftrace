/**
 * Request bodies. Only the recorder's upload routes need big bodies: 8 MiB for
 * snapshots and sources (snapshots carry the whole document JSON including
 * downscaled base64 images), 16 MiB for one event or a submitted document, so
 * an image the browser could not downscale is stored (see ingestQuota.ts)
 * rather than refused. Everything else is small. Big bodies are parsed only
 * AFTER the caller is identified, so an anonymous request cannot make the
 * server parse megabytes of JSON. Compressed request bodies are refused
 * (inflate: false): the client never sends them, and inflation turns a small
 * upload into a large parse.
 */
import express, { type Request, type Response, type NextFunction } from 'express'
import { LARGE_RECORDER_BODY_BYTES, RECORDER_BODY_BYTES } from './ingestQuota'

// The coding workspace's event upload is the same kind of route (a batch can carry large pastes).
export const RECORDER_UPLOAD = /^\/api\/(sessions\/[^/]+\/(events|snapshots|sources|submit)|code\/attempts\/[^/]+\/events)$/
const LARGE_RECORDER_UPLOAD = /^\/api\/sessions\/[^/]+\/(events|submit)$/
const smallJson = express.json({ limit: '1mb', inflate: false })
const recorderJson = express.json({ limit: RECORDER_BODY_BYTES, inflate: false })
const largeRecorderJson = express.json({ limit: LARGE_RECORDER_BODY_BYTES, inflate: false })

/** Mounted before user identification: every route except the recorder's uploads. */
export function smallBodyParser(req: Request, res: Response, next: NextFunction) {
  if (RECORDER_UPLOAD.test(req.path)) { next(); return }
  smallJson(req, res, next)
}

/** Mounted after attachUser: the recorder's uploads, for an identified caller only. */
export function recorderBodyParser(req: Request, res: Response, next: NextFunction) {
  if (!req.user || !RECORDER_UPLOAD.test(req.path)) { next(); return }
  const parse = LARGE_RECORDER_UPLOAD.test(req.path) ? largeRecorderJson : recorderJson
  parse(req, res, next)
}
