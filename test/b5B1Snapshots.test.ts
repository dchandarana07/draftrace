/** Batch 5, item 41 (write side, contract C4), against a DISPOSABLE local
 *  PostgreSQL database. DRAFTTRACE_B5B1_TEST_URL must name drafttrace_b5b1_test
 *  on loopback; this suite resets that database's public schema.
 *
 *  The open editor posted the whole document every 30 s, embedded images
 *  included, even when nothing had changed, and every copy was stored. Now:
 *  - `{ ts, unchanged: true }` with no content only advances lastSeenAt;
 *  - a full document equal to the latest stored snapshot at or before its ts
 *    is not stored again (it still advances lastSeenAt). */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFile, readdir } from 'node:fs/promises'
import pg from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import * as schema from '../server/db/schema'

const url = process.env.DRAFTTRACE_B5B1_TEST_URL
const doc = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] })

describe.skipIf(!url)('snapshot heartbeat and repeat copies / real PostgreSQL', { timeout: 60_000 }, () => {
  let pool: pg.Pool
  let sessions: any
  let user: { id: string; handle: string; role: string }

  async function post(sid: string, body: Record<string, unknown>) {
    const route = sessions.stack.find((s: any) => s.route?.path === '/:id/snapshots' && s.route.methods.post).route
    const res: any = {
      statusCode: 200, body: undefined,
      status(n: number) { this.statusCode = n; return this },
      json(b: unknown) { this.body = b; return this },
    }
    await route.stack.at(-1).handle({ body, params: { id: sid }, user }, res, () => {})
    return res
  }
  const stored = async (sid: string) =>
    (await pool.query('select ts::int, content from snapshots where session_id = $1 order by ts, id', [sid])).rows
  const lastSeen = async (sid: string) =>
    new Date((await pool.query('select last_seen_at from sessions where id = $1', [sid])).rows[0].last_seen_at).getTime()
  async function newSession(extra: Record<string, unknown> = {}) {
    return (await drizzle(pool, { schema }).insert(schema.sessions).values({
      userId: user.id, title: 'draft', lastSeenAt: new Date(Date.now() - 3_600_000), ...extra,
    }).returning())[0]
  }

  beforeAll(async () => {
    const target = new URL(url!)
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) || target.pathname !== '/drafttrace_b5b1_test') {
      throw new Error('Only the disposable loopback b5b1 test database is permitted')
    }
    pool = new pg.Pool({ connectionString: url, max: 5 })
    await pool.query('drop schema public cascade; create schema public')
    for (const file of (await readdir('drizzle')).filter((n) => n.endsWith('.sql')).sort()) {
      await pool.query(await readFile(`drizzle/${file}`, 'utf8'))
    }
    vi.doMock('../server/db/client', () => ({ db: drizzle(pool, { schema }), schema, pool }))
    vi.doMock('../server/lib/heavy', () => ({ runHeavy: vi.fn() }))
    sessions = (await import('../server/routes/sessions')).default
  }, 60_000)
  beforeEach(async () => {
    await pool.query('truncate users, sessions, snapshots cascade')
    user = (await drizzle(pool, { schema }).insert(schema.users).values({ handle: 'lti_writer', role: 'student', name: 'W' }).returning())[0] as typeof user
  })
  afterAll(async () => { await pool?.end() })

  it('a heartbeat without the document stores nothing and keeps the attempt marked open', async () => {
    const s = await newSession()
    expect((await post(s.id, { ts: 1, content: doc('hello') })).body).toEqual({ ok: true })
    await pool.query("update sessions set last_seen_at = now() - interval '1 hour' where id = $1", [s.id])
    const before = Date.now() - 1000
    const beat = await post(s.id, { ts: 31_000, unchanged: true })
    expect([beat.statusCode, beat.body]).toEqual([200, { ok: true, unchanged: true }])
    expect(await stored(s.id)).toHaveLength(1)
    expect(await lastSeen(s.id)).toBeGreaterThanOrEqual(before)
  })

  it('a heartbeat runs the same checks: a sealed or unknown attempt is refused, a bad ts is a 400', async () => {
    const sealed = await newSession({ submittedAt: new Date() })
    const seenBefore = await lastSeen(sealed.id)
    expect((await post(sealed.id, { ts: 5, unchanged: true })).statusCode).toBe(409)
    expect(await lastSeen(sealed.id)).toBe(seenBefore)
    expect((await post('00000000-0000-4000-8000-000000000000', { ts: 5, unchanged: true })).statusCode).toBe(404)
    const s = await newSession()
    for (const ts of [undefined, -1, 1.5, '5']) expect((await post(s.id, { ts, unchanged: true })).statusCode).toBe(400)
    // Not the heartbeat shape (it carries a document): stored like any snapshot.
    expect((await post(s.id, { ts: 7, unchanged: true, content: doc('x') })).body).toEqual({ ok: true })
    expect(await stored(s.id)).toHaveLength(1)
  })

  it('a repeated document is stored once, whatever its key order; it still counts as activity', async () => {
    const s = await newSession()
    await post(s.id, { ts: 1, content: doc('same') })
    await pool.query("update sessions set last_seen_at = now() - interval '1 hour' where id = $1", [s.id])
    const before = Date.now() - 1000
    const reordered = { content: [{ content: [{ text: 'same', type: 'text' }], type: 'paragraph' }], type: 'doc' }
    const again = await post(s.id, { ts: 2, content: reordered })
    expect([again.statusCode, again.body]).toEqual([200, { ok: true, duplicate: true }])
    expect(await stored(s.id)).toHaveLength(1)
    expect(await lastSeen(s.id)).toBeGreaterThanOrEqual(before)
  })

  it('A, B, A stores three: only an immediate repeat is skipped', async () => {
    const s = await newSession()
    await post(s.id, { ts: 1, content: doc('A') })
    await post(s.id, { ts: 2, content: doc('B') })
    await post(s.id, { ts: 3, content: doc('A') })
    expect((await stored(s.id)).map((r) => r.content.content[0].content[0].text)).toEqual(['A', 'B', 'A'])
  })

  it('compares with the latest snapshot at or before the new ts, so an out-of-order copy is kept', async () => {
    const s = await newSession()
    await post(s.id, { ts: 10, content: doc('A') })
    await post(s.id, { ts: 20, content: doc('B') })
    // Same as the one before it in time: a repeat.
    expect((await post(s.id, { ts: 15, content: doc('A') })).body).toEqual({ ok: true, duplicate: true })
    // Earlier than everything stored: nothing before it to repeat. Kept.
    expect((await post(s.id, { ts: 5, content: doc('B') })).body).toEqual({ ok: true })
    expect((await stored(s.id)).map((r) => [r.ts, r.content.content[0].content[0].text])).toEqual([[5, 'B'], [10, 'A'], [20, 'B']])
  })

  it('a document holding a NUL is compared and stored as the replaced text', async () => {
    const s = await newSession()
    expect((await post(s.id, { ts: 1, content: doc('a\0b') })).body).toEqual({ ok: true })
    expect((await post(s.id, { ts: 2, content: doc('a\0b') })).body).toEqual({ ok: true, duplicate: true })
    expect(await stored(s.id)).toHaveLength(1)
  })
})
