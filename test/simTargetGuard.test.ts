/**
 * The simulators (scripts/sim) and load / end-to-end harnesses (scripts/stress)
 * drive synthetic students at a running deployment. scripts/sim/targetGuard.ts
 * keeps them on loopback unless DRAFTTRACE_SIM_ALLOW_REMOTE=1 is set, and on
 * https when it is. These tests pin the rule, the k6 script's inline copy of
 * it, and that every script that contacts a server still calls the guard.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { assertSimTarget, isLoopbackHostname, ALLOW_REMOTE_ENV } from '../scripts/sim/targetGuard'

const LOOPBACK = [
  'http://localhost',
  'http://localhost:3001',
  'https://localhost:8443',
  'http://127.0.0.1:8088',
  'https://127.0.0.1',
  'http://[::1]:3001',
  'https://[::1]',
  'http://x.localhost:5173',
  'https://demo.x.localhost',
  'http://LOCALHOST:3001/',
  'http://localhost:3001/some/path?q=1',
]

const REMOTE_HTTPS = [
  'https://example.com',
  'https://example.com:8443/base',
  'https://203.0.113.7',
]

const REMOTE_HTTP = [
  'http://example.com',
  'http://203.0.113.7:8088',
  // userinfo tricks: the host is evil.example, not localhost
  'http://localhost:x@evil.example',
  'http://localhost:3001@evil.example/',
  'http://127.0.0.1:80@evil.example',
  // look-alike names
  'http://127.0.0.1.evil.example',
  'http://localhost.evil.example',
  'http://localhost.evil.example:3001',
  'http://notlocalhost',
  'http://evil.example/localhost',
  'http://evil.example#localhost',
  'http://evil.example?.localhost',
]

const NEVER = [
  'ftp://localhost',
  'file:///etc/passwd',
  'ws://localhost:3001',
  'javascript:alert(1)',
  'localhost:3001',
  '127.0.0.1',
  '//localhost',
  'not a url',
  '',
]

const OPT_IN = { [ALLOW_REMOTE_ENV]: '1' }

describe('assertSimTarget', () => {
  it('accepts loopback targets over http and https with no opt-in', () => {
    for (const t of LOOPBACK) expect(() => assertSimTarget(t, {}), t).not.toThrow()
    expect(assertSimTarget('http://localhost:3001', {}).port).toBe('3001')
  })

  it('refuses every non-loopback target without the opt-in', () => {
    for (const t of [...REMOTE_HTTPS, ...REMOTE_HTTP, 'https://localhost:x@evil.example', 'https://localhost.evil.example']) {
      expect(() => assertSimTarget(t, {}), t).toThrow(/DRAFTTRACE_SIM_ALLOW_REMOTE=1/)
    }
  })

  it('refuses non-http schemes and garbage, with or without the opt-in', () => {
    for (const t of NEVER) {
      expect(() => assertSimTarget(t, {}), t).toThrow(/Refusing to run/)
      expect(() => assertSimTarget(t, OPT_IN), t).toThrow(/Refusing to run/)
    }
  })

  it('with the opt-in, accepts remote https and still refuses remote http', () => {
    for (const t of REMOTE_HTTPS) expect(() => assertSimTarget(t, OPT_IN), t).not.toThrow()
    for (const t of REMOTE_HTTP) expect(() => assertSimTarget(t, OPT_IN), t).toThrow(/plain http/)
    for (const t of LOOPBACK) expect(() => assertSimTarget(t, OPT_IN), t).not.toThrow()
  })

  it('treats only the exact value 1 as the opt-in', () => {
    for (const v of ['', '0', 'true', 'yes', ' 1', '11']) {
      expect(() => assertSimTarget('https://example.com', { [ALLOW_REMOTE_ENV]: v }), JSON.stringify(v)).toThrow()
    }
    expect(() => assertSimTarget('https://example.com', { [ALLOW_REMOTE_ENV]: undefined })).toThrow()
  })

  it('says what the tools are for, how to opt in, and to target only your own deployment', () => {
    let msg = ''
    try { assertSimTarget('https://example.com', {}) } catch (e) { msg = (e as Error).message }
    expect(msg).toContain('example.com')
    expect(msg).toMatch(/typing-rhythm indicators/)
    expect(msg).toContain('DRAFTTRACE_SIM_ALLOW_REMOTE=1')
    expect(msg).toMatch(/https:\/\//)
    expect(msg).toMatch(/Only ever target a deployment you operate/)
  })

  it('recognises loopback hostnames only', () => {
    for (const h of ['localhost', 'LOCALHOST', '127.0.0.1', '[::1]', '::1', 'a.localhost']) expect(isLoopbackHostname(h), h).toBe(true)
    for (const h of ['localhost.evil.example', '127.0.0.1.evil.example', 'notlocalhost', 'evil.example', '127.0.0.2', '0.0.0.0', '']) expect(isLoopbackHostname(h), h).toBe(false)
  })
})

/**
 * scripts/stress/pilot-load.js is a k6 script and cannot import the module,
 * so it carries its own copy of the rule. Pull that function out of the
 * source and hold it to the same cases.
 */
