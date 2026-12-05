# DraftTrace: production readiness

What DraftTrace has in place for running with real students, what is still open, and what to know before you put it on a public address. Read it together with [DEPLOY.md](DEPLOY.md), which covers the container and its settings.

In short: writing assignments and quizzes have been through a review of the client and server (silent failures on the client, gaps on the server). The coding-assignment feature is newer and well tested, but that review predates the coding-assignment feature and much of the current code, so coding's status is described separately [below](#coding-assignments-what-has-and-has-not-been-checked). The running list of open items across the project is in [docs/PROJECT_STATE.md](docs/PROJECT_STATE.md).

## What is in place

**Recording and attribution**

- Every character keeps its origin (typed, Ask AI, pasted with a source, pasted without one) through any later edit, including edits on both sides of an inserted passage. The attribution engine is covered by unit tests that run in CI with the type check and the build.
- Events are written to a durable queue in the browser (IndexedDB) and removed only after the server acknowledges them. The queue drains when the document or quiz is next opened, and retries are deduplicated. An event the server can never accept is replaced by a stand-in or set aside (`src/lib/recorderQuarantine.ts`) so it cannot block the queue.
- A submitted attempt is sealed. Events, snapshots, sources, title, chat, submit and resubmit all answer 409 afterwards, and concurrent submits are serialized so only one is stored.
- Images can be pasted, dropped or inserted as figures. They are downscaled in the browser, embedded in the document and recorded as a non-text `image` event, so attribution and the category measures ignore them.
- Dictation arrives as ordinary input, so it is not labelled a paste. It has not been tested with every operating system's dictation or input method.

**Access and LMS**

- Authentication and ownership checks on the writing, quiz and instructor routes; replay protection on LTI 1.1 launches; Canvas availability dates enforced by the server.
- LTI 1.1 launches from any LMS, where each link is an assignment. Canvas adds assignment sync and roster counts over its REST API.
- Access to an LMS assignment is scoped to the course: its instructors and TAs, taken from each launch's role in that course. A Canvas course id counts only once Canvas REST confirms it for the launch's LTI context; without REST, access follows the context alone.
- LTI 1.3 is built (verified id_token, OIDC routes, JWKS, deployments table) and stays off unless `LTI13_ENABLED` is set. See [LTI13_RUNBOOK.md](LTI13_RUNBOOK.md) before turning it on.

**Operations and hardening**

- Security headers through helmet, with a `frame-ancestors` policy that lets the LMS embed the tool.
- In production mode, dev sign-in answers 404 and `COOKIE_SECRET` is required.
- Ask AI is rate-limited per user, and its system prompt is a coaching policy written to hold when a student pushes for finished text. See limitation 1 below for what it does not cover.
- `GET /api/readiness` checks the database and the replay worker and answers 503 when either is down. `/api/health` is liveness only. The image `HEALTHCHECK` and the deploy gates use `/api/readiness`.
- The large tables are indexed for the instructor queries (`server/db/schema.ts`).
- Instructor and coding pages load on demand, so students do not download them with the editor.

**Data handling**

- A data notice (`src/lib/dataNotice.ts`) says what is recorded, how it is used, who can see it and how long it is kept. It is shown before writing in the student editor and on the name screen of a non-blind quiz. Each acknowledgement is stored server-side, every session is stamped with the notice policy that applied, and the instructor report shows it. The notice records; it never blocks writing. Blind quizzes show no in-app notice by design, so their disclosure rests on the protocol they are run under.
- Staff can delete one attempt or every attempt on an assignment. The server enforces it, refuses attempts still being written, removes orphaned anonymous identities and writes an audit record (`data_deletions`).
- Instructors can export the record. Cohort statistics count one latest submitted attempt per student.

## Open items

Not done yet, most important first. Settle items 1 and 2 before real students use an install.

1. **Consent wording and retention period.** The data notice above is in place, but the institution's exact consent wording is not settled (it may need a dated per-course consent record beyond the notice), nor is whether an automatic retention period applies. Today data is kept until staff delete it. This needs the institution's input and applies to coding assignments as much as to writing.
2. **Backups and a restore drill.** The deployment files in this repository set up no backups. Use managed PostgreSQL with automated daily backups and test a restore before relying on it.
3. **Offline queue on slow links.** Each upload has a 15 s timeout and retries every 2 s without backoff. Batches are capped at 500 events and 3.5 MB, which needs about 1.9 Mbit/s to finish in time. A single ordinary event between 2 and 16 MiB (a large paste, or an image event the server trims) is sent whole; on a slower uplink it times out on every try and holds the queue, and Submit cannot finish draining until the link improves. This has not been measured on a real slow link. Rows set aside by the recorder stay in that browser's IndexedDB with no in-app way to export them.
4. **LTI 1.3 go-live.** It needs a Canvas Developer Key, and its route still trusts the course id in its custom claim, so it must get the same course check as LTI 1.1 before it is switched on. Going live would give the official roster without the REST token, and gradebook write-back.
5. **LMS coverage.** No grade or submission passback (LTI Outcomes or AGS) and no roster sync (NRPS). A TA removed from a course keeps read access until `MEMBERSHIP_TTL_DAYS` passes without a launch. Only Canvas has been used for real; other LMSes only through a signed test launch. The `lti_context_id` lookup has run only against a stubbed Canvas.
6. **Submit retries.** There is no idempotency key. A submit retried after a lost response gets the 409 for an already submitted attempt instead of the original success. Nothing is written twice, and report measures recompute on the first instructor view.
7. **Student export.** Instructors can export; a student cannot yet download their own record.
8. **Load testing.** The indexes exist, but the instructor queries have not been load-tested at classroom scale on production infrastructure.
9. **Bundle size.** The instructor and coding pages are already split out. Further splitting of the student editor's own bundle, for a faster first load, is still open.
10. **Schema-version stamp on events**, so a future editor change is rejected and logged instead of silently breaking step replay.
11. **Per-paragraph measures.** Which per-paragraph columns are most useful to show in the report is worth revisiting.

