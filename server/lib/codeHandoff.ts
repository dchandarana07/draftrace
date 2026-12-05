/**
 * Moving an LMS-launched student from the Canvas frame into a tab of its own.
 *
 * The coding workspace never runs inside another site's frame (codeStatic.ts),
 * and a cookie set inside a third-party frame commonly does not reach a
 * top-level tab of the same site (Safari blocks such cookies, Firefox keeps
 * them in a separate jar, Chrome may). So the launch hands the identity over
 * with a ticket:
 *
 *  - Minted only by a verified LTI launch (routes/lti.ts) or by a request that
 *    already carries this person's own identity cookie (GET /api/code/lms/open,
 *    the student home inside the frame), always for that one person and one
 *    coding assignment.
 *  - 32 random bytes; only its SHA-256 is kept, in this process (the app runs
 *    as a single instance; see NonceStore). TICKET_TTL_MS long, used once:
 *    redeeming deletes it before anything else happens. One live ticket per
 *    person and assignment: a new one replaces the last, so nobody can fill
 *    the store by asking again and again (it holds at most one per person per
 *    coding assignment they can open).
 *  - Never in a URL. The launch response itself is the page that holds it, in
 *    a POST form (handoffPage). In the frame, the student's click submits that
 *    form into a new tab; when the launch is already a top-level page (Canvas
 *    "load in a new tab"), the page submits it at once. A link cannot carry a
 *    ticket, and the redeem route takes no cross-site POST (refuseCrossSite),
 *    so no other site can sign a visitor in with a ticket of its own.
 *  - Redeeming sets the identity cookie in the new tab, through issueUserCookie
 *    with the attributes an LMS account is issued with but as a browser-session
 *    cookie (gone when the browser closes; shared lab computers), and goes to the
 *    assignment's entry page named by the ticket, never by the request. Nothing
 *    starts there until the student presses the button: no attempt, no clock.
 */
import { createHash, randomBytes } from 'node:crypto'
import type { Response } from 'express'
import { frameAncestors } from './frameAncestors'
import { windowState, type AssignmentWindowFields } from './assignmentGate'
import { log } from './log'

/** The frame-ancestors list the app sends (index.ts), for the pages rendered here. */
const FRAME_ANCESTORS = frameAncestors(process.env).replace(/^frame-ancestors\s+/, '')

export const TICKET_TTL_MS = 10 * 60_000

/** The name a coding assignment's pages may show a visitor (the entry page's
 *  rule, routes/code.ts): an unpublished one is named only to its staff and to
 *  someone who already has an attempt. The hand-off page follows it too. */
export function visibleTitle(a: AssignmentWindowFields & { title: string }, mine: boolean, owner: boolean): string | null {
  return windowState(a) === 'unpublished' && !mine && !owner ? null : a.title
}
const MAX_TICKETS = 20_000

type Ticket = { userId: string; assignmentId: string; expiresAt: number }
const tickets = new Map<string, Ticket>()
/** person + assignment → the digest of their live ticket. */
const latest = new Map<string, string>()
const pairKey = (userId: string, assignmentId: string) => `${userId}\0${assignmentId}`

const digest = (token: string) => createHash('sha256').update(token).digest('hex')

function forget(key: string, t: Ticket) {
  tickets.delete(key)
  const pair = pairKey(t.userId, t.assignmentId)
  if (latest.get(pair) === key) latest.delete(pair)
}

function sweep(now: number) {
  for (const [k, t] of tickets) if (t.expiresAt <= now) forget(k, t)
}

/** A new ticket for this person and assignment, or null when the store is full of live ones. */
export function mintTicket(userId: string, assignmentId: string, now = Date.now()): { token: string; expiresAt: number } | null {
  const pair = pairKey(userId, assignmentId)
  const previous = latest.get(pair)
  if (previous) tickets.delete(previous)
  if (tickets.size >= MAX_TICKETS) sweep(now)
  if (tickets.size >= MAX_TICKETS) return null
  const token = randomBytes(32).toString('base64url')
  const expiresAt = now + TICKET_TTL_MS
  const key = digest(token)
  tickets.set(key, { userId, assignmentId, expiresAt })
  latest.set(pair, key)
  return { token, expiresAt }
}

export type Redeemed = { ok: true; userId: string; assignmentId: string } | { ok: false; reason: 'unknown' | 'expired' }

/** Use a ticket. It is gone after this call whatever the outcome; a used ticket is 'unknown'. */
export function redeemTicket(token: unknown, now = Date.now()): Redeemed {
  if (typeof token !== 'string' || token.length < 20 || token.length > 100) return { ok: false, reason: 'unknown' }
  const key = digest(token)
  const t = tickets.get(key)
  if (!t) return { ok: false, reason: 'unknown' }
  forget(key, t)
  if (t.expiresAt <= now) return { ok: false, reason: 'expired' }
  return { ok: true, userId: t.userId, assignmentId: t.assignmentId }
}

/** For tests. */
export function resetTickets(): void {
  tickets.clear()
  latest.clear()
}

/** For tests: how many tickets are held. */
export function ticketCount(): number {
  return tickets.size
}

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

