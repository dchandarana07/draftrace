/**
 * Every category row upsertCategoryMetrics writes carries the current engine
 * version, on insert AND on conflict-update (server/lib/categoryMetrics.ts).
 * Without it a refreshed row would still read as stale and the repair loop
 * would recompute it forever.
 */
import { expect, it, vi } from 'vitest'
import { getSchema } from '@tiptap/core'

const captured = vi.hoisted(() => ({ values: [] as unknown[], sets: [] as unknown[] }))
vi.mock('../server/db/client', async () => ({
  schema: await import('../server/db/schema'),
  db: {
    select: () => ({ from: () => ({ where: async () => [] }) }), // no sources
    transaction: async (fn: (tx: unknown) => Promise<void>) => fn({
      insert: () => ({
        values: (v: unknown) => {
          captured.values.push(v)
          return { onConflictDoUpdate: async ({ set }: { set: unknown }) => { captured.sets.push(set) } }
        },
      }),
    }),
  },
}))

it('stamps CATEGORY_METRICS_VERSION on every inserted and updated category row', async () => {
  const { upsertCategoryMetrics, CATEGORY_METRICS_VERSION } = await import('../server/lib/categoryMetrics')
  const { extensions } = await import('../src/editor/extensions')
  const { computeProvenance } = await import('../src/lib/provenance')
  const { CATEGORY_ORDER } = await import('../src/lib/categories')
  const prov = computeProvenance(getSchema(extensions), [], [])
  await upsertCategoryMetrics({ sessionId: 's', assignmentId: null, userId: 'u', prov })
  expect(captured.values).toHaveLength(CATEGORY_ORDER.length)
  expect(captured.sets).toHaveLength(CATEGORY_ORDER.length)
  for (const row of [...captured.values, ...captured.sets]) {
    expect(row).toMatchObject({ engineVersion: CATEGORY_METRICS_VERSION })
  }
  // Above the column default (1), so rows written before versions count as stale.
  expect(CATEGORY_METRICS_VERSION).toBeGreaterThan(1)
}, 60_000)
