#!/usr/bin/env node
/**
 * Every automated test suite in the repository, in one command:
 *
 *   TEST_PG_URL=postgres://USER:PASSWORD@127.0.0.1:PORT npm run test:all
 *
 * What it runs, in order (every step runs even when an earlier one fails; the
 * summary at the end lists what failed, and the exit code is 1 if anything did):
 *   1. vitest (`npm test`): unit tests, every PostgreSQL suite (access, integrity,
 *      coding, snapshot) and the real-Chrome editor and instructor suites.
 *   2. the workspace suite in real Chrome (ide/test/ide.browser.mjs, on a test build).
 *   3. the sandboxed runner suite in real Chrome (runner/test/browser.test.mjs).
 *   4. the coding record pages in real Chrome, on a Vite dev server it starts
 *      (test/code-record-browser.mjs).
 *   5. a student's whole path through a coding assignment against the real server
 *      and a migrated database (test/code-workspace-browser.mjs).
 *
 * Prerequisites:
 *   - `npm ci` and `npm run build` (builds dist/, ide/dist and runner/dist; steps 2, 3
 *     and 5 test those builds, so rebuild after changing the code).
 *   - Google Chrome installed (or CHROME_PATH for the suites that honour it).
 *   - PostgreSQL on loopback. TEST_PG_URL names the server (no database, or any
 *     database): the user must be allowed to CREATE DATABASE. The script creates
 *     the databases below when they are missing and never drops one.
 *
 * Databases on that server (all disposable; never point this at real data):
 *   drafttrace_access_test, drafttrace_integrity_test, drafttrace_code_test,
 *   drafttrace_b5b1_test    the suites reset their schema on every run
 *   drafttrace_code_e2e     migrated here; step 5 adds an assignment and an attempt
 *                           on every run
 *   Created by suites themselves, beside the ones above: drafttrace_data_controls_test
 *   (left in place), and one database per coding suite and run, named after the suite
 *   and the process id, dropped at the end (test/helpers/ownTestDb.ts).
 *
 * Ports: Vite for step 4 on TEST_VITE_PORT (default 5199); step 5's server on
 * CODE_E2E_PORT (default 3108). One vitest suite uses the fixed port 5534.
 * Not run here: the Firefox and WebKit suites (see the README).
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const LOOPBACK = ['127.0.0.1', 'localhost', '[::1]']

if (!process.env.TEST_PG_URL) {
  console.error('Set TEST_PG_URL to a loopback PostgreSQL server, e.g. postgres://USER:PASSWORD@127.0.0.1:5433 (see the top of this file).')
  process.exit(2)
}
const base = new URL(process.env.TEST_PG_URL)
if (!LOOPBACK.includes(base.hostname)) {
  console.error('TEST_PG_URL must be on loopback (127.0.0.1, localhost or [::1]).')
  process.exit(2)
}
const urlFor = (db) => { const u = new URL(base.href); u.pathname = `/${db}`; return u.href }

for (const need of ['dist/index.html', 'ide/dist/index.html', 'runner/dist/runner.html']) {
  if (!existsSync(join(ROOT, need))) {
    console.error(`Missing ${need}: run \`npm run build\` first.`)
    process.exit(2)
  }
}

const DATABASES = ['drafttrace_access_test', 'drafttrace_integrity_test', 'drafttrace_code_test', 'drafttrace_b5b1_test', 'drafttrace_code_e2e']
{
  const admin = new pg.Client({ connectionString: urlFor(base.pathname.length > 1 ? base.pathname.slice(1) : 'postgres') })
  await admin.connect()
  try {
    for (const name of DATABASES) {
      const { rowCount } = await admin.query('select 1 from pg_database where datname = $1', [name])
      if (!rowCount) {
        await admin.query(`CREATE DATABASE ${name}`)
        console.log(`created ${name}`)
      }
    }
  } finally {
    await admin.end()
  }
}

const children = new Set()
process.on('exit', () => { for (const c of children) try { c.kill('SIGTERM') } catch { /* gone */ } })

