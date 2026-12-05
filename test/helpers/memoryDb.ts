/**
 * A tiny in-memory stand-in for the drizzle `db`, for route tests that cannot
 * reach Postgres. It understands only equality lookups (`eq`, `and` of `eq`s;
 * other operators such as isNull are IGNORED, so a test must not depend on
 * them), inserts with the unique keys the LTI/Canvas code relies on, and
 * updates. SQL semantics are covered by the DB-backed suites.
 */
import crypto from 'node:crypto'
import { getTableName, is, Column, SQL, Param, Table } from 'drizzle-orm'

type Row = Record<string, unknown>
export const store = {
  tables: {} as Record<string, Row[]>,
  log: [] as Array<{ kind: string; table: string; values?: Row }>,
  /** Optional: run each query this many ms after it is awaited (0 = at once),
   *  to model database round trips so concurrent requests interleave. Each
   *  query itself still runs atomically. */
  delayMs: 0,
}
export function resetStore() {
  store.tables = {}
  store.log = []
  store.delayMs = 0
}

/** Collect `column = value` pairs from a drizzle condition (eq/and). */
function equalities(cond: unknown, out: Array<[string, unknown]> = []): Array<[string, unknown]> {
  if (!is(cond, SQL)) return out
  const chunks = (cond as unknown as { queryChunks: unknown[] }).queryChunks
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i]
    if (is(c, Column)) {
      const v = chunks.slice(i + 1).find((x) => is(x, Param) || (x !== null && typeof x !== 'object'))
      if (is(v, Param)) out.push([(c as Column).name, (v as Param).value])
    } else if (is(c, SQL)) equalities(c, out)
  }
  return out
}
const camel = (s: string) => s.replace(/_([a-z])/g, (_m, ch: string) => ch.toUpperCase())
const matches = (row: Row, cond: unknown) => equalities(cond).every(([col, v]) => row[camel(col)] === v)

/** Unique keys enforced on insert (conflict → DO NOTHING / DO UPDATE). */
const UNIQUE: Record<string, string[][]> = {
  users: [['ltiUserId']],
  assignments: [['ltiResourceLinkId'], ['canvasAssignmentId']],
  course_memberships: [['userId', 'contextId']],
}

function builder(kind: 'select' | 'insert' | 'update', table?: Table) {
  let tableName = table ? getTableName(table) : ''
  let where: unknown
  let values: Row | undefined
  let set: Row | undefined
  let conflict: 'nothing' | { set: Row } | undefined
  const run = () => {
    const rows = (store.tables[tableName] ??= [])
    if (kind === 'select') return rows.filter((r) => matches(r, where))
    if (kind === 'insert') {
      store.log.push({ kind, table: tableName, values })
      const keys = UNIQUE[tableName] ?? []
      const dup = rows.find((r) => keys.some((key) => key.every((k) => values![k] != null && r[k] === values![k])))
      if (dup) {
        if (!conflict) throw new Error(`duplicate key in ${tableName}`)
        if (conflict !== 'nothing') {
          for (const [k, v] of Object.entries(conflict.set)) if (!is(v, SQL)) dup[k] = v
          // coalesce(excluded.canvas_course_id, existing)
          if (values!.canvasCourseId != null) dup.canvasCourseId = values!.canvasCourseId
        }
        return []
      }
      const row = { id: crypto.randomUUID(), ...values }
      rows.push(row)
      return [row]
    }
    store.log.push({ kind, table: tableName, values: set })
    const hit = rows.filter((r) => matches(r, where))
    for (const r of hit) Object.assign(r, set)
    return hit
  }
  const b: Record<string, unknown> = {
    from: (t: Table) => { tableName = getTableName(t); return b },
    where: (c: unknown) => { where = c; return b },
    limit: () => b,
    orderBy: () => b,
    values: (v: Row) => { values = v; return b },
    set: (v: Row) => { set = v; return b },
    returning: () => b,
    onConflictDoNothing: () => { conflict = 'nothing'; return b },
    onConflictDoUpdate: (o: { set: Row }) => { conflict = { set: o.set }; return b },
    then: (resolve: (v: unknown) => void, reject: (e: unknown) => void) => {
      const go = () => { try { resolve(run()) } catch (e) { reject(e) } }
      if (store.delayMs > 0) setTimeout(go, store.delayMs)
      else go()
    },
  }
  return b
}

export const memoryDb = {
  select: () => builder('select'),
  insert: (t: Table) => builder('insert', t),
  update: (t: Table) => builder('update', t),
}