/** Headers for the small server-rendered pages below: no third-party anything, the form posts only here. */
export function pageHeaders(frameAncestors: string, nonce?: string): Record<string, string> {
  return {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    // same-origin, not no-referrer: a page with no-referrer posts with
    // Origin: null, which refuseCrossSite refuses where Sec-Fetch-Site is not sent.
    'Referrer-Policy': 'same-origin',
    'Content-Security-Policy': [
      "default-src 'none'",
      "style-src 'unsafe-inline'",
      nonce ? `script-src 'nonce-${nonce}'` : "script-src 'none'",
      "form-action 'self'",
      "base-uri 'none'",
      `frame-ancestors ${frameAncestors}`,
    ].join('; '),
  }
}

const STYLE = `
  :root { color-scheme: light dark; }
  body { margin: 0; font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; background: #f8fafc; color: #0f172a; }
  main { box-sizing: border-box; max-width: 32rem; margin: 2rem auto; padding: 1.5rem; background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; }
  .kicker { margin: 0; font-size: 13px; color: #64748b; }
  h1 { margin: .25rem 0 0; font-size: 1.25rem; }
  p { margin: 1rem 0 0; color: #334155; }
  button { margin-top: 1.25rem; width: 100%; padding: .65rem 1rem; font: inherit; font-weight: 500; color: #fff; background: #4f46e5; border: 0; border-radius: 8px; cursor: pointer; }
  button:hover { background: #4338ca; }
  button:focus-visible { outline: 2px solid #6366f1; outline-offset: 2px; }
  [hidden] { display: none !important; }
  @media (prefers-color-scheme: dark) {
    body { background: #020617; color: #f1f5f9; }
    main { background: #0f172a; border-color: #1e293b; }
    p { color: #cbd5e1; }
    .kicker { color: #94a3b8; }
  }
  @media (max-width: 34rem) { main { margin: 1rem; } }
`

function shell(title: string, body: string, nonce?: string, script?: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title><style>${STYLE}</style></head><body><main>${body}</main>${script && nonce ? `<script nonce="${nonce}">${script}</script>` : ''}</body></html>`
}

/**
 * The page a launch answers with. Framed (the usual Canvas embed): one button
 * that submits the ticket into a new tab. Top level: submits it right away.
 * The ticket's lifetime is shown as a reload prompt once it is nearly over.
 */
export function handoffPage(opts: { title: string | null; token: string; assignmentId: string; nonce: string; ttlMs?: number }): string {
  const ttl = opts.ttlMs ?? TICKET_TTL_MS
  // No title: the assignment is not published, and the entry page does not name it either.
  const body = `
    ${opts.title === null ? '<h1>Coding assignment</h1>' : `<p class="kicker">Coding assignment</p>
    <h1>${esc(opts.title)}</h1>`}
    <p id="intro">This assignment opens in its own browser tab. Nothing has started yet, and no time is running.</p>
    <form id="go" method="post" action="/api/code/lms/redeem" target="_blank">
      <input type="hidden" name="ticket" value="${esc(opts.token)}">
      <input type="hidden" name="assignment" value="${esc(opts.assignmentId)}">
      <button type="submit">Open in a new tab</button>
    </form>
    <p id="opened" hidden>The assignment should now be open in a new tab. If no tab opened, or you closed it, reload the course page in Canvas and open the assignment again.</p>
    <p id="stale" hidden>This page has been open for a while. Reload the course page in Canvas to open the assignment.</p>`
  const script = `(function () {
    var framed = true;
    try { framed = window.top !== window.self; } catch (e) { framed = true; }
    var form = document.getElementById('go');
    if (!framed) { form.target = '_self'; form.submit(); return; }
    form.addEventListener('submit', function () {
      setTimeout(function () { form.hidden = true; document.getElementById('opened').hidden = false; }, 0);
    });
    setTimeout(function () {
      form.hidden = true;
      document.getElementById('opened').hidden = true;
      document.getElementById('stale').hidden = false;
    }, ${Math.max(5_000, ttl - 20_000)});
  })();`
  return shell(opts.title ?? 'Coding assignment', body, opts.nonce, script)
}

/** A plain message page (expired ticket, assignment not set up yet, and so on). */
export function messagePage(title: string, message: string): string {
  return shell(title, `<h1>${esc(title)}</h1><p>${esc(message)}</p>`)
}

const newNonce = () => randomBytes(16).toString('base64')

/** Answers with a message page. */
export function sendPage(res: Response, status: number, title: string, message: string): void {
  for (const [k, v] of Object.entries(pageHeaders(FRAME_ANCESTORS))) res.setHeader(k, v)
  res.status(status).send(messagePage(title, message))
}

/** Answers with the hand-off page for this person and coding assignment, with a fresh ticket.
 *  `title` is null where the assignment's entry page would not name it (unpublished). */
export function sendHandoff(res: Response, userId: string, a: { id: string; title: string | null }): void {
  const ticket = mintTicket(userId, a.id)
  if (!ticket) {
    log.error('code_handoff_store_full', {})
    res.setHeader('Retry-After', '60')
    sendPage(res, 503, 'Try again in a minute', 'Too many students are opening assignments right now. Reload this page in a minute.')
    return
  }
  const nonce = newNonce()
  for (const [k, v] of Object.entries(pageHeaders(FRAME_ANCESTORS, nonce))) res.setHeader(k, v)
  res.status(200).send(handoffPage({ title: a.title, token: ticket.token, assignmentId: a.id, nonce }))
}

/** What a student's launch gets when the course's assignment is meant for code but is not set up yet. */
export function sendNotSetUp(res: Response): void {
  sendPage(res, 200, 'Not set up yet', 'Your instructor has not set up this coding assignment yet. Try again later from your course.')
}
