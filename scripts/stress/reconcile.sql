-- ============================================================================
-- POST-EVENT RECONCILIATION — run this BEFORE the class leaves the room.
--
--   psql "$DATABASE_URL" -v aid="'<assignment-uuid>'" -f scripts/stress/reconcile.sql
--
-- Purpose: silent PARTIAL loss is the worst outcome of the pilot. A student can
-- submit a complete-looking 300-word essay while the event log behind it is
-- missing four minutes, and nothing in the UI says so. These queries detect that
-- in under a second, while the students are still in their seats and a re-do or
-- a note-taking fallback is still possible.
-- ============================================================================

\set ON_ERROR_STOP on
\timing on

-- ── 1. HEADCOUNT ────────────────────────────────────────────────────────────
-- Did everyone who started actually submit?
SELECT
  count(*)                                              AS sessions_started,
  count(*) FILTER (WHERE s.submitted_at IS NOT NULL)     AS submitted,
  count(*) FILTER (WHERE s.submitted_at IS NULL)         AS NOT_SUBMITTED
FROM sessions s
WHERE s.assignment_id = :aid;

-- ── 2. WHO IS MISSING ───────────────────────────────────────────────────────
-- Names to chase before they walk out. Includes last-seen so you can tell
-- "never started" from "was writing 30 seconds ago and something broke".
SELECT u.handle, u.name,
       s.id AS session_id,
       s.started_at, s.last_seen_at,
       now() - s.last_seen_at AS silent_for,
       coalesce(e.n, 0) AS events
FROM sessions s
JOIN users u ON u.id = s.user_id
LEFT JOIN (SELECT session_id, count(*) n FROM events GROUP BY 1) e ON e.session_id = s.id
WHERE s.assignment_id = :aid AND s.submitted_at IS NULL
ORDER BY s.last_seen_at DESC;

-- ── 3. THE INTEGRITY CHECK THAT CATCHES SILENT PARTIAL LOSS ─────────────────
-- The submitted document's character count is client-supplied. The event log's
-- replayed character count is server-computed (session_category_metrics, written
-- by upsertCategoryMetrics at submit). If the log replays to materially FEWER
-- characters than the student actually submitted, events were lost in transit —
-- the essay is intact, the provenance is not. THIS IS THE ONE TO WATCH.
WITH replayed AS (
  SELECT session_id, sum(chars) AS log_chars
  FROM session_category_metrics GROUP BY 1
)
SELECT u.handle,
       s.id AS session_id,
       length(sub.plain_text)                 AS submitted_chars,
       coalesce(r.log_chars, 0)               AS replayed_chars,
       length(sub.plain_text) - coalesce(r.log_chars, 0) AS shortfall,
       round(100.0 * coalesce(r.log_chars,0) / nullif(length(sub.plain_text),0), 1) AS pct_covered,
       ev.n AS events,
       CASE
         WHEN coalesce(r.log_chars,0) = 0                                        THEN 'CRITICAL: no provenance at all'
         WHEN coalesce(r.log_chars,0) < 0.90 * length(sub.plain_text)            THEN 'LOSS: >10% of the document has no event trail'
         WHEN coalesce(r.log_chars,0) < 0.98 * length(sub.plain_text)            THEN 'minor gap'
         ELSE 'ok'
       END AS status
FROM sessions s
JOIN users u        ON u.id = s.user_id
JOIN submissions sub ON sub.session_id = s.id
LEFT JOIN replayed r ON r.session_id = s.id
LEFT JOIN (SELECT session_id, count(*) n FROM events GROUP BY 1) ev ON ev.session_id = s.id
WHERE s.assignment_id = :aid
ORDER BY pct_covered NULLS FIRST;

-- ── 4. TRUNCATED TAILS ──────────────────────────────────────────────────────
-- Did the LAST events land? A recorder that died at minute 11 leaves a log whose
-- final event predates the submission by minutes. Anything over ~30s is a tail
-- that never made it (the recorder flushes every 2s and beacons on unload).
SELECT u.handle,
       s.id AS session_id,
       to_timestamp(max(e.ts)/1000.0)                            AS last_event_at,
       s.submitted_at,
       round(extract(epoch FROM s.submitted_at - to_timestamp(max(e.ts)/1000.0))::numeric, 1) AS tail_gap_seconds
FROM sessions s
JOIN users u ON u.id = s.user_id
JOIN events e ON e.session_id = s.id
WHERE s.assignment_id = :aid AND s.submitted_at IS NOT NULL
GROUP BY u.handle, s.id, s.submitted_at
HAVING extract(epoch FROM s.submitted_at - to_timestamp(max(e.ts)/1000.0)) > 30
ORDER BY tail_gap_seconds DESC;

-- ── 5. IMPLAUSIBLY THIN LOGS ────────────────────────────────────────────────
-- Measured floor: a genuinely typed 300-word response produces ~2,000-2,600
-- events (1.1-1.4 events per character). Under ~600 events for a 1,500+ char
-- submission means either heavy loss or the text did not originate here.
-- Either way it needs a human look before grading.
SELECT u.handle, s.id AS session_id,
       coalesce(ev.n,0) AS events,
       length(sub.plain_text) AS chars,
       round(coalesce(ev.n,0)::numeric / nullif(length(sub.plain_text),0), 2) AS events_per_char
FROM sessions s
JOIN users u ON u.id = s.user_id
JOIN submissions sub ON sub.session_id = s.id
LEFT JOIN (SELECT session_id, count(*) n FROM events GROUP BY 1) ev ON ev.session_id = s.id
WHERE s.assignment_id = :aid
  AND length(sub.plain_text) > 500
  AND coalesce(ev.n,0)::numeric / nullif(length(sub.plain_text),0) < 0.4
ORDER BY events_per_char;

-- ── 6. SERVER-SIDE HEALTH AT THE MOMENT OF TRUTH ────────────────────────────
SELECT count(*) AS open_connections,
       count(*) FILTER (WHERE state = 'active')  AS active,
       count(*) FILTER (WHERE wait_event IS NOT NULL) AS waiting,
       (SELECT setting::int FROM pg_settings WHERE name='max_connections') AS max_connections
FROM pg_stat_activity WHERE datname = current_database();

-- ── 7. RAW BACKUP — take this before anyone touches anything ────────────────
-- Run OUTSIDE psql, immediately after the class, before any redeploy:
--   pg_dump "$DATABASE_URL" -Fc -f pilot-$(date +%Y%m%d-%H%M).dump
-- The dump is the research artifact. Everything else can be recomputed from it.
