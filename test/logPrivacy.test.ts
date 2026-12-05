import { afterEach, describe, expect, it, vi } from 'vitest'
import { DrizzleQueryError } from 'drizzle-orm/errors'
import { log } from '../server/lib/log'

afterEach(() => vi.restoreAllMocks())

describe('error log privacy', () => {
  it('withholds SQL parameters, answer text and tokens while preserving operational fields and database code', () => {
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    const answer = 'SYNTHETIC_ANSWER_SENTINEL'
    const token = 'SYNTHETIC_LOGIN_TOKEN_SENTINEL'
    const cause = Object.assign(new Error(`database failure ${answer}`), { code: '23505', detail: token })
    const err = new DrizzleQueryError('insert into submissions values ($1, $2)', [answer, token], cause)
    expect(err.message).toContain(answer) // Exercise the installed driver's actual behavior.
    log.error('submit_failed', { sid: 'synthetic-session-id', ms: 34, n: 2, err })
    const output = String(write.mock.calls[0][0])
    expect(output).not.toContain(answer)
    expect(output).not.toContain(token)
    expect(output).not.toContain('insert into')
    expect(JSON.parse(output)).toMatchObject({
      level: 'error', event: 'submit_failed', sid: 'synthetic-session-id', ms: 34, n: 2,
      err: { name: 'Error', code: '23505' },
    })
    expect(JSON.parse(output).ts).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })

  it.each([
    'SYNTHETIC_ANSWER_SENTINEL',
    { message: 'SYNTHETIC_ANSWER_SENTINEL', params: ['SYNTHETIC_LOGIN_TOKEN_SENTINEL'] },
    Object.assign(new Error('SYNTHETIC_ANSWER_SENTINEL'), { name: 'SYNTHETIC_LOGIN_TOKEN_SENTINEL', code: 'SYNTHETIC_ANSWER_SENTINEL' }),
  ])('withholds arbitrary thrown strings and objects', err => {
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    log.error('request_failed', { err })
    expect(String(write.mock.calls[0][0])).not.toContain('SYNTHETIC_')
    expect(JSON.parse(String(write.mock.calls[0][0])).err).toEqual({ name: 'Error' })
  })

  it('bounds cyclic causes and does not call message, name, code or cause getters', () => {
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    const err = new Error('SYNTHETIC_ANSWER_SENTINEL')
    const getter = vi.fn(() => { throw new Error('must not inspect') })
    for (const key of ['message', 'name', 'code', 'cause']) Object.defineProperty(err, key, { get: getter })
    log.error('request_failed', { err })
    const cyclic: Record<string, unknown> = {}
    cyclic.cause = cyclic
    log.error('request_failed', { err: cyclic })
    expect(getter).not.toHaveBeenCalled()
    expect(write).toHaveBeenCalledTimes(2)
  })
})

describe('reserved log keys', () => {
  it('never lets a caller field replace the line timestamp, level or event, and keeps its value', () => {
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    log.warn('ingest_event_images_not_stored', { sid: 'x', ts: 1, level: 'debug', event: 'other' })
    const rec = JSON.parse(String(write.mock.calls[0][0]))
    expect(rec.ts).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(rec).toMatchObject({ level: 'warn', event: 'ingest_event_images_not_stored', sid: 'x', field_ts: 1, field_level: 'debug', field_event: 'other' })
  })
})
