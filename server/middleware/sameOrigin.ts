import type { Request, Response, NextFunction } from 'express'

/** Cross-site request forgery guard for state-changing API calls.
 *
 * Every legitimate state change comes from this origin's own pages (or from
 * non-browser scripts, which send neither header). SameSite=Lax cookies are
 * not enough on their own: the pilot and the public demo are the same *site*
 * (*.draftrace.com). LMS launches are the one deliberate exception: Canvas
 * posts them cross-site. Mount on '/api'.
 */
const CROSS_SITE_ALLOWED = /^\/api\/(lti|lti13)\/launch$/

export function refuseCrossSite(req: Request, res: Response, next: NextFunction) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next()
  if (CROSS_SITE_ALLOWED.test(req.originalUrl.split('?')[0])) return next()
  const site = req.get('sec-fetch-site')
  const origin = req.get('origin')
  const sameOrigin = site
    ? site === 'same-origin' || site === 'none'
    : !origin || origin === `${req.protocol}://${req.get('host')}`
  if (sameOrigin) return next()
  res.status(403).json({ error: 'cross-site request refused', code: 'cross_site' })
}
