import { describe, expect, it, vi } from 'vitest'
import express, { Router } from 'express'
import type { AddressInfo } from 'node:net'
import { getSchema } from '@tiptap/core'
import { extensions } from '../src/editor/extensions'
import { computeProvenance } from '../src/lib/provenance'
vi.mock('../server/db/client', () => ({ db: {}, schema: {} }))
import { docPlainText } from '../server/lib/exportDoc'
import { parseDocument } from '../server/lib/snapshotValidation'
import { isSafeCount, isUuid, requireUuidParams, storableJson, storableText } from '../server/lib/requestValidation'

describe('id and number checks', () => {
  it('accepts only canonical UUIDs', () => {
    expect(isUuid('00000000-0000-4000-8000-000000000001')).toBe(true)
    for (const bad of ['', 'abc', '-'.repeat(36), '00000000-0000-4000-8000-00000000000g', ' 00000000-0000-4000-8000-000000000001', null, 7, {}]) {
      expect(isUuid(bad)).toBe(false)
    }
  })
  it('accepts only nonnegative safe integers', () => {
    expect(isSafeCount(0)).toBe(true)
    expect(isSafeCount(1_700_000_000_000)).toBe(true)
    for (const bad of [1.5, -1, NaN, Infinity, 1e100, '1', null, undefined]) expect(isSafeCount(bad)).toBe(false)
  })
  it('answers 400 for a non-UUID route parameter before the handler runs', async () => {
    const router = Router()
    requireUuidParams(router, 'id', 'sourceId')
    let reached = 0
    router.get('/:id/sources/:sourceId', (_req, res) => { reached += 1; res.json({ ok: true }) })
    const server = express().use('/s', router).listen(0)
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/s`
      const good = '00000000-0000-4000-8000-000000000001'
      expect((await fetch(`${base}/not-a-uuid/sources/${good}`)).status).toBe(400)
      const second = await fetch(`${base}/${good}/sources/1`)
      expect(second.status).toBe(400)
      expect(await second.json()).toMatchObject({ code: 'invalid_id' })
      expect(reached).toBe(0)
      expect((await fetch(`${base}/${good}/sources/${good}`)).status).toBe(200)
      expect(reached).toBe(1)
    } finally { server.close() }
  })
})

describe('unstorable characters', () => {
  it('replaces NUL and unpaired surrogates one-for-one and leaves everything else alone', () => {
    expect(storableText('a\0b')).toBe('a�b')
    expect(storableText('x\uD83Dy\uDE00z')).toBe('x�y�z')
    const clean = 'plain \u{1F600} text, a literal \\u0000 and á'
    expect(storableText(clean)).toBe(clean)
    for (const s of ['a\0b', '\0\0', 'x\uD83D', '\uDE00x']) expect(storableText(s)).toHaveLength(s.length)
  })
  it('rewrites nested values and keys in place, including literal backslash-u0000 text', () => {
    const steps = [{ slice: { content: [{ type: 'text', text: 'typed \\u0000 literally, then a real one: \0' }] }, 'k\0': ['\0', 1, null, { deep: '\0' }] }]
    const out = storableJson(steps)
    expect(out).toBe(steps)
    expect(out).toEqual([{ slice: { content: [{ type: 'text', text: 'typed \\u0000 literally, then a real one: �' }] }, 'k�': ['�', 1, null, { deep: '�' }] }])
    expect(JSON.stringify(out)).not.toContain('\\u0000"')
    expect(storableJson(null)).toBeNull()
    expect(storableJson(5)).toBe(5)
  })
  it('does not overflow the stack on a deeply nested body', () => {
    let deep: unknown = '\0'
    for (let i = 0; i < 200_000; i++) deep = [deep]
    expect(() => storableJson(deep)).not.toThrow()
  })
})

// The audit's failure: a NUL was DELETED from recorded steps but REJECTED in
// snapshots and at submit. Deleting shortened the server's document by one
// position, so the next step no longer fitted, and the student could neither
// submit nor be auto-sealed.
describe('a document containing U+0000 can be recorded, replayed, submitted and sealed', () => {
  const schema = getSchema(extensions)
  const insert = (ts: number, from: number, text: string) => ({
    ts, source: ts === 1 ? 'paste' : 'input', delta: text.length,
    steps: [{ stepType: 'replace', from, to: from, slice: { content: [{ type: 'text', text }] } }],
  })
  // What the browser recorded: a paste of "a\0b" at position 1, then "Z" typed after it (position 4).
  const recorded = () => [insert(1, 1, 'a\0b'), insert(2, 4, 'Z')]
  const clientText = 'a\0bZ'
  const clientDoc = () => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: clientText }] }] })

  it('replays completely once every path replaces the character the same way', () => {
    const events = recorded().map(e => ({ ...e, steps: storableJson(e.steps) }))
    const prov = computeProvenance(schema, [], events as never)
    expect(prov.stepsSkipped).toBe(0)
    const replayed = docPlainText(prov.finalDoc)
    expect(replayed).toBe('a�bZ')
    // The sealed document and the snapshot now pass the same validation ...
    expect(() => parseDocument(prov.finalDoc.toJSON())).not.toThrow()
    const submitted = storableJson(clientDoc())
    expect(() => parseDocument(submitted)).not.toThrow()
    // ... and the submitted text agrees with the replay (no replay_mismatch).
    expect(storableText(clientText)).toBe(replayed)
    expect(docPlainText(schema.nodeFromJSON(submitted))).toBe(replayed)
  })

  it('shows why deleting the character was wrong: the later step no longer lands', () => {
    const stripped = recorded().map(e => ({ ...e, steps: JSON.parse(JSON.stringify(e.steps).replace(/\\u0000/g, '')) }))
    const prov = computeProvenance(schema, [], stripped as never)
    expect(prov.stepsSkipped > 0 || docPlainText(prov.finalDoc) !== 'abZ').toBe(true)
  })
})
