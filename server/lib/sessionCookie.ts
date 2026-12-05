/**
 * The identity cookie (asu_uid): what it carries and when the server stops
 * honouring it.
 *
 * Until 2026-11 the cookie was a bare signed user id. The signature stopped
 * forgery, but nothing on the server ever expired it: the browser dropped it
 * after its maxAge, while a copy taken from that browser (a shared machine, a
 * proxy log, malware) stayed valid forever, and "Sign out" only cleared the
 * one browser that pressed it.
 *
 * Now every issuer sets two signed cookies with the same attributes:
 *
 *     asu_uid         {<user id>}
 *     asu_uid_claims  v1.<user id>.<epoch>.<issued at, s>.<expires at, s>
 *
 *  - expires at: issued at + the cookie's own browser maxAge, so the server
 *    stops honouring it at the moment an honest browser would have dropped it
 *    anyway (12 h LMS, 24 h quiz link/guest, 30 days for sign-in codes). No
 *    honest writer loses access earlier than before; a copied cookie dies too.
 *  - epoch: users.session_epoch when it was issued. Raising the column signs
 *    the account out everywhere (sign-out, instructor code reissue/revoke).
 *
 * Why two cookies: rollback. The image before this release reads asu_uid and
 * passes its value straight to `users.id = $1` (a uuid column). A dotted v1
 * value there is a Postgres 22P02 error, which that image answers with 503 on
 * every request, sign-in included, until the cookie expires. So asu_uid stays
 * a value Postgres reads as the user id: the standard uuid form "surrounded
 * by braces", which the PostgreSQL manual (Data Types, UUID Type) lists as
 * accepted input. Pre-release cookies never had braces, and that is what
 * stops a downgrade: a braced id is honoured only together with a claims
 * cookie for the same id, so dropping the claims cookie to dodge the expiry
 * or the epoch leaves the browser signed out, not signed in on a legacy
 * cookie. test/sessionCookieRollback.test.ts runs the previous image's
 * attachUser on what this one issues.
 *
 * Unversioned cookies (a bare id, as the previous image issues them) are
 * honoured for LEGACY_GRACE_MS after users.cookies_versioned_at (the deploy,
 * for existing accounts) and only while the account's epoch is still 0, and
 * every one that arrives is re-issued in the new format with the attributes
 * its kind of account is issued with. No one is signed out by the release,
 * parallel requests that still carry the old value all pass, and after the
 * grace no bare id is accepted at all. A bare id the previous image issued
 * after a rollback is the same kind of cookie, so rolling forward again
 * within LEGACY_GRACE_MS of cookies_versioned_at signs no one out; a leftover
 * claims cookie in that browser is ignored. Later than that, or for an
 * account whose epoch was raised (it signed out, or its code was reissued),
 * a bare id from the rollback is refused and that person signs in again.
 */
import type { CookieOptions, Request, Response } from 'express'

export const USER_COOKIE = 'asu_uid'
/** Companion to USER_COOKIE: the expiry and epoch claims (see above). */
export const USER_CLAIMS_COOKIE = 'asu_uid_claims'

/** Longest lifetime any issuer uses (the code sign-in's 30 days). A value
 *  claiming more than this was not minted by this server's issuers. */
export const MAX_COOKIE_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000
/** Unversioned cookies lived at most 30 days in the browser. */
export const LEGACY_GRACE_MS = 30 * 24 * 60 * 60 * 1000
/** Clock slack between this server's issue time and later checks. */
const LEEWAY_MS = 60 * 1000

