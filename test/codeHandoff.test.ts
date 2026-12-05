/** The hand-off ticket (server/lib/codeHandoff.ts): one person, one coding
 *  assignment, used once, short-lived, kept only as a hash, and carried by a
 *  POST form on a page whose only script runs by nonce. */
import { beforeEach, describe, expect, it } from 'vitest'
import { TICKET_TTL_MS, handoffPage, messagePage, mintTicket, pageHeaders, redeemTicket, resetTickets, ticketCount } from '../server/lib/codeHandoff'

beforeEach(() => resetTickets())

describe('hand-off tickets', () => {
  it('redeem once, for the person and assignment it was made for', () => {
    const t = mintTicket('user-1', 'assignment-1')!
    expect(t.token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(redeemTicket(t.token)).toEqual({ ok: true, userId: 'user-1', assignmentId: 'assignment-1' })
    expect(redeemTicket(t.token)).toEqual({ ok: false, reason: 'unknown' })
  })

  it('expire after their lifetime, and are gone after a refused try', () => {
    const now = Date.now()
    const t = mintTicket('user-1', 'assignment-1', now)!
    expect(t.expiresAt - now).toBe(TICKET_TTL_MS)
    expect(TICKET_TTL_MS).toBeLessThanOrEqual(10 * 60_000)
    expect(redeemTicket(t.token, now + TICKET_TTL_MS + 1)).toEqual({ ok: false, reason: 'expired' })
    expect(redeemTicket(t.token, now)).toEqual({ ok: false, reason: 'unknown' })
  })

  it('refuse anything that is not a ticket', () => {
    for (const v of [undefined, null, 42, '', 'short', 'x'.repeat(43), 'x'.repeat(500), ['a']]) expect(redeemTicket(v).ok).toBe(false)
  })

  it('are distinct for every launch, and only the newest for a person and assignment works', () => {
    const minted = Array.from({ length: 200 }, () => mintTicket('u', 'a')!.token)
    expect(new Set(minted).size).toBe(200)
    // Asking again and again cannot fill the store: one live ticket per person and assignment.
    expect(ticketCount()).toBe(1)
    expect(redeemTicket(minted[0]).ok).toBe(false)
    expect(redeemTicket(minted[199])).toEqual({ ok: true, userId: 'u', assignmentId: 'a' })
    mintTicket('u', 'a'); mintTicket('u', 'b'); mintTicket('v', 'a')
    expect(ticketCount()).toBe(3)
  })
})

describe('the hand-off page', () => {
  const page = handoffPage({ title: '<img src=x onerror=alert(1)> & "quotes"', token: 'TOKEN_abc-123', assignmentId: 'a-1', nonce: 'NONCE' })

  it('carries the ticket only in a POST form to this app, never in a link', () => {
    expect(page).toContain('<form id="go" method="post" action="/api/code/lms/redeem" target="_blank">')
    expect(page).toContain('<input type="hidden" name="ticket" value="TOKEN_abc-123">')
    expect(page.match(/TOKEN_abc-123/g)).toHaveLength(1)
    expect(page).not.toMatch(/href=/)
  })

  it('escapes the title and runs only its own nonce script', () => {
    expect(page).not.toContain('<img')
    expect(page).toContain('&lt;img src=x onerror=alert(1)&gt; &amp; &quot;quotes&quot;')
    expect(page.match(/<script/g)).toHaveLength(1)
    expect(page).toContain('<script nonce="NONCE">')
    expect(messagePage('<b>t</b>', '<i>m</i>')).not.toMatch(/<b>|<i>|<script/)
  })

  it('is sent with a policy that allows no other script, posts only here, and is not cached', () => {
    const h = pageHeaders("'self' https://canvas.example.edu", 'NONCE')
    expect(h['Content-Security-Policy']).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-NONCE'; form-action 'self'; base-uri 'none'; frame-ancestors 'self' https://canvas.example.edu",
    )
    expect(h['Cache-Control']).toBe('no-store')
    expect(h['Referrer-Policy']).toBe('same-origin')
    expect(pageHeaders("'self'")['Content-Security-Policy']).toContain("script-src 'none'")
  })
})
