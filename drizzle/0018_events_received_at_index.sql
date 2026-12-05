-- Added manually on the pilot host on 2026-09-01; include it for fresh installs.
-- Existing pilot installations already have this index.
CREATE INDEX IF NOT EXISTS "events_received_at_idx" ON "events" ("received_at");