export type ParsedUserCookie =
  | { kind: 'v1'; uid: string; epoch: number; iat: number; exp: number }
  | { kind: 'legacy'; uid: string }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const BRACED_UUID = /^\{([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\}$/i
const V1 = /^v1\.([^.]+)\.(\d{1,9})\.(\d{1,12})\.(\d{1,12})$/

/** The claims cookie's value. */
export function encodeUserCookie(v: { uid: string; epoch: number; iatMs: number; expMs: number }): string {
  return `v1.${v.uid}.${v.epoch}.${Math.floor(v.iatMs / 1000)}.${Math.floor(v.expMs / 1000)}`
}

/** asu_uid's value: the id in a form the previous image can still look up. */
export function encodeUserIdCookie(uid: string): string {
  return `{${uid}}`
}

/** Shape of ONE value; the signature was already checked by cookie-parser (a
 *  bad one arrives as `false`). A legacy value is any other non-empty string
 *  without a dot or braces: user ids are UUIDs, and test fixtures use short
 *  ids. A braced id is never legacy: it is only valid with its claims cookie,
 *  so read a request with readUserCookie, not this. */
export function parseUserCookie(raw: unknown): ParsedUserCookie | null {
  if (typeof raw !== 'string' || !raw) return null
  const m = V1.exec(raw)
  if (m) {
    if (!UUID.test(m[1])) return null
    return { kind: 'v1', uid: m[1], epoch: Number(m[2]), iat: Number(m[3]) * 1000, exp: Number(m[4]) * 1000 }
  }
  if (raw.startsWith('v1.') || raw.includes('.') || raw.startsWith('{') || raw.length > 64) return null
  return { kind: 'legacy', uid: raw }
}

/**
 * The identity a request's signed cookies carry, or null when they carry none
 * this server honours (call only when asu_uid is present).
 *   - braced id (issued by this release): its claims cookie must be present,
 *     well formed and for the same id; anything else is null.
 *   - a v1 value in asu_uid itself (builds of this branch before the split):
 *     read as before.
 *   - any other value: a legacy bare id. A claims cookie beside it is ignored.
 */
export function readUserCookie(signed: Record<string, unknown> | null | undefined): ParsedUserCookie | null {
  const raw = signed?.[USER_COOKIE]
  if (typeof raw !== 'string' || !raw) return null
  const braced = BRACED_UUID.exec(raw)
  if (braced) {
    const claims = parseUserCookie(signed?.[USER_CLAIMS_COOKIE])
    if (!claims || claims.kind !== 'v1' || claims.uid.toLowerCase() !== braced[1].toLowerCase()) return null
    return claims
  }
  return parseUserCookie(raw)
}

/** Checks that need no database: a dead cookie is refused before the users
 *  query, so expired cookies cost nothing. */
export function cookieShapeVerdict(c: ParsedUserCookie, now: number): 'ok' | 'expired' | 'malformed' {
  if (c.kind === 'legacy') return 'ok'
  if (c.exp <= c.iat || c.exp - c.iat > MAX_COOKIE_LIFETIME_MS + LEEWAY_MS) return 'malformed'
  if (c.iat > now + 5 * LEEWAY_MS) return 'malformed'
  if (now > c.exp + LEEWAY_MS) return 'expired'
  return 'ok'
}

export type CookieUser = { id: string; sessionEpoch?: number | null; cookiesVersionedAt?: Date | string | null }

/** Checks against the account row. 'upgrade' = an unversioned cookie inside
 *  its grace window: honour it and re-issue (see reissueLegacyCookie). */
export function cookieUserVerdict(c: ParsedUserCookie, user: CookieUser, now: number): 'ok' | 'upgrade' | 'revoked' | 'legacy_expired' {
  const epoch = user.sessionEpoch ?? 0
  if (c.kind === 'v1') return c.epoch === epoch ? 'ok' : 'revoked'
  if (epoch !== 0) return 'revoked'
  // A row without the column (a stub, or a database not yet migrated): the
  // upgrade itself is still the safe move, and the next request is v1.
  const since = user.cookiesVersionedAt ? new Date(user.cookiesVersionedAt).getTime() : now
  return now <= since + LEGACY_GRACE_MS ? 'upgrade' : 'legacy_expired'
}

/** Set the identity cookie pair. Every issuer goes through here: the lifetime
 *  the server enforces is the opts.maxAge the browser is given, and both
 *  cookies get the same attributes (an LMS iframe must receive both).
 *
 *  `browserSession: true` gives the browser no lifetime at all (no Max-Age, no
 *  Expires): the pair is dropped when the browser closes, and the server still
 *  stops honouring it after opts.maxAge. For a sign-in on what may be a shared
 *  computer (routes/code.ts, the course hand-off). */
export function issueUserCookie(
  res: Response,
  user: { id: string; sessionEpoch?: number | null },
  opts: CookieOptions & { maxAge: number; browserSession?: boolean },
  now = Date.now(),
) {
  const { browserSession, ...cookieOpts } = opts
  const maxAge = Math.min(cookieOpts.maxAge, MAX_COOKIE_LIFETIME_MS)
  const claims = encodeUserCookie({ uid: user.id, epoch: user.sessionEpoch ?? 0, iatMs: now, expMs: now + maxAge })
  const attrs: CookieOptions = { ...cookieOpts, maxAge, httpOnly: true, signed: true }
  if (browserSession) {
    delete attrs.maxAge
    delete attrs.expires
  }
  res.cookie(USER_COOKIE, encodeUserIdCookie(user.id), attrs)
  res.cookie(USER_CLAIMS_COOKIE, claims, attrs)
}

/** Clear both identity cookies (sign-out). */
export function clearUserCookie(res: Pick<Response, 'clearCookie'>) {
  res.clearCookie(USER_COOKIE)
  res.clearCookie(USER_CLAIMS_COOKIE)
}

/** The attributes each kind of account is issued with today, for re-issuing
 *  an unversioned cookie whose original attributes the server never saw.
 *  LMS accounts get the in-iframe cookie (SameSite=None; Secure) when the
 *  request is HTTPS: a Lax re-issue would sign every Canvas student out of
 *  the embedded tool. */
export function legacyReissueOptions(
  req: Pick<Request, 'secure'>,
  user: { handle: string; ltiUserId?: string | null },
): CookieOptions & { maxAge: number } {
  const secure = !!req.secure
  if (user.ltiUserId && secure) return { sameSite: 'none', secure: true, maxAge: 12 * 60 * 60 * 1000 }
  const day = 24 * 60 * 60 * 1000
  const short = user.handle.startsWith('quiz-') || user.handle.startsWith('guest-') || !!user.ltiUserId
  return { sameSite: 'lax', secure, maxAge: short ? (user.ltiUserId ? 12 * 60 * 60 * 1000 : day) : MAX_COOKIE_LIFETIME_MS }
}
