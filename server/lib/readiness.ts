/**
 * Who may read the operational detail behind GET /api/readiness.
 *
 * The route is public on purpose: uptime checks, the deploy script and the
 * container healthcheck poll it without signing in, and they need only the
 * status code plus {"ok":true,"db":"up"}. The rest (event-loop lag, replay
 * worker state, metrics queue depth, the Ask AI queue and provider cooldowns)
 * says how loaded the box is and when the assistant is cooling down. That is
 * operations detail for the people running it, not for any visitor.
 *
 * Detail goes to the admin account, and to a probe made from inside the
 * container itself (a monitoring script on the host can exec into it). "Inside"
 * is decided from the socket, never from req.ip: under `trust proxy` req.ip
 * comes from X-Forwarded-For, which a client can set whenever no proxy of
 * ours rewrote it. A request that carries that header was forwarded by
 * someone and is treated as remote even when the socket is loopback (a proxy
 * on the same host).
 */
import type { Request } from 'express'
import { isAdmin } from '../middleware/currentUser'

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

export function isInContainerProbe(req: Pick<Request, 'socket' | 'headers'>): boolean {
  const peer = req.socket?.remoteAddress ?? ''
  if (!LOOPBACK.has(peer)) return false
  return req.headers['x-forwarded-for'] === undefined && req.headers.forwarded === undefined
}

export function canSeeReadinessDetail(req: Pick<Request, 'socket' | 'headers' | 'user'>): boolean {
  return isAdmin(req.user) || isInContainerProbe(req)
}
