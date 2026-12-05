/**
 * A submit is judged at the moment it reached the server (routes/code.ts submit). That moment is
 * stamped once the request's body has been read (lib/arrival.ts), never before: a client can send
 * its headers in time and finish the body, which says how far its work goes, minutes later. It is
 * still taken before the caller is looked up in the database, so a busy pool does not move it later.
 * (test/codeSubmitTiming.test.ts sends a stalled body to the real submit route.)
 */
import { describe, expect, it, vi } from 'vitest'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import express from 'express'
import { arrivedAt, stampArrival } from '../server/lib/arrival'
import { smallBodyParser } from '../server/lib/recorderBody'

// The body parsers' module also holds the ingest quota, which reads the database; never reached here.
vi.mock('../server/db/client', () => ({ db: {}, schema: {} }))

describe('the arrival stamp', () => {
  it('is mounted right after the small body parser: after the body is read, before cookies and identifying the caller', async () => {
    const src = await readFile('server/index.ts', 'utf8')
    const at = (s: string) => {
      const i = src.indexOf(s)
      expect(i, s).toBeGreaterThan(-1)
      return i
    }
    const stamp = at('app.use(stampArrival)')
    const body = at('app.use(smallBodyParser)')
    expect(body).toBeLessThan(stamp)
    // Nothing mounted between the two.
    expect(src.slice(body + 'app.use(smallBodyParser)'.length, stamp)).not.toMatch(/app\.use\(/)
    for (const later of ['app.use(cookieParser(', "app.use('/api', attachUser)", 'app.use(recorderBodyParser)', "app.use('/api/code', codeRouter)"]) {
      expect(stamp, later).toBeLessThan(at(later))
    }
    expect(src.match(/app\.use\(stampArrival\)/g)).toHaveLength(1)
  })

  it('is taken when a slowly sent body has arrived, and before a slow lookup of the caller', async () => {
    const app = express()
    app.use(smallBodyParser)
    app.use(stampArrival)
    // Identifying the caller: a database query, slow when the pool is busy.
    app.use((_req, _res, next) => { setTimeout(next, 300) })
    app.post('/api/code/attempts/:id/submit', (req, res) => {
      res.json({ arrived: arrivedAt(req), handled: Date.now(), body: req.body })
    })
    const server = createServer(app)
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    try {
      const { port } = server.address() as AddressInfo
      const sent = Date.now()
      // The body comes slowly, in two parts.
      const body = JSON.stringify({ writer: 'w', lastSeq: 3 })
      const stream = new ReadableStream<Uint8Array>({
        async start(c) {
          c.enqueue(new TextEncoder().encode(body.slice(0, 5)))
          await new Promise((r) => setTimeout(r, 400))
          c.enqueue(new TextEncoder().encode(body.slice(5)))
          c.close()
        },
      })
      const r = await fetch(`http://127.0.0.1:${port}/api/code/attempts/x/submit`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: stream, duplex: 'half',
      } as RequestInit)
      const got = await r.json() as { arrived: number; handled: number; body: unknown }
      expect(got.body).toEqual({ writer: 'w', lastSeq: 3 })
      // Not when the headers came: when the rest of the body did.
      expect(got.arrived - sent).toBeGreaterThanOrEqual(380)
      // And not after the caller was looked up.
      expect(got.handled - got.arrived).toBeGreaterThanOrEqual(280)
    } finally {
      server.close()
    }
  })

  it('leaves the recorder uploads unstamped (their body is read later), and falls back to now', () => {
    const req = { path: '/api/code/attempts/x/events' } as any
    stampArrival(req, {} as any, () => {})
    expect(req.arrivedAt).toBeUndefined()
    const sub = { path: '/api/code/attempts/x/submit' } as any
    stampArrival(sub, {} as any, () => {})
    expect(typeof sub.arrivedAt).toBe('number')
    const before = Date.now()
    expect(arrivedAt({})).toBeGreaterThanOrEqual(before)
    expect(arrivedAt({ arrivedAt: 5 })).toBe(5)
  })
})
