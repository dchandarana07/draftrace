/**
 * A disposable database of a coding suite's own, beside DRAFTTRACE_CODE_TEST_URL's
 * drafttrace_code_test on the same loopback server, named for this run
 * (`<base>_<pid>`), so two runs at once (two checkouts) never
 * truncate each other's tables. `drop()` removes it again, and only it: a
 * database this run did not create (an explicit URL, or one that already
 * existed under this run's name) is left alone.
 */
import pg from 'pg'

const LOOPBACK = ['127.0.0.1', 'localhost', '[::1]']

export type OwnTestDb = { url: string; name: string; drop: () => Promise<void> }

export async function ownTestDatabase(sharedUrl: string, base: string): Promise<OwnTestDb> {
  const shared = new URL(sharedUrl)
  if (!LOOPBACK.includes(shared.hostname) || shared.pathname !== '/drafttrace_code_test') {
    throw new Error('Only a disposable loopback test database server is permitted')
  }
  if (!/^drafttrace_[a-z0-9_]+$/.test(base)) throw new Error(`not a test database name: ${base}`)
  const name = `${base}_${process.pid}`
  const admin = new pg.Pool({ connectionString: sharedUrl, max: 1 })
  let created = false
  try {
    await admin.query(`CREATE DATABASE ${name}`)
    created = true
  } catch (err) {
    if ((err as { code?: string }).code !== '42P04') throw err // already exists: used, never dropped
  } finally {
    await admin.end()
  }
  const own = new URL(sharedUrl)
  own.pathname = `/${name}`
  return {
    url: own.toString(),
    name,
    drop: async () => {
      if (!created) return
      const a = new pg.Pool({ connectionString: sharedUrl, max: 1 })
      try { await a.query(`DROP DATABASE IF EXISTS ${name}`) } finally { await a.end() }
    },
  }
}

/** Whether `url` names a database this helper makes for `base` (any run's), on a loopback host. */
export function isOwnTestDatabase(url: string, base: string): boolean {
  const u = new URL(url)
  return LOOPBACK.includes(u.hostname) && new RegExp(`^/${base}_\\d+$`).test(u.pathname)
}
