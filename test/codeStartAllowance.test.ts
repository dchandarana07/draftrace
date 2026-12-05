import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import express from 'express'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'

// The limiter alone: the database is never reached.
vi.mock('../server/db/client', () => ({ db: {}, schema: {} }))

/** A class behind one campus address starts a coding assignment in the same few minutes, and
 *  none of them has an identity until /start gives one. Their requests can only be counted by
 *  address, so that allowance is a class's, while a known identity keeps its own smaller one. */
describe('how many start, claim and submit requests are let through', () => {
  let server: Server
  let base = ''
  beforeAll(async () => {
    const { perStudent } = await import('../server/routes/code')
    const app = express()
    app.use((req, _res, next) => {
      const id = req.get('x-test-user')
      if (id) (req as unknown as { user: { id: string } }).user = { id }
      next()
    })
    app.post('/start', perStudent, (_req, res) => { res.json({ ok: true }) })
    await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve) })
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  afterAll(() => new Promise<void>((resolve) => { server.close(() => resolve()) }))

  const post = (user?: string) => fetch(`${base}/start`, { method: 'POST', headers: user ? { 'x-test-user': user } : {} }).then((r) => r.status)

  it('400 students with no identity yet, all from one address, are all let through', async () => {
    const statuses: number[] = []
    for (let i = 0; i < 16; i++) statuses.push(...await Promise.all(Array.from({ length: 25 }, () => post())))
    expect(statuses.filter((s) => s !== 200)).toEqual([])
  })

  it('one identity is held to its own allowance, and another identity is not affected by it', async () => {
    const { PER_STUDENT } = await import('../server/routes/code')
    const statuses: number[] = []
    for (let i = 0; i < PER_STUDENT.perIdentity + 5; i++) statuses.push(await post('student-a'))
    expect(statuses.slice(0, PER_STUDENT.perIdentity).every((s) => s === 200)).toBe(true)
    expect(statuses.slice(PER_STUDENT.perIdentity)).toEqual([429, 429, 429, 429, 429])
    expect(await post('student-b')).toBe(200)
  })
})