function run(label, cmd, args, opts = {}) {
  console.log(`\n=== ${label}\n$ ${[cmd, ...args].join(' ')}`)
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: ROOT, stdio: 'inherit', ...opts })
    children.add(child)
    child.on('exit', (code, signal) => {
      children.delete(child)
      const secs = Math.round((Date.now() - started) / 1000)
      if (code === 0) { console.log(`=== ${label}: passed in ${secs} s`); resolve() }
      else reject(new Error(`${label} failed (${signal ?? `exit ${code}`}) after ${secs} s`))
    })
  })
}

const env = {
  ...process.env,
  DRAFTTRACE_ACCESS_TEST_URL: urlFor('drafttrace_access_test'),
  DRAFTTRACE_INTEGRITY_TEST_URL: urlFor('drafttrace_integrity_test'),
  DRAFTTRACE_CODE_TEST_URL: urlFor('drafttrace_code_test'),
  DRAFTTRACE_B5B1_TEST_URL: urlFor('drafttrace_b5b1_test'),
  DRAFTTRACE_BROWSER_TESTS: '1',
}
const npx = (args, opts) => ['npx', args, opts]

const failed = []
const step = async (fn) => { try { await fn() } catch (err) { console.error(`\n${err.message}`); failed.push(err.message) } }

await step(() => run('1/5 vitest: unit, PostgreSQL and real-Chrome suites', ...npx(['vitest', 'run', '--maxWorkers=2'], { env })))
await step(async () => {
  await run('2/5 workspace test build', 'npm', ['--prefix', 'ide', 'run', 'build:test'])
  await run('2/5 workspace suite (real Chrome)', 'npm', ['--prefix', 'ide', 'run', 'test:only'])
})
await step(() => run('3/5 runner suite (real Chrome)', 'node', ['test/browser.test.mjs'], { cwd: join(ROOT, 'runner') }))
await step(async () => {
  const vitePort = Number(process.env.TEST_VITE_PORT ?? 5199)
  const vite = spawn(join(ROOT, 'node_modules/.bin/vite'), ['--host', '127.0.0.1', '--port', String(vitePort), '--strictPort'], {
    cwd: ROOT, env: { ...process.env, BROWSER: 'none' }, stdio: 'ignore',
  })
  children.add(vite)
  const viteBase = `http://127.0.0.1:${vitePort}`
  try {
    for (let i = 0; ; i++) {
      if (vite.exitCode !== null) throw new Error(`4/5 Vite exited (is port ${vitePort} free? set TEST_VITE_PORT)`)
      try { if ((await fetch(`${viteBase}/code-preview.html`)).ok) break } catch { /* not yet */ }
      if (i > 120) throw new Error('4/5 Vite did not start within 60 s')
      await new Promise((r) => setTimeout(r, 500))
    }
    await run('4/5 warm the record page', 'node', ['scripts/warm-page.mjs', `${viteBase}/code-preview.html?v=pastes`])
    await run('4/5 coding record pages (real Chrome)', 'node', ['test/code-record-browser.mjs'], { env: { ...process.env, CODE_RECORD_BASE: viteBase } })
  } finally {
    vite.kill('SIGTERM')
    children.delete(vite)
  }
})
await step(async () => {
  const e2e = urlFor('drafttrace_code_e2e')
  await run('5/5 migrate drafttrace_code_e2e', ...npx(['drizzle-kit', 'migrate'], { env: { ...process.env, DATABASE_URL: e2e } }))
  await run('5/5 student workspace end to end (real server, real Chrome)', 'node', ['test/code-workspace-browser.mjs'], { env: { ...process.env, CODE_E2E_DATABASE_URL: e2e } })
})

if (failed.length) {
  console.error(`\n${failed.length} step(s) failed:\n${failed.map((f) => `  - ${f}`).join('\n')}`)
  process.exitCode = 1
} else {
  console.log('\nAll five steps passed.')
}
