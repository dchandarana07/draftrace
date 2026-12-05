# DraftTrace — Production Readiness (2026-06-17)

Where the project stood on 2026-06-17 against what a production launch demands.
Two parallel audits (client silent failures, server gaps) and a review of a
recorded demonstration of the tool fed this. Items marked ✅ shipped in
that round of work (June 2026).

> **Status note (2026-11-22).** This review predates the coding-assignment
> feature (`/c/`, `/instructor/code/`, `server/routes/code.ts`), which has not
> been through it. What was and was not checked for coding is in
> [Coding assignments: what has and has not been checked](#coding-assignments-what-has-and-has-not-been-checked)
> below. Items below carry later status notes where they changed; anything
> without one is as of 2026-06-17. The current list of open items is in
> [docs/PROJECT_STATE.md](docs/PROJECT_STATE.md).

## What shipped in that round

**Critical correctness**
- ✅ **AI/pasted text laundered into "typed" — FIXED.** Root-caused against a
  real demo session: an Ask-AI conclusion showed as blue *typed*
  with `internal_ai: 0 words`, because editing *around* an inserted passage made
  ProseMirror emit a replace step whose unchanged survivor wasn't a clean slice,
  so it was re-stamped "typed." The engine now aligns survivors by
  longest-common-substring (handles edits on *both* sides of an unchanged run),
  preserving each character's origin for **any** edit. Verified: the conclusion
  is now `internal_ai` (37 words); pure-typed/paste sessions unchanged.
- ✅ **Ask AI guardrail bypass — FIXED.** In the demonstration, "write a conclusion" → "what
  if I say please?" got a finished conclusion. The system prompt is now a firm,
  pressure-resistant coaching policy; verified it refuses "please", "just one
  sentence", and "my professor allows it."
- ✅ **Engine pinned** with 17 hermetic tests (vitest) + a CI workflow
  (typecheck → test → build).

**Polish and gaps**
- ✅ Adaptive replay scrubber: markers sized by character magnitude, the 3
  largest annotated, typed track de-emphasized, click-to-seek.
- ✅ Report side-panel section headers (accent bars + hierarchy); dropped the
  redundant per-paragraph "Keys" column.
- ✅ Image paste (for example a circuit diagram):
  **accepted** — pasted, dropped, or toolbar-inserted images are downscaled client-side (≤1600px, PNG
  kept lossless / others → JPEG q0.85) and embedded in the document. They are
  recorded as a non-text `image` event, so the provenance engine and category
  metrics ignore them entirely (image nodes hold no text → no span, no total);
  a regression test pins that editing around an image never corrupts the
  surrounding typed text. No server-side processing — the figure rides along in
  the document JSON.
- ✅ Accessibility: editor focus-visible ring, editor region aria-label,
  status aria-live. Dictation arrives as `input`, so it is not labelled a
  paste (documented, no fragile detection added). Not tested with every
  operating system's dictation or input method.
- ✅ Production hardening: helmet security headers (iframe-safe CSP
  `frame-ancestors` for Canvas, no `X-Frame-Options`), per-user Ask-AI rate
  limit, dev-login 404'd in production, COOKIE_SECRET required in production.
- ✅ LTI 1.3 foundation: verified id_token core + OIDC routes + JWKS +
  deployments table, **dormant behind `LTI13_ENABLED`** (see LTI13_RUNBOOK.md).
- ✅ LMS: LTI 1.1 from any consumer (each link is an assignment); Canvas adds
  REST assignment sync and roster counts. Access to LMS assignments is
  course-scoped from each launch's role in that course (`course_memberships`):
  instructors and TAs of the course, not whoever launched first. A launch's
  Canvas course id counts only once Canvas REST confirms it for the launch's
  LTI context; without REST, access follows the context alone. The
  `lti_context_id` lookup has been exercised only against a stubbed Canvas,
  not a live one. The LTI 1.3 route still trusts the course id in its custom
  claim, and must get the same check before it is switched on. Not built: grade
  or submission passback (LTI Outcomes / AGS) and roster sync (NRPS); a removed
  TA keeps read access until `MEMBERSHIP_TTL_DAYS` passes without a launch. Only
  Canvas has been exercised for real; other LMSes only by a signed test launch.

## What production still demands (prioritized, NOT yet done)

**P0 — must-have before a real pilot**
1. **FERPA: institutional consent wording + retention period.** Partly done
   (2026-11): one data notice (`src/lib/dataNotice.ts`: what is recorded, how
   it is used, who can see it, how long it is kept) is shown before writing in
   the student editor and on the name screen of a non-blind quiz. Each
   identity's acknowledgement is stored server-side (`users.notice_version_acked`),
   and every new session is stamped with the notice policy that applied
   (`sessions.notice_version` / `notice_mode`: acknowledged, blind protocol,
   or not recorded), shown on the instructor report. It records; it never
   blocks writing. Blind quizzes show no in-app notice by design, so their
   disclosure rests on the approved protocol. Still open: the institution's
   exact consent wording (it may need a dated per-course consent record beyond
   this notice), and whether any automatic retention period applies. Today
   data is kept until staff delete it. *Blocked on institutional input:* see
   Questions.
2. **Durable offline event buffer.** *Done (status 2026-11-18).* Every event
   is written through to the Dexie `pending` table (IndexedDB), deleted only
   after the server acknowledges it, and drained on the next open of the
   document or quiz; retries are deduplicated by `clientSeq`. Retry is per
   2 s tick without backoff; batches are bounded (500 events, 3.5 MB). An
   event the server can never accept is sent as an image-placeholder stand-in
   or set aside in the browser instead of blocking the queue
   (`src/lib/recorderQuarantine.ts`). Remaining limits: rows set aside stay in
   that browser's IndexedDB with no in-app way to export them. Every events
   POST has a 15 s timeout, and a timeout is retried, not treated as a
   refusal: a stand-in is cut to about 2 MiB (about 1.1 Mbit/s needed in
   15 s), but an ordinary event between 2 and 16 MiB (a large paste, or an
   image event the server itself trims) is still sent whole, and an ordinary
   3.5 MB batch needs about 1.9 Mbit/s. On an uplink slower than that, such
   an event times out on every tick and holds the queue behind it until the
   link improves; Submit's drain cannot finish meanwhile. Not measured on a
   real slow link.
3. **Backups + restore drill.** Managed Postgres with automated daily backups
   and a tested restore procedure (DEPLOY.md asserts but doesn't verify).

**P1 — strongly recommended**
4. **LTI 1.3 go-live** (foundation built; needs the Developer Key — Questions).
   Unlocks the official roster (drop the REST token) and gradebook write-back.
5. **Submit idempotency.** A retried submit can double-write; add an idempotency
   key. (Metrics already self-heal — they recompute on first instructor view —
   and submit now returns `metricsReady`.)
6. **Student "download my data".** Instructor export exists, and staff can
   now delete one attempt or every attempt on an assignment (report page and
   assignments list; server-enforced, refuses attempts still being written,
   removes orphaned anonymous identities, audited in `data_deletions` and the
   `data_deleted` log line). Still open: a student-facing export of their own
   record.
7. **DB indexes for scale.** The `events` table is the growth hot-spot. The
   indexes exist (`events_session_ts_idx`, `events_session_seq_uniq`,
   `events_received_at_idx`, and per-session or per-assignment indexes on the
   other large tables; see `server/db/schema.ts`). Still open: load-test the
   instructor queries against them at classroom scale.
8. **Client bundle code-splitting.** One ~1 MB chunk; split student vs.
   instructor vs. replay so the student editor loads fast.

**P2 — hardening / nice-to-have**
9. **Events schema-version stamp** so a future extension change can't silently
   corrupt step replay (reject + log instead).
10. ✅ **Health probe checks the DB.** `GET /api/readiness` queries the
    database and checks the replay worker, answering 503 when either is down;
    `/api/health` stays liveness only. Uptime checks, the image `HEALTHCHECK`
    and the deploy gates use `/api/readiness` (DEPLOY.md).
11. **Stress test** once infrastructure is live (deferred until then).
12. **Per-paragraph metrics** — revisit what's most useful to show (the
    current set is ¶/Chars/Rev/Mix/Signal after dropping Keys).

## Open questions
1. **LTI 1.3 Developer Key** — create it through the Canvas admin API, or have a
   Canvas administrator create it from the runbook? (Not done either way; the
   default is that an administrator creates it.)
2. **FERPA consent wording + retention period** — what exact consent text does
   ASU require, and how long is keystroke/process data retained? (Needed to
   build the consent gate + disclosure.) Who counts as "authorized course
   staff" that may view a session (TAs? graders?)?
3. ~~**Images** — confirmed out of scope for v1 (blocked)?~~ **Resolved
   2026-06-17:** images are accepted as figures (downscaled, embedded, not
   tracked as process). Open follow-up only if an assignment type ever needs to
   *require* or *forbid* figures — an instructor rule, not an engine change.

## Coding assignments: what has and has not been checked

Added 2026-11-22. The coding feature (workspace `ide/`, runner `runner/`,
`server/routes/code.ts`, the Canvas hand-off, the roster and record pages) has
**not** been through the review above. What was done instead:

- **Checked:** several rounds of independent code review of the coding
  feature during its development; automated tests that run in CI (the coding
  server against PostgreSQL, the workspace and the runner in real Chrome, the
  record pages in real Chrome, and a student's whole path through a coding
  assignment against the real server and database, including a signed Canvas
  launch from a local stand-in); a setup review that built and ran it from a
  clean clone; a first-time walkthrough as instructor and student, including
  offline use, a second tab and phone widths; the Firefox and WebKit scripts run
  by hand on a Mac through Playwright (see the README for their current state).
- **Not checked:** a real Canvas course (only signed launches from a local
  stand-in); Safari itself, Windows, Chromebooks and iPads; real classroom
  networks; any load test (none exists for coding; the 80 to 100 student
  rehearsals were writing quizzes); the coding routes against the
  production-hardening list above (rate limits were added, but no audit like
  the 2026-06-17 one was run); grade passback and an export of coding records,
  which do not exist.
- Data handling: a coding data notice (`src/lib/code/dataNotice.ts`) is shown
  before an attempt starts and each attempt is stamped with its version.
  Deleting coding data is built but off by default (`CODE_DELETION_ENABLED`).
  The institution's consent wording and retention period (item 1) apply to it
  as much as to writing.

Operator guide: [docs/CODING_CLASS_GUIDE.md](docs/CODING_CLASS_GUIDE.md).

## Known security limitations

Added 2026-12-05 from a read of the code. None of these is fixed. Read them
before putting an install on a public address.

1. **Ask AI puts the student's draft into the system prompt.** At the
   `coach` level the browser sends the current draft with each question and the
   server places it, cut to a length limit, in the system message
   (`server/lib/askAiPrompt.ts`, called from `server/routes/chat.ts`). The text
   comes from the client and is not checked against the recorded document, so
   a student can put anything there, including text written to talk the model
   out of its coaching rules. The restricted levels do not include the draft.
2. **Per-address rate limits depend on a proxy in front.** The server sets
   `trust proxy` to 1 (`server/index.ts`), so it takes the client address from
   the last `X-Forwarded-For` entry. That is right behind exactly one reverse
   proxy. `docker-compose.prod.yml` publishes port 8080 directly; a client
   that reaches that port can send its own `X-Forwarded-For` and get a fresh
   rate-limit bucket on every request. Limits keyed on the signed-in user are
   not affected; the sign-in, guest-demo and other limits keyed on the address
   are. Put one proxy in front and do not expose the app port, or change the
   setting.
3. **The LTI 1.3 sign-in state is an unbounded in-memory map.** Each
   `GET /api/lti13/login` for a registered platform stores a state and nonce
   for five minutes (`server/routes/lti13.ts`). An entry is removed only when
   its launch arrives; abandoned ones are never cleared, and the route has no
   rate limit. Repeated requests grow memory until restart. It also means LTI
   1.3 works on a single instance only. (LTI 1.3 routes are mounted only when
   `LTI13_ENABLED=1`.)
4. **Development conveniences are on unless `NODE_ENV` is exactly
   `production`.** With any other value, or none: `/api/auth/dev-login` hands
   out a student or instructor session to anyone who asks, LTI 1.1 launches
   signed with the published default key and secret are accepted, and a
   missing `COOKIE_SECRET` falls back to a fixed development value. The
   built server (`npm start`, the Docker image) sets `NODE_ENV` to
   `production` when it is unset or empty (`scripts/build-server.mjs`), so
   this applies to `npm run dev` and to a built server started with an
   explicit other value such as `NODE_ENV=staging`. Never expose such a
   process to a network you do not control.
5. **Report rendering.** Text a student hid by colour (transparent, or white
   on white) is shown in the report as it was written, so it stays hidden
   there too, and a remote image in pasted text is still fetched from its
   server when an instructor opens the report (docs/PROJECT_STATE.md).
6. This list is not a security audit. The last one (2026-06-17) predates the
   coding feature and much of the current code.

## The unused AI-detector fields

The database has columns for an AI-detector result (`sessions.detection_score`
and `detection_payload`, `events.detection_score`), and some report code would
show a score if one were present (`src/lib/paragraphMetrics.ts`,
`src/lib/chapters.ts`). **No detector is part of this repository:** no code
calls one, no API key for one is read, and the browser client never sends a
score. The only way a value gets in is a hand-made request:
`POST /api/sessions/:id/submit` accepts an optional `detection` object from
the session's owner, checks its shape and stores it as sent. Nothing writes
`events.detection_score`. One column with a detector's name is in use for
something else: `events.detection_payload` holds recorder metadata about the
event (for example the flag that a blur came from the page unloading; see the
comment above `storedEventMeta` in `server/routes/sessions.ts`). Values there
do not mean a detector ran. Treat the fields as leftovers from an early design.
This document makes no statement about how any classroom use was configured.

## Already solid (audited clean, 2026-06-17)
Audited before the coding routes existed; it says nothing about them.
Auth/ownership on all routes of that time; session SEAL on every write path (events,
snapshots, sources, title, chat, submit, resubmit — all 409 once submitted,
verified end-to-end); LTI 1.1 nonce-replay protection; cohort stats dedup to one
latest-submitted attempt per student; attempt lifecycle; Canvas availability
gating enforced server-side; per-category provenance engine (now tested).
