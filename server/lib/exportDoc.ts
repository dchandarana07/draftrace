/**
 * Document export for the student hand-off artifact (download → upload to
 * Canvas). Deliberately simple: name header, title, then the answer as plain
 * paragraphs — the professor grades the words, not the formatting.
 */
import { Document, Packer, Paragraph, TextRun, HeadingLevel } from 'docx'
import { getSchema, getText, getTextSerializersFromSchema } from '@tiptap/core'
import type { Node as PMNode } from '@tiptap/pm/model'
import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import { extensions } from '../../src/editor/extensions'
import { computeProvenance } from '../../src/lib/provenance'
import { db, schema } from '../db/client'
import { parseSnapshot } from './snapshotValidation'
import { snapshotsToKeep } from './reportSnapshots'

const pmSchema = getSchema(extensions)
const textSerializers = getTextSerializersFromSchema(pmSchema)

/** Serialize exactly like the client's `editor.getText()` — in particular
 *  hardBreak → '\n'. `textBetween` without a leafText drops hardBreaks, which
 *  made every multi-line paste "mismatch" the keystroke replay (2026-08-30
 *  trial: both real mismatches were this, docs byte-identical). */
export function docPlainText(node: PMNode): string {
  return getText(node, { blockSeparator: '\n', textSerializers })
}

export type SessionReplay = {
  content: object
  plainText: string
  /** what the replay actually saw — the sweeper asserts both against an
   *  in-transaction re-read before sealing (max alone misses a gap-fill) */
  eventCount: number
  maxEventId: number
  /** the provenance result when events were replayed (null on the
   *  zero-event snapshot path) — reused by the metrics job */
  prov: ReturnType<typeof computeProvenance> | null
  /** Skipped steps plus rejected historical snapshots. Nonzero means the
   *  document cannot be certified as a complete reconstruction. */
  stepsSkipped: number
  events: Array<typeof schema.events.$inferSelect>
  snapshots: Array<{ id: string; ts: number; content: unknown }>
}

/** Replay a session's events into its current document (pre-submit export/resume). */
export async function buildSessionDoc(sessionId: string): Promise<SessionReplay> {
  const [events, snapshotMetas] = await Promise.all([
    db
      .select()
      .from(schema.events)
      .where(eq(schema.events.sessionId, sessionId))
      // ts, then the client's own per-tab sequence, then id. Two events can
      // share a millisecond; when one of them arrives later (a drained
      // offline batch) its row id is larger even though it was typed first,
      // and ordering by id alone replayed them swapped — a step applied at
      // a stale position, silently dropped, one character short (found by
      // the 60-browser rehearsal: 2/40 students one or two chars off).
      .orderBy(asc(schema.events.ts), asc(schema.events.clientSeq), asc(schema.events.id)),
    // Sizes and hashes first, content only for the snapshots the replay
    // needs. An idle editor used to store the same document every 30 s,
    // images included; a copy identical to the last kept one with no event
    // between them changes no replay base or checkpoint
    // (lib/reportSnapshots.ts snapshotsToKeep), so it is not loaded.
    // Nothing is deleted.
    db
      .select({
        id: schema.snapshots.id,
        ts: schema.snapshots.ts,
        hash: sql<string>`md5(${schema.snapshots.content}::text)`,
        bytes: sql<number>`octet_length(${schema.snapshots.content}::text)::bigint`,
      })
      .from(schema.snapshots)
      .where(eq(schema.snapshots.sessionId, sessionId))
      .orderBy(asc(schema.snapshots.ts)),
  ])
  const { keep } = snapshotsToKeep(snapshotMetas, events.map((e) => Number(e.ts)))
  const order = new Map(keep.map((m, i) => [m.id, i]))
  const storedSnapshots: Array<{ id: string; ts: number; content: unknown }> = []
  // In slices, so a very long sitting stays under Postgres's parameter limit.
  for (let i = 0; i < keep.length; i += 5000) {
    storedSnapshots.push(...await db
      .select({ id: schema.snapshots.id, ts: schema.snapshots.ts, content: schema.snapshots.content })
      .from(schema.snapshots)
      .where(and(eq(schema.snapshots.sessionId, sessionId), inArray(schema.snapshots.id, keep.slice(i, i + 5000).map((m) => m.id)))))
  }
  storedSnapshots.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))
  let invalidSnapshots = 0
  const snapshots = storedSnapshots.flatMap((snapshot) => {
    try { return [{ id: snapshot.id, ...parseSnapshot(snapshot.ts, snapshot.content) }] }
    catch { invalidSnapshots += 1; return [] }
  })
  // Invalid historical checkpoints must not crash resume, or masquerade as a
  // complete reconstruction. Consumers receive the same incomplete signal as
  // skipped steps; the deadline sweeper leaves these attempts for review.
  // Zero recorded events (e.g. a seeded quiz template where the student never
  // typed): the replay engine short-circuits to an empty doc before consulting
  // snapshots, so serve the latest snapshot directly — it IS the document.
  if (events.length === 0 && snapshots.length > 0) {
    // Latest non-empty snapshot: a historical bug briefly recorded empty
    // periodic snapshots, and an empty doc must never shadow a real one.
    for (let i = snapshots.length - 1; i >= 0; i--) {
      const node = pmSchema.nodeFromJSON(snapshots[i].content as object)
      const text = docPlainText(node)
      if (text.trim().length > 0 || i === 0) {
        return { content: snapshots[i].content as object, plainText: text, eventCount: 0, maxEventId: 0, prov: null, stepsSkipped: invalidSnapshots, events, snapshots }
      }
    }
  }
  const prov = computeProvenance(
    pmSchema,
    snapshots.map((s) => ({ id: s.id, ts: s.ts, content: s.content })),
    events as never,
  )
  return {
    content: prov.finalDoc.toJSON() as object,
    plainText: docPlainText(prov.finalDoc),
    eventCount: events.length,
    maxEventId: events.reduce((m, e) => Math.max(m, Number(e.id)), 0),
    prov,
    stepsSkipped: prov.stepsSkipped + invalidSnapshots,
    events,
    snapshots,
  }
}

export async function renderDocx(opts: {
  studentName: string
  title: string
  plainText: string
}): Promise<Buffer> {
  const paragraphs = opts.plainText
    .split('\n')
    .map((line) => new Paragraph({ children: [new TextRun(line)], spacing: { after: 160 } }))
  const doc = new Document({
    sections: [
      {
        children: [
          new Paragraph({ text: opts.studentName, heading: HeadingLevel.HEADING_2 }),
          new Paragraph({ text: opts.title, heading: HeadingLevel.HEADING_3 }),
          new Paragraph({ text: '' }),
          ...paragraphs,
        ],
      },
    ],
  })
  return Packer.toBuffer(doc)
}
