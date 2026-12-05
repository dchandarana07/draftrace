/** Every instructor export writes one structured log line, like the deletion
 *  audit (`data_deleted`): who, which assignment, which kind, how it ended,
 *  and sizes only. Never the title, a filename, student names or content.
 *  A raw dump cut short still logs: part of it has already left the server.
 *  Stub DB; the three export routes run through their real exportRoute wrapper. */
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const SECRET_TITLE = 'SECRET_TITLE_SENTINEL'
const SECRET_NAME = 'SECRET_STUDENT_SENTINEL'
const SECRET_TEXT = 'SECRET_ANSWER_SENTINEL'
const aid = '00000000-0000-4000-8000-0000000000a1'
const state = vi.hoisted(() => ({
  zip: (async () => Buffer.from('zip')) as (...a: unknown[]) => Promise<Buffer>,
  raw: null as null | ((...a: unknown[]) => AsyncGenerator<string>),
}))

vi.mock('../server/db/client', async () => {
  const schema = await import('../server/db/schema')
  const query = (rows: (table: unknown) => unknown[]) => {
    let table: unknown
    const q: Record<string, unknown> = new Proxy({}, {
      get: (_t, key) => {
        if (key === 'then') return (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) => Promise.resolve(rows(table)).then(ok, bad)
        if (key === 'from') return (t: unknown) => { table = t; return q }
        return () => q
      },
    })
    return q
  }
  // Read when a query runs (after this file's consts exist), not when hoisted.
  const rows = (table: unknown) => table === schema.assignments
    ? [{ title: SECRET_TITLE, blind: false }]
    : table === schema.sessions
      ? [{ sessionId: 's1', userId: 'u1', name: SECRET_NAME, eventCount: 3, pasteCount: 0, aiInserts: 0, focusLosses: 0, lateEvents: 0, lateArrivals: 0 },
         { sessionId: 's2', userId: 'u2', name: SECRET_NAME, eventCount: 3, pasteCount: 0, aiInserts: 0, focusLosses: 0, lateEvents: 0, lateArrivals: 0 }]
      : []
  const db: Record<string, unknown> = {
    execute: async () => undefined,
    select: () => query(rows),
    with: () => ({ select: () => query(rows) }),
    $with: () => ({ as: () => ({}) }),
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
  }
  return { db, schema, pool: {} }
})
vi.mock('../server/lib/assignmentAccess', () => ({
  ownsAssignment: async () => true,
  accessibleAssignmentsWhere: () => undefined,
}))
vi.mock('../server/lib/heavy', () => ({ runHeavy: vi.fn() }))
vi.mock('../server/lib/exportPackage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../server/lib/exportPackage')>()),
  buildAssignmentZip: (...a: unknown[]) => state.zip(...a),
  rawExport: (...a: unknown[]) => state.raw!(...a),
}))

class FakeRes extends EventEmitter {
  statusCode = 200; headersSent = false; destroyed = false; writableEnded = false
  locals: Record<string, unknown> = {}
  body: unknown
  closeOnWrite = false
  setHeader() { return this }
  removeHeader() { return this }
  status(n: number) { this.statusCode = n; return this }
  json(b: unknown) { this.body = b; this.headersSent = true; this.writableEnded = true; return this }
  send(b: unknown) { this.body = b; this.headersSent = true; this.writableEnded = true; return this }
  write() {
    this.headersSent = true
    if (this.closeOnWrite) { this.destroyed = true; this.emit('close') }
    return true
  }
  end() { this.writableEnded = true; return this }
  destroy() { this.destroyed = true; return this }
}

type Layer = { route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: (...a: unknown[]) => unknown }> } }
async function run(path: string, res = new FakeRes()) {
  const router = (await import('../server/routes/instructor')).default as unknown as { stack: Layer[] }
  const route = router.stack.find((l) => l.route?.path === path && l.route.methods.get)!.route!
  const req = { method: 'GET', query: { assignmentId: aid }, params: {}, user: { id: 'inst-1', role: 'instructor', handle: 'lti_inst' } }
  await route.stack.at(-1)!.handle(req, res, () => {})
  return res
}

let lines: string[] = []
beforeEach(() => {
  lines = []
  const capture = (chunk: unknown) => { lines.push(String(chunk)); return true }
  vi.spyOn(process.stdout, 'write').mockImplementation(capture as never)
  vi.spyOn(process.stderr, 'write').mockImplementation(capture as never)
  state.zip = async () => Buffer.from('zipbytes')
  state.raw = async function* () { yield '{"sessions":['; yield `{"name":"${SECRET_NAME}","text":"${SECRET_TEXT}"}`; yield ']}' }
})
afterEach(() => vi.restoreAllMocks())

const audit = () => lines.flatMap((l) => l.split('\n')).filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.event === 'data_exported')
const noContent = () => {
  const all = lines.join('')
  for (const s of [SECRET_TITLE, SECRET_NAME, SECRET_TEXT]) expect(all).not.toContain(s)
}

describe('export audit log', { timeout: 60_000 }, () => {
  it('summary.csv: who, which assignment, kind, outcome, attempt count and bytes', async () => {
    const res = await run('/export.csv')
    expect(res.statusCode).toBe(200)
    expect(audit()).toEqual([expect.objectContaining({
      level: 'info', event: 'data_exported', by: 'inst-1', assignment: aid, kind: 'summary_csv', outcome: 'ok', attempts: 2, bytes: expect.any(Number),
    })])
    noContent()
  })
  it('package zip: one line, with the zip size', async () => {
    const res = await run('/export-package.zip')
    expect(res.statusCode).toBe(200)
    expect(audit()).toEqual([expect.objectContaining({ by: 'inst-1', assignment: aid, kind: 'package_zip', outcome: 'ok', attempts: 2, bytes: 8 })])
    noContent()
  })
  it('a failed export is logged as failed', async () => {
    state.zip = async () => { throw new Error(`boom ${SECRET_TEXT}`) }
    const res = await run('/export-package.zip')
    expect(res.statusCode).toBe(503)
    expect(audit()).toEqual([expect.objectContaining({ kind: 'package_zip', outcome: 'failed', assignment: aid, by: 'inst-1' })])
    noContent()
  })
  it('raw json: logs the bytes streamed', async () => {
    await run('/export-raw.json')
    const [line] = audit()
    expect(audit()).toHaveLength(1)
    expect(line).toMatchObject({ by: 'inst-1', assignment: aid, kind: 'raw_json', outcome: 'ok' })
    expect(line.bytes).toBeGreaterThan(SECRET_TEXT.length)
    noContent()
  })
  it('raw json cut short by the client still logs, as aborted, with what was sent', async () => {
    const res = new FakeRes(); res.closeOnWrite = true
    await run('/export-raw.json', res)
    expect(audit()).toEqual([expect.objectContaining({ kind: 'raw_json', outcome: 'aborted', bytes: '{"sessions":['.length })])
    noContent()
  })
  it('a refused export (no assignment id) writes no audit line', async () => {
    const router = (await import('../server/routes/instructor')).default as unknown as { stack: Layer[] }
    const route = router.stack.find((l) => l.route?.path === '/export.csv')!.route!
    const res = new FakeRes()
    await route.stack.at(-1)!.handle({ method: 'GET', query: {}, user: { id: 'inst-1', role: 'instructor', handle: 'x' } }, res, () => {})
    expect(res.statusCode).toBe(400)
    expect(audit()).toEqual([])
  })
})
