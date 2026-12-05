import { drizzle } from 'drizzle-orm/node-postgres'
import pg from 'pg'
import * as schema from './schema'
import { log } from '../lib/log'

const { Pool } = pg

if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL not set — check .env')
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 10,
  // Recycle idle sockets before the hosted PG kills them server-side.
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
})

// CRITICAL: node-pg emits 'error' on idle clients when the backend drops the
// connection (hosted PG does this routinely). With no listener, Node treats it
// as an uncaught exception and the whole server process dies — the single
// biggest "demo randomly went down" failure mode. Log and let the pool recycle.
pool.on('error', (err) => {
  // warn, not error: routine and recovered, and a driver message can carry host and role names.
  log.warn('pg_idle_client_error', { err })
})

export const db = drizzle(pool, { schema })
export { pool }
export { schema }
