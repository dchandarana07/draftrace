/** The submissions list and the summary CSV count late-stamped events in SQL.
 *  They counted attention events too, so a student who reopened a closed
 *  laptop after the deadline (one 'focus' stamped late) got a rose
 *  "late-stamped" chip. Both queries now share one filter that leaves out the
 *  same sources as the ingest-side lateCounts, with the same cutoff. The
 *  attention filters keep window-only blurs out of tab_switches. */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { PgDialect } from 'drizzle-orm/pg-core'
import { ATTENTION_SOURCES, DEADLINE_WRITE_GRACE_MS, lateCounts } from '../server/lib/assignmentGate'
import {
  attentionEventFilter, lateArrivedFilter, lateStampedArrivedEditsFilter, lateStampedEditsFilter, markedAttentionFilter, tabDepartureFilter,
} from '../server/lib/eventCountSql'

const render = (q: Parameters<PgDialect['sqlToQuery']>[0]) => new PgDialect().sqlToQuery(q)

describe('late-stamped count in SQL', () => {
  it('excludes attention events, the same sources lateCounts excludes', () => {
    const { sql, params } = render(lateStampedEditsFilter)
    expect(ATTENTION_SOURCES).toEqual(['blur', 'focus'])
    expect(sql).toContain(`"events"."source" not in ('blur','focus')`)
    expect(params).toEqual([])
    // ingest side: a late 'focus' (laptop reopened after the bell) is not an edit
    const deadline = new Date('2026-11-18T10:00:00Z')
    const late = deadline.getTime() + DEADLINE_WRITE_GRACE_MS + 60_000
    expect(lateCounts(deadline, [{ ts: late, source: 'focus' }, { ts: late, source: 'blur' }], 2, late).lateStamped).toBe(0)
    expect(lateCounts(deadline, [{ ts: late, source: 'input' }], 1, late).lateStamped).toBe(1)
  })
  it('uses the same cutoff as lateCounts (deadline + DEADLINE_WRITE_GRACE_MS)', () => {
    expect(render(lateStampedEditsFilter).sql).toMatch(new RegExp(`::bigint \\+ ${DEADLINE_WRITE_GRACE_MS}$`))
    expect(DEADLINE_WRITE_GRACE_MS).toBe(2 * 60_000)
    expect(render(lateArrivedFilter).sql).toContain(`interval '2 minutes'`)
  })
  it('the review tone comes from edits both stamped and received late (a late tab return is neither)', () => {
    const { sql } = render(lateStampedArrivedEditsFilter)
    expect(sql).toContain(`"events"."source" not in ('blur','focus')`)
    expect(sql).toContain(`"events"."received_at" > "sessions"."deadline_at" + interval '2 minutes'`)
    const route = readFileSync('server/routes/instructor.ts', 'utf8')
    expect(route).toMatch(/lateStampedArrivedCount: sql<number>`count\(\*\) filter \(where \$\{lateStampedArrivedEditsFilter\}\)::int`/)
    expect(route).toMatch(/lateStampedArrived: sql<number>`coalesce\(\$\{eventCounts\.lateStampedArrivedCount\}, 0\)::int`/)
  })
  it('both instructor queries use the shared filters, and no copy of the old expression is left', () => {
    const route = readFileSync('server/routes/instructor.ts', 'utf8')
    expect(route.match(/filter \(where \$\{lateStampedEditsFilter\}\)/g)).toHaveLength(2)
    expect(route.match(/filter \(where \$\{lateArrivedFilter\}\)/g)).toHaveLength(2)
    expect(route).not.toMatch(/\+ 120000/)
    expect(route).not.toMatch(/An honest editor locks at zero/)
  })
})

describe('attention counts in SQL', () => {
  it('tab_switches counts tab-hidden and unmarked (older build) blurs, never window-only ones', () => {
    const { sql } = render(tabDepartureFilter)
    expect(sql).toBe(`"events"."source" = 'blur' and ("events"."detection_payload"->>'attention') is distinct from 'window'`)
  })
  it('attention_definition inputs: all attention events, and those with a channel marker', () => {
    expect(render(attentionEventFilter).sql).toBe(`"events"."source" in ('blur','focus')`)
    expect(render(markedAttentionFilter).sql).toContain(`in ('visibility','window')`)
  })
  it('the summary CSV reads the separate window count and the definition inputs', () => {
    const route = readFileSync('server/routes/instructor.ts', 'utf8')
    for (const f of ['tabDepartureFilter', 'attentionEventFilter', 'markedAttentionFilter']) {
      expect(route).toContain(`filter (where \${${f}})`)
    }
    expect(route).not.toMatch(/\$\{schema\.events\.source\} = 'blur'\)::int/)
    // window_focus_losses comes from the report's rule, not a raw blur count
    expect(route).toMatch(/windowFocusLossesFor\(tx, assignmentId\)/)
    expect(route).not.toMatch(/window_focus_losses'\)/)
  })
})
