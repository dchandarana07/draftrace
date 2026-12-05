/**
 * The deployment and developer docs say things about the code. These checks
 * keep the statements that matter for safety tied to the code they describe:
 * env vars, routes, pilot mode, cookie lifetimes, the LTI 1.3 key format, and
 * the stale claims the batch-5 audit found (items 13-17, 22).
 */
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { generateKeyPairSync } from 'node:crypto'
import { importPKCS8 } from 'jose'

const ROOT = join(__dirname, '..')
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8')
const DOCS = [
  'README.md', 'DEPLOY.md', 'RENDER_DEPLOY.md', 'LTI13_RUNBOOK.md', 'PRODUCTION_READINESS.md',
  'docs/PROJECT_STATE.md', 'docs/CODING_CLASS_GUIDE.md',
  '.env.example', 'render.yaml', 'docker-compose.prod.yml',
]

function serverFiles(dir = join(ROOT, 'server')): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f)
    return statSync(p).isDirectory() ? serverFiles(p) : p.endsWith('.ts') ? [p] : []
  })
}

describe('.env.example and DEPLOY.md list what the server reads', () => {
  const example = read('.env.example')
  it('every process.env variable in server/ appears in .env.example', () => {
    const names = new Set<string>()
    for (const f of serverFiles()) for (const m of readFileSync(f, 'utf8').matchAll(/process\.env\.([A-Z0-9_]+)/g)) names.add(m[1])
    // Read through an env parameter rather than process.env.X.
    for (const n of ['ASKAI_API_KEY', 'ASKAI_MODEL', 'ASKAI_BASE_URL', 'LTI_FRAME_ANCESTORS', 'MEMBERSHIP_TTL_DAYS']) names.add(n)
    const missing = [...names].filter((n) => !new RegExp(`^#? ?${n}=`, 'm').test(example))
    expect(missing).toEqual([])
  })
  it('every variable in the DEPLOY.md tables appears in .env.example', () => {
    const deploy = read('DEPLOY.md')
    const rows = deploy.split('\n').filter((l) => l.startsWith('| `'))
    const names = rows.flatMap((l) => [...l.split('|')[1].matchAll(/`([A-Z0-9_]+)`/g)].map((m) => m[1]))
    expect(names.length).toBeGreaterThan(10)
    expect(names.filter((n) => !new RegExp(`^#? ?${n}=`, 'm').test(example))).toEqual([])
  })
  it('documents the public demo switch and its recommended value for a school install', () => {
    expect(example).toMatch(/^# DEMO_ENABLED=1$/m)
    expect(read('DEPLOY.md')).toContain('Leave it off on a school\'s own install')
  })
})

describe('README matches the app', () => {
  const readme = read('README.md')
  it('every workflow route it lists is a route in src/App.tsx', () => {
    const app = read('src/App.tsx')
    const routes = [...readme.matchAll(/^- `(\/[^`]*)`:/gm)].map((m) => m[1])
    expect(routes).toContain('/c/:token')
    expect(routes).toContain('/instructor/code/:id')
    for (const r of routes) {
      const pattern = r.replace(/:id\b/, ':assignmentId')
      expect(app, r).toContain(`path="${pattern}"`)
    }
  })
  it('every repository path it names exists', () => {
    const paths = [...readme.matchAll(/`((?:src|server|ide|runner|scripts|deploy|drizzle|test|benchmark|docs|site)\/[A-Za-z0-9_./-]*)`/g)].map((m) => m[1])
    // Every relative link (not a URL, not an in-page anchor), without its #fragment.
    const links = [...readme.matchAll(/\]\((?!https?:|#|mailto:)([^)#]+)(?:#[^)]*)?\)/g)].map((m) => m[1])
    expect(links).toContain('LICENSE')
    expect(paths.length).toBeGreaterThan(5)
    // Build output (ide/dist, runner/dist) is named as a prerequisite and exists only after a build.
    const built = (p: string) => /^(ide|runner)\/dist(\/|$)/.test(p)
    for (const p of [...paths, ...links].filter((p) => !built(p))) expect(existsSync(join(ROOT, p.replace(/\/$/, ''))), p).toBe(true)
  })
  it('names the coding build step and the dev sign-in URL that exist', () => {
    expect(JSON.parse(read('package.json')).scripts['build:code']).toBeTruthy()
    expect(readme).toContain('npm run build:code')
    expect(read('server/routes/auth.ts')).toContain("router.get('/dev-login'")
    expect(readme).toContain('/api/auth/dev-login?handle=NAME&role=instructor&redirect=/instructor')
  })
})

describe('DEPLOY.md matches the server', () => {
  const deploy = read('DEPLOY.md')
  it('pilot mode serves the prefixes the docs list', () => {
    const index = read('server/index.ts')
    for (const prefix of ['/q/', '/c/', '/instructor']) expect(index).toContain(`p.startsWith('${prefix}')`)
    expect(deploy).toMatch(/PILOT_MODE=1` serves only quiz links \(`\/q\/`\), coding links \(`\/c\/`\) and the instructor pages/)
    // Writing launches go to /?assignment=, which pilot mode does not serve.
    expect(read('server/routes/lti.ts')).toContain('/?assignment=')
    expect(deploy).toContain('Do not use it where students open writing assignments from an LMS')
  })
  it('the coding link cookie lifetime and the Canvas custom field are documented as the code has them', () => {
    expect(read('server/routes/code.ts')).toContain('maxAge: 1000 * 60 * 60 * 24 * 30')
    expect(deploy).toContain('30 days for a sign-in\n  code or a coding link')
    expect(read('server/routes/lti.ts')).toContain('params.custom_drafttrace_kind')
    expect(deploy).toContain('`drafttrace_kind=code`')
  })
  it('the in-memory coding state is listed under one instance', () => {
    expect(read('server/lib/codeHandoff.ts')).toMatch(/const tickets = new Map/)
    expect(deploy).toContain('server/lib/codeHandoff.ts')
  })
})

