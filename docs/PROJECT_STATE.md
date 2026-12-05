# DraftTrace: where the project stands

A dated statement of what exists and what is still open. Written November 22,
2026, and updated for the public release.

## What DraftTrace is

A web application that records how students produce their work, so an
instructor can see how a piece of work came together rather than only the
result. It records; it does not decide whether anyone cheated, and its own
pages say what each record cannot tell.

It has three kinds of student work:

- **Writing assignments** (`/?assignment=<id>`, the editor at `/write`). They
  come only from an LMS launch (Canvas, LTI 1.1): each Canvas assignment that
  points at the tool becomes a DraftTrace assignment on its first launch.
  There is no "new writing assignment" button. The editor records each change,
  pastes and their sources, and the optional Ask AI coach. The instructor sees
  a report per submission (composition by origin, replay, writing-process
  measures) and can export data.
- **Timed quizzes** (`/q/<token>`). An instructor makes one with "New quiz" on
  `/instructor` and shares the link. Questions are locked, there is a
  countdown, and unfinished attempts are sealed by the server.
- **Coding assignments** (`/c/<token>`, new in November 2026). A browser code
  editor (`ide/`) and a sandboxed runner in the student's browser (`runner/`)
  for Python, JavaScript and TypeScript, with a roster and a per-attempt record
  for instructors. Made with "New coding assignment", or from Canvas through a
  second tool installation. See
  [docs/CODING_CLASS_GUIDE.md](CODING_CLASS_GUIDE.md).

Instructors sign in through Canvas, or with a sign-in code issued by the site
administrator (who signs in with `ADMIN_LOGIN_TOKEN`).

## Where things live

| Path | What |
|---|---|
| `src/` | The React app: student editor (`src/editor/`, `src/hooks/`), quiz and instructor pages (`src/pages/`, `src/components/`), analysis and replay (`src/lib/`), coding record pages (`src/code/`, `src/pages/code/`) and the coding recorder protocol (`src/lib/code/`) |
| `ide/` | The coding workspace (its own package and build) |
| `runner/` | The sandboxed code runner (its own package and build; Pyodide for Python) |
| `server/` | The Express API: routes (`server/routes/`), access control and limits (`server/middleware/`, `server/lib/`), database schema (`server/db/`) |
| `drizzle/` | SQL migrations, applied on every server start |
| `test/` | vitest suites (unit, PostgreSQL, real Chrome) and the coding browser scripts; `ide/test/`, `runner/test/` hold the workspace and runner suites |
| `scripts/` | build helpers, `test-all.mjs`, audit rehearsals (`scripts/audit/`), simulations and load tools (`scripts/sim/`, `scripts/stress/`), research evaluations |
| `benchmark/` | Benchmark recipes, results and the agreement study (`benchmark/kappa/`) |
| `docs/` | This file and the coding class guide |

Setup, tests and architecture: [README.md](../README.md). Running the
container and its settings: [DEPLOY.md](../DEPLOY.md). Readiness review:
[PRODUCTION_READINESS.md](../PRODUCTION_READINESS.md).

## Branches

The repository has one branch, `main`. CI runs on pushes to `main` and on
every pull request (`.github/workflows/ci.yml`).

## What is deployed where (from the project's notes, not re-checked)

- **Nothing runs on AWS as of November 24, 2026.** The pilot host and the demo
  instance (one EC2 instance, live from August 30, 2026) were shut down that
  day: the instance and
  its disk, the backup bucket, the log group and the alarms no longer exist. The
  recorded data was copied off and checksum-verified first and is kept outside
  AWS and outside this repository. The scripts that operated that deployment
  are not part of this repository; what it contains for deployment is the
  `Dockerfile`, `docker-compose.prod.yml` and `render.yaml`
  ([DEPLOY.md](../DEPLOY.md)).
- The last documented deployment to that stack was September 22, 2026, to both
  the pilot host and the demo instance.
- The project's working notes (not part of this repository) record no
  deployment to it after that. According to them, the coding feature, the
  Canvas-on-AWS settings and the other October and November changes were never
  deployed to that stack. None of this was checked against the hosts while
  they ran.
- `render.yaml` ([RENDER_DEPLOY.md](../RENDER_DEPLOY.md)) dates from an early
  Render blueprint, is not exercised by CI, and is a starting point only.

## How it was checked in November 2026

- A setup review followed the README from a clean clone: install, build, the
  unit suites, the PostgreSQL and real-Chrome suites, the production server, the
  development server, and an upgrade from the previous migration.