## Open questions

1. **LTI 1.3 Developer Key.** Created through the Canvas admin API, or by a Canvas administrator following the runbook? Neither has been done; the default is that an administrator creates it.
2. **Consent and retention.** What exact consent text does the institution require, how long may keystroke and process data be kept, and who counts as authorized course staff that may view a session (TAs, graders)?
3. **Figures.** Images are accepted as figures. If an assignment type ever needs to require or forbid them, that is an instructor rule to add, not an engine change.

## Coding assignments: what has and has not been checked

The coding feature (workspace `ide/`, runner `runner/`, `server/routes/code.ts`, the Canvas hand-off, the roster and record pages) has not been through the review that writing and quizzes had. It has had the following instead.

**Checked**

- Several rounds of independent code review during development.
- Automated tests in CI: the coding server against PostgreSQL; the workspace, the runner and the record pages in real Chrome; and a student's whole path through a coding assignment against the real server and database, including a signed Canvas launch from a local stand-in.
- A setup review that built and ran it from a clean clone.
- A first-time walkthrough as instructor and student, including offline use, a second tab and phone widths.
- The Firefox and WebKit scripts, run by hand on a Mac through Playwright (see [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md#tests)).

**Not checked**

- A real Canvas course (only signed launches from a local stand-in).
- Safari itself, Windows, Chromebooks and iPads.
- Real classroom networks.
- Load. No load test exists for coding; the 80 to 100 student rehearsals were writing quizzes.
- The coding routes against the hardening list under "What is in place". Rate limits were added, but no review like the one for writing was run.
- Grade passback and an export of coding records, which do not exist.

**Data handling.** A coding data notice (`src/lib/code/dataNotice.ts`) is shown before an attempt starts, and each attempt is stamped with its version. Deleting coding data is built but off by default (`CODE_DELETION_ENABLED`). Open item 1 applies here too.

Operator guide: [docs/CODING_CLASS_GUIDE.md](docs/CODING_CLASS_GUIDE.md).

## Known security limitations

None of these is fixed. Read them before putting an install on a public address. This list comes from a read of the code and is not a security audit.

1. **Ask AI puts the student's draft into the system prompt.** At the `coach` level the browser sends the current draft with each question and the server places it, cut to a length limit, in the system message (`server/lib/askAiPrompt.ts`, called from `server/routes/chat.ts`). The text comes from the client and is not checked against the recorded document, so a student can put anything there, including text written to talk the model out of its coaching rules. The restricted levels do not include the draft.
2. **Per-address rate limits depend on a proxy in front.** The server sets `trust proxy` to 1 (`server/index.ts`), which is right behind exactly one reverse proxy. `docker-compose.prod.yml` publishes port 8080 directly; a client that reaches that port can send its own `X-Forwarded-For` and get a fresh rate-limit bucket on every request. Limits keyed on the signed-in user are not affected; the sign-in, guest-demo and other limits keyed on the address are. Put one proxy in front and do not expose the app port, or change the setting.
3. **The LTI 1.3 sign-in state is an unbounded in-memory map.** Each `GET /api/lti13/login` for a registered platform stores a state and nonce for five minutes (`server/routes/lti13.ts`). An entry is removed only when its launch arrives; abandoned ones are never cleared, and the route has no rate limit, so repeated requests grow memory until restart. It also means LTI 1.3 works on a single instance only. These routes are mounted only when `LTI13_ENABLED=1`.
4. **Development conveniences are on unless `NODE_ENV` is exactly `production`.** With any other value, or none, `/api/auth/dev-login` hands a student or instructor session to anyone who asks, LTI 1.1 launches signed with the published default key and secret are accepted, and a missing `COOKIE_SECRET` falls back to a fixed development value. The built server (`npm start`, the Docker image) sets `NODE_ENV` to `production` when it is unset or empty (`scripts/build-server.mjs`), so this applies to `npm run dev` and to a built server started with another explicit value such as `NODE_ENV=staging`. Never expose such a process to a network you do not control.
5. **Report rendering.** Text a student hid by colour (transparent, or white on white) is shown in the report as it was written, so it stays hidden there too. A remote image in pasted text is still fetched from its server when an instructor opens the report (see [docs/PROJECT_STATE.md](docs/PROJECT_STATE.md)).

## The unused AI-detector fields

DraftTrace does not include an AI detector. No code calls one, no API key for one is read, and the browser never sends a score.

The database still has columns for a detector result (`sessions.detection_score` and `detection_payload`, `events.detection_score`), and some report code would show a score if one were present (`src/lib/paragraphMetrics.ts`, `src/lib/chapters.ts`). Treat them as leftovers from an early design:

- The only way a value gets in is a hand-made request. `POST /api/sessions/:id/submit` accepts an optional `detection` object from the session's owner, checks its shape and stores it as sent.
- Nothing writes `events.detection_score`.
- `events.detection_payload` is in use for something else: recorder metadata about the event, for example the flag that a blur came from the page unloading (see the comment above `storedEventMeta` in `server/routes/sessions.ts`). Values there do not mean a detector ran.
