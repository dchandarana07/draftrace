/** The body-size wiring in front of every recorder upload, with real express.json. */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import express from 'express'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
vi.mock('../server/db/client', () => ({ db: {}, schema: {} }))
import { recorderBodyParser, smallBodyParser } from '../server/lib/recorderBody'
import { LARGE_RECORDER_BODY_BYTES, RECORDER_BODY_BYTES } from '../server/lib/ingestQuota'

let server: Server
let base = ''
beforeAll(async () => {
  const app = express()
  app.use(smallBodyParser)
  app.use((req, _res, next) => { if (req.headers['x-user']) (req as unknown as { user: object }).user = { id: 'u' }; next() })
  app.use(recorderBodyParser)
  app.post(/.*/, (req, res) => { res.json({ parsed: req.body !== undefined && Object.keys(req.body ?? {}).length > 0 }) })
  app.use((err: { type?: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(err.type === 'entity.too.large' ? 413 : 500).json({})
  })
  await new Promise<void>((ok) => { server = app.listen(0, ok) })
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => new Promise<void>((ok) => server.close(() => ok())))

const sid = '00000000-0000-4000-8000-000000000001'
const body = (bytes: number) => JSON.stringify({ events: [{ steps: ['x'.repeat(bytes)] }] })
const post = (path: string, bytes: number, user = true) => fetch(base + path, {
  method: 'POST', body: body(bytes),
  headers: { 'content-type': 'application/json', ...(user ? { 'x-user': '1' } : {}) },
})

describe('recorder body limits', () => {
  it('admits an event body over the old 8 MiB limit and under 16 MiB', async () => {
    const r = await post(`/api/sessions/${sid}/events`, RECORDER_BODY_BYTES + 1024)
    expect(r.status).toBe(200)
    expect(await r.json()).toEqual({ parsed: true })
  })
  it('admits a submit body over 8 MiB too', async () => {
    expect((await post(`/api/sessions/${sid}/submit`, RECORDER_BODY_BYTES + 1024)).status).toBe(200)
  })
  it('still refuses an event body over 16 MiB', async () => {
    expect((await post(`/api/sessions/${sid}/events`, LARGE_RECORDER_BODY_BYTES + 1024)).status).toBe(413)
  })
  it('keeps snapshots and sources at 8 MiB', async () => {
    expect((await post(`/api/sessions/${sid}/snapshots`, RECORDER_BODY_BYTES + 1024)).status).toBe(413)
    expect((await post(`/api/sessions/${sid}/sources`, RECORDER_BODY_BYTES + 1024)).status).toBe(413)
    expect((await post(`/api/sessions/${sid}/snapshots`, RECORDER_BODY_BYTES - 1024)).status).toBe(200)
  })
  it('never parses a large body for an anonymous caller, and keeps other routes at 1 MB', async () => {
    expect(await (await post(`/api/sessions/${sid}/events`, 2_000_000, false)).json()).toEqual({ parsed: false })
    expect((await post('/api/chat', 2_000_000)).status).toBe(413)
  })
})
