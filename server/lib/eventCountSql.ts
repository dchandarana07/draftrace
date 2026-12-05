/**
 * Per-session event-count filters the instructor routes share (the
 * submissions list and the class summary CSV in server/routes/instructor.ts),
 * so the two cannot drift apart. Each is the body of a
 * `count(*) filter (where …)` over events joined to their session. Schema
 * only, no DB client, so tests can render them.
 */
import { sql } from 'drizzle-orm'
import * as schema from '../db/schema'
import { DEADLINE_WRITE_GRACE_MS } from './assignmentGate'

/**
 * Timed attempts: edits (attention events excluded, as in lateCounts) stamped
 * after the deadline + the auto-submit grace. Late writing, or a device clock
 * running ahead; read with late_arrived_count (src/lib/recorderTiming.ts).
 *
 * Set-aside markers (a change the student's device could not upload; source
 * 'set_aside:*') are not edits either: their time can be a stand-in, and a
 * recording problem must never read as late writing.
 *
 * Same edit definition (ATTENTION_SOURCES) and cutoff as lateCounts'
 * lateStamped (server/lib/assignmentGate.ts), which also requires the event
 * to have ARRIVED after the cutoff. This one does not, on purpose: an edit
 * stamped late that arrived in time is how the list tells a fast device clock
 * (late-stamped, nothing arrived late) from a late upload.
 */
export const lateStampedEditsFilter = sql`${schema.sessions.deadlineAt} is not null and ${schema.events.source} not in ('blur','focus') and ${schema.events.source} not like 'set_aside%' and ${schema.events.ts} > (extract(epoch from ${schema.sessions.deadlineAt}) * 1000)::bigint + ${sql.raw(String(DEADLINE_WRITE_GRACE_MS))}`

/** The events the list's and the CSV's event_count counts: every event but
 *  set-aside markers (a change the student's device could not upload,
 *  src/lib/sessionMetrics.ts isSetAsideMarker), which are a gap in the
 *  recording, not writing. The report counts them apart ("could not be
 *  uploaded"). */
export const recordedEventFilter = sql`${schema.events.source} not like 'set_aside%'`

/** Edits both stamped AND received after the cutoff: the ingest-side
 *  lateStamped (lateCounts), recomputed per session. The only count that
 *  puts the review chip up (src/lib/recorderTiming.ts lateChip): a fast clock
 *  (edits stamped late, arrived in time) plus a laptop reopened after the
 *  bell (a 'focus' that arrived late) must not combine into it. */
export const lateStampedArrivedEditsFilter = sql`${lateStampedEditsFilter} and ${schema.events.receivedAt} > ${schema.sessions.deadlineAt} + interval '2 minutes'`

/** Events of any source that REACHED the server after the deadline + the
 *  same grace, by the server's clock. */
export const lateArrivedFilter = sql`${schema.sessions.deadlineAt} is not null and ${schema.events.receivedAt} > ${schema.sessions.deadlineAt} + interval '2 minutes'`

/** "Left the tab" departures: 'blur' events on the tab-hidden channel
 *  (attention 'visibility') plus unmarked ones from builds before 2026-11-18,
 *  which recorded tab and window as one stream, so old attempts count as they
 *  always did. Window-only departures are counted apart, by the report's rule
 *  (server/lib/windowDepartures.ts). */
export const tabDepartureFilter = sql`${schema.events.source} = 'blur' and (${schema.events.detectionPayload}->>'attention') is distinct from 'window'`

/** Attention events, and those of them carrying a channel marker (a build
 *  from 2026-11-18 on). Together they give attention_definition
 *  (src/lib/sessionMetrics.ts attentionDefinitionFromCounts). */
export const attentionEventFilter = sql`${schema.events.source} in ('blur','focus')`
export const markedAttentionFilter = sql`${schema.events.source} in ('blur','focus') and (${schema.events.detectionPayload}->>'attention') in ('visibility','window')`