describe('LTI 1.3 runbook', () => {
  const runbook = read('LTI13_RUNBOOK.md')
  it('warns against enabling it and documents a PKCS#8 key command', () => {
    expect(runbook.slice(0, 400)).toContain('Do not enable LTI 1.3 in production yet')
    expect(runbook).toContain('openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out lti13_private.pem')
    expect(runbook).not.toMatch(/^\s*openssl genrsa/m)
    expect(read('server/lib/lti13.ts')).toContain('importPKCS8(')
  })
  it('the server key import rejects the PKCS#1 form the runbook warns about and accepts PKCS#8', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pkcs1 = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString()
    const pkcs8 = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    expect(pkcs1).toContain('BEGIN RSA PRIVATE KEY')
    expect(pkcs8).toContain('BEGIN PRIVATE KEY')
    await expect(importPKCS8(pkcs1, 'RS256')).rejects.toThrow()
    await expect(importPKCS8(pkcs8, 'RS256')).resolves.toBeTruthy()
  }, 20_000)
})

describe('stale or overclaiming statements are gone', () => {
  it('no doc puts the admin token in a URL, cites src/coding, or claims dictation can never be mis-flagged', () => {
    for (const f of DOCS) {
      const s = read(f)
      expect(s, f).not.toContain('admin-login?token=')
      expect(s, f).not.toContain('src/coding/')
      expect(s, f).not.toMatch(/can\s+never be mis-flagged/)
    }
  })
  it('the readiness review is dated', () => {
    const pr = read('PRODUCTION_READINESS.md')
    expect(pr).toContain('predates the coding-assignment')
    expect(pr).not.toContain('`/api/health` should probe the DB')
  })
  it('deployments that hold student data turn the public demo off explicitly', () => {
    expect(read('docker-compose.prod.yml')).toContain("DEMO_ENABLED: '0'")
    expect(read('render.yaml')).toMatch(/key: DEMO_ENABLED\n\s+value: "0"/)
  })
})

// The docs state these two behaviours; track E1 implements them (contracts C7, C8).
describe('code behaviour the docs promise', () => {
  it('the bundled server defaults NODE_ENV to production', () => {
    expect(read('scripts/build-server.mjs')).toMatch(/process\.env\.NODE_ENV\s*(\?\?|\|\|)=\s*['"]production['"]/)
  })
  it('the server reads DEMO_ENABLED', () => {
    expect(serverFiles().some((f) => readFileSync(f, 'utf8').includes('DEMO_ENABLED'))).toBe(true)
  })
})