- A first-time walkthrough used every page as an instructor and a student
  (writing through a local stand-in for Canvas, quizzes, coding), offline and
  online, on desktop and phone widths, and reported what a newcomer trips on.
  Some of its findings were fixed at the time; the ones known to remain
  are listed below.
- The coding feature went through several rounds of independent code review
  and real-Chrome tests; see
  [PRODUCTION_READINESS.md](../PRODUCTION_READINESS.md) for exactly what was and
  was not checked.

## Open items

Known and not done, as of November 22, 2026.

**Product (whole app)**

- A quiz cannot be edited after it is created; a typo means a new quiz and a new
  link. Coding assignments can be edited.
- A second tab on the same work is handled in opposite ways: writing and quizzes
  block the new tab, coding stops the old one.
- Dark mode is inconsistent: some pages follow the system setting, the writing
  editor's own toggle is remembered and affects other pages, and there is no
  toggle at phone width.
- People who come from Canvas have no sign-out on the writing and instructor
  pages; coding students have "Sign out of this browser".
- Writing students cannot view their own record after submitting; coding
  students can.
- Two devices on one writing attempt are not arbitrated (this needs a writer
  lease on the server).
- Report analysis runs on the page's main thread, so long sessions make some
  report views slow.
- Report rendering shows text hidden by colour (transparent, or white on white)
  as it was written, and a remote image in pasted text still loads when an
  instructor opens the report.
- 36 tests are marked as expected to fail on purpose: after a particular undo
  sequence a pasted or Ask AI word can come back labelled as typed.
- The public demo is off in a new install unless `DEMO_ENABLED=1` is set.

**Coding assignments** (details in [docs/CODING_CLASS_GUIDE.md](CODING_CLASS_GUIDE.md))

- Not verified: a real Canvas course (only a local stand-in), Safari, Windows,
  Chromebooks, iPads, Chinese or Japanese input methods. No load test exists.
- Code cannot run in Safari (the workspace warns first).
- A private window or a new name gives a new identity on a link; an automatic
  typing program looks like typing; dictated text is labelled unknown; a cut
  carried across a reload shows as pasted from outside.
- A modified client can gain the few seconds between a submit reaching the
  server and the server's first read of it; events are still judged by when
  they reached the server.
- After a submit request times out, choosing "Keep working" with nothing typed
  since can still be sealed by that earlier submit.
- Attempts left open are sealed about 17 minutes after their limit.
- One server process only (hand-off tickets, submit ordering and other state
  are in memory).
- LTI 1.3 is off by default; coding launches are routed there too but have had
  no end-to-end test.
- No grade passback and no export of coding records.
- Coding-data deletion is built but off by default (`CODE_DELETION_ENABLED`).

**Operations, tests and code hygiene**

- Canvas on the pilot's AWS stack: the settings are documented
  ([DEPLOY.md](../DEPLOY.md#canvas-and-lti-variables)) but were never used with
  a real Canvas there.
- The institution's consent wording and any retention period are still open
  ([PRODUCTION_READINESS.md](../PRODUCTION_READINESS.md), item 1).
- The Firefox and WebKit suites run by hand only (README, "Tests"). On November
  25, 2026 both passed in Chrome, Firefox and WebKit on a Mac. The repository's
  Playwright (1.61.1) cannot start its Firefox build on macOS 27, so Firefox was
  driven by `playwright-core` 1.65.1 (set with `PLAYWRIGHT_CORE`).
- `test/` and `scripts/` are not type-checked: a check of `test/` with the
  server's settings reports about 80 errors in 26 files, `scripts/` 12 in 5.
- Chrome in CI is whatever is current on the day (printed in the log, not
  pinned); the image job downloads the Pyodide packages on every run (caching
  them needs a Dockerfile change).
- Some tests assert wall-clock speed (for example under 500 ms) and can fail on
  a slow machine; one browser suite uses the fixed port 5534.
- Names that only make sense to the people who wrote them: 36 test files named
  `b5*`, migrations `0020_batch2` and `0021_batch3`.
- `/ide/` without an attempt still serves a sample workspace in production
  (`ide/src/main.ts`), with stale comments; `code-preview.html` and
  `code-form-preview.html` (fixture pages for tests) sit at the repository root.
- `ide/` has a second capture and replay path that only its own tests use.
- Some server log lines are plain text rather than JSON (DEPLOY.md, `LOG_LEVEL`).
- One PostgreSQL suite (`test/dataControlsDb.test.ts`) creates a database of its
  own beside the one you name and leaves it behind (README, "Tests").