describe('pilot-load.js inline guard (k6)', () => {
  const src = readFileSync('scripts/stress/pilot-load.js', 'utf8')
  const body = /function simTargetProblem\(target, allowRemote\) \{[\s\S]*?\n\}\n/.exec(src)
  const problem = new Function(`${body?.[0] ?? ''}; return simTargetProblem`)() as (t: string, allow?: string) => string

  it('is present and is applied to BASE with the opt-in read from __ENV', () => {
    expect(body).not.toBeNull()
    expect(src).toMatch(/simTargetProblem\(BASE, __ENV\.DRAFTTRACE_SIM_ALLOW_REMOTE\)/)
    expect(src).toMatch(/if \(TARGET_PROBLEM\) \{\s*throw new Error\(/)
    // the check sits before the first request helper is defined or used
    expect(src.indexOf('simTargetProblem(BASE')).toBeLessThan(src.indexOf('http.get('))
    expect(src.indexOf('simTargetProblem(BASE')).toBeLessThan(src.indexOf('http.post('))
  })

  it('applies the same rule as the Node guard', () => {
    for (const t of LOOPBACK) { expect(problem(t), t).toBe(''); expect(problem(t, '1'), t).toBe('') }
    for (const t of [...REMOTE_HTTPS, ...REMOTE_HTTP, ...NEVER]) expect(problem(t), t).not.toBe('')
    for (const t of REMOTE_HTTPS) expect(problem(t, '1'), t).toBe('')
    for (const t of [...REMOTE_HTTP, ...NEVER]) expect(problem(t, '1'), t).not.toBe('')
    for (const v of ['', '0', 'true', undefined]) expect(problem('https://example.com', v)).not.toBe('')
  })
})

/**
 * Every script under scripts/sim and scripts/stress that sends requests to,
 * or drives a browser against, a server whose address comes from the
 * environment, the command line or a config file. Keep this list explicit:
 * a new script of that kind belongs here and must call the guard.
 */
const GUARDED: Array<{ file: string; call: RegExp; before: RegExp[] }> = [
  { file: 'scripts/sim/live.ts', call: /^requireSimTarget\(API\)/m, before: [/fetch\(/] },
  { file: 'scripts/sim/browser.ts', call: /^requireSimTarget\(API\)/m, before: [/\.launch\(/, /\.goto\(/] },
  { file: 'scripts/sim/normal.ts', call: /^requireSimTarget\(API\)/m, before: [/\.launch\(/, /\.goto\(/, /fetch\(/] },
  { file: 'scripts/sim/instructor.ts', call: /^requireSimTarget\(API\)/m, before: [/\.launch\(/, /\.goto\(/] },
  { file: 'scripts/sim/hostproxy.ts', call: /^const upstream = requireSimTarget\(`http:\/\/\$\{target\}`\)/m, before: [/http\.createServer\(/, /http\.request\(/] },
  { file: 'scripts/sim/supplied-answers.ts', call: /^ {2}assertSimTarget\(cfg\.api\)/m, before: [/chromium\.launch\(/] },
  { file: 'scripts/stress/e2e-live.ts', call: /^requireSimTarget\(API\)/m, before: [/fetch\(/] },
  { file: 'scripts/stress/gui-harness.ts', call: /^requireSimTarget\(BASE\)/m, before: [/\.launch\(/, /\.goto\(/, /fetch\(/] },
  { file: 'scripts/stress/pilot-load.ts', call: /^requireSimTarget\(API\)/m, before: [/fetch\(/] },
  { file: 'scripts/stress/make-demo-student.ts', call: /^requireSimTarget\(API\)/m, before: [/fetch\(/] },
  { file: 'scripts/stress/quiz-load.ts', call: /^requireSimTarget\(API\)/m, before: [/fetch\(/] },
  { file: 'scripts/stress/submit-race.ts', call: /^requireSimTarget\(API\)/m, before: [/fetch\(/] },
]

describe('guarded scripts', () => {
  it.each(GUARDED)('$file imports and calls the target guard before contacting a server', ({ file, call, before }) => {
    const src = readFileSync(file, 'utf8')
    expect(src).toMatch(/import \{ (requireSimTarget|assertSimTarget) \} from '(\.|\.\.\/sim)\/targetGuard'/)
    const at = src.search(call)
    expect(at, 'guard call').toBeGreaterThan(-1)
    // source order: the guard call precedes the first launch / navigation / request
    const code = src.slice(src.indexOf('*/'))
    const callInCode = code.search(call)
    for (const re of before) {
      const first = code.search(re)
      expect(first, String(re)).toBeGreaterThan(-1)
      if (file !== 'scripts/sim/supplied-answers.ts') expect(callInCode, String(re)).toBeLessThan(first)
    }
    expect(src).toContain('DRAFTTRACE_SIM_ALLOW_REMOTE=1')
  })

  it('hostproxy connects to the host the guard checked, not a re-split of the raw argument', () => {
    const src = readFileSync('scripts/sim/hostproxy.ts', 'utf8')
    expect(src).not.toContain("target.split(':')")
    expect(src).toMatch(/const tHost = upstream\.hostname/)
    expect(src).toMatch(/upstream\.username \|\| upstream\.password/)
    // the shape that would otherwise pass the guard as "localhost" while naming another host first
    expect(new URL('http://example.com:80:x@localhost').hostname).toBe('localhost')
  })

  it('supplied-answers no longer carries the loose string check, and guards before launching Chrome', () => {
    const src = readFileSync('scripts/sim/supplied-answers.ts', 'utf8')
    expect(src).not.toContain('HTTPS or local server required')
    const main = src.slice(src.indexOf('async function main()'))
    expect(main.indexOf('assertSimTarget(cfg.api)')).toBeGreaterThan(-1)
    expect(main.indexOf('assertSimTarget(cfg.api)')).toBeLessThan(main.indexOf('chromium.launch('))
    expect(main.indexOf('assertSimTarget(cfg.api)')).toBeLessThan(main.indexOf('mkdirSync('))
  })
})
