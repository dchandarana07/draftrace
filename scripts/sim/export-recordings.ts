/**
 * Export a quiz's real sessions as an ANONYMIZED recording bundle that the
 * live runner can replay (`scripts/sim/live.ts --recording file.json`).
 *
 *   DATABASE_URL=postgres://… npx tsx scripts/sim/export-recordings.ts <assignmentId|entryToken> out.json
 *
 * Per student: the event stream exactly as recorded (relative timestamps,
 * source, delta, ProseMirror steps) — no names, no handles, no session ids
 * (participants are P001…). The quiz's questions are included so the replay
 * can recreate an identical template document (step positions depend on it).
 * The bundle contains the students' WRITING (in the steps); keep it private
 * unless it has been reviewed for release.
 */
import 'dotenv/config'
import { writeFileSync } from 'node:fs'
import pg from 'pg'

const key = process.argv[2]
const out = process.argv[3] ?? 'recordings.json'
if (!key) { console.error('usage: export-recordings.ts <assignmentId|entryToken> [out.json]'); process.exit(2) }
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL })
const a = (await pool.query(`select id, title, questions, time_limit_min, word_target from assignments where id::text = $1 or entry_token = $1 limit 1`, [key])).rows[0]
if (!a) { console.error('no such assignment'); process.exit(1) }
const sessions = (await pool.query(`select id, started_at, submitted_at, deadline_at from sessions where assignment_id = $1 order by started_at`, [a.id])).rows
const students = []
let n = 0
for (const s of sessions) {
  const ev = (await pool.query(`select ts, source, delta, steps, pasted_text_len from events where session_id = $1 order by ts, id`, [s.id])).rows
  if (ev.length < 5) continue
  const t0 = Number(ev[0].ts)
  // The document the recording started from: the latest snapshot at or
  // before the first event (the quiz's anchor, or a resume base). Steps are
  // positioned against it, so a replay must start from the same document.
  const base = (await pool.query(`select content from snapshots where session_id = $1 and ts <= $2 order by ts desc limit 1`, [s.id, t0])).rows[0]?.content ?? null
  n += 1
  students.push({
    id: `P${String(n).padStart(3, '0')}`,
    base,
    submitted: !!s.submitted_at,
    durationMs: Number(ev[ev.length - 1].ts) - t0,
    events: ev.map((e) => ({ t: Number(e.ts) - t0, source: e.source, delta: e.delta, steps: e.steps, pastedTextLen: e.pasted_text_len ?? undefined })),
  })
}
await pool.end()
writeFileSync(out, JSON.stringify({ exportedAt: new Date().toISOString(), quiz: { title: a.title, questions: a.questions, timeLimitMin: a.time_limit_min, wordTarget: a.word_target }, students }))
console.log(`exported ${students.length} students (${students.reduce((s, x) => s + x.events.length, 0)} events) from "${a.title}" → ${out}`)
