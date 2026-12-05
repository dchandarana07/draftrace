/**
 * Apply pending SQL migrations from ./drizzle using drizzle-orm's built-in
 * migrator — the same journal + `drizzle.__drizzle_migrations` bookkeeping
 * drizzle-kit uses, so a database migrated by either tool is interchangeable.
 * Runs as its own process before the server boots (see Dockerfile CMD) and
 * exits non-zero on failure so a half-migrated schema never serves traffic.
 * Keeping drizzle-kit (19 MB + its own deps) out of the runtime image is the
 * point.
 */
import 'dotenv/config'
import path from 'node:path'
import pg from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'

const url = process.env.DATABASE_URL
if (!url) {
  console.error('[migrate] DATABASE_URL not set')
  process.exit(2)
}

const pool = new pg.Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 10_000 })
const started = Date.now()
async function appliedCount(): Promise<number> {
  try {
    const r = await pool.query('select count(*)::int as n from drizzle.__drizzle_migrations')
    return Number(r.rows[0]?.n ?? 0)
  } catch {
    return 0 // fresh database: the bookkeeping table doesn't exist yet
  }
}
try {
  const before = await appliedCount()
  await migrate(drizzle(pool), { migrationsFolder: path.resolve(process.cwd(), 'drizzle') })
  const after = await appliedCount()
  console.log(`[migrate] ${after - before} applied, ${after} total (${Date.now() - started}ms)`)
  await pool.end()
} catch (err) {
  console.error('[migrate] FAILED', err)
  await pool.end().catch(() => {})
  process.exit(1)
}
