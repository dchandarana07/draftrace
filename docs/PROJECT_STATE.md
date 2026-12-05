# DraftTrace: project state

What exists in this repository, how the pieces fit together, and what is still open. The [README](../README.md) introduces the project and gets it running; [docs/DEVELOPMENT.md](DEVELOPMENT.md) covers local development and the test matrix. This page is the overview between the two, and it holds the current list of open items.

The project site is <https://draftrace.com>, and <https://demo.draftrace.com> has a finished instructor report you can click through.

## What exists

DraftTrace is a working web application: a student side that records how work is produced, an instructor side that turns the record into a readable report, and a server that stores and checks it. It records; it does not decide whether anyone cheated, and its own pages say what each record cannot tell.

There are three kinds of student work, each with its own way in.

- **Writing assignments** (`/?assignment=<id>`, the editor at `/write`). These come from an LMS launch (Canvas, LTI 1.1): each Canvas assignment that points at the tool becomes a DraftTrace assignment on its first launch, so there is no "new writing assignment" button. The editor records each change, pastes and their sources, and the optional Ask AI assistant.
- **Timed quizzes** (`/q/<token>`). An instructor makes one with "New quiz" on `/instructor` and shares the link. Questions are locked, there is a countdown, and the server seals attempts that are left unfinished.
- **Coding assignments** (`/c/<token>`). A browser code editor and a sandboxed runner in the student's own browser, for Python, JavaScript and TypeScript. An instructor makes one with "New coding assignment", or launches it from Canvas through a second tool installation. [docs/CODING_CLASS_GUIDE.md](CODING_CLASS_GUIDE.md) is the guide to running a class with them.

For writing and quizzes the instructor gets a report per submission (composition by origin, the text labelled character by character, a replay, and writing-process measures) and can export the data. For coding the instructor gets a roster and a record of each attempt.

Instructors sign in through Canvas, or with a sign-in code issued by the site administrator, who signs in with `ADMIN_LOGIN_TOKEN`.

## How the pieces fit

| Path | What |
|---|---|
| `src/` | The React app: the student editor and recorder (`src/editor/`, `src/hooks/`), quiz and instructor pages (`src/pages/`, `src/components/`), analysis and replay (`src/lib/`), the coding record pages (`src/code/`, `src/pages/code/`) and the coding recorder protocol (`src/lib/code/`) |
| `ide/` | The coding workspace, a separate package with its own build |
| `runner/` | The sandboxed code runner, also a separate package (Pyodide for Python) |
| `server/` | The Express API: routes (`server/routes/`), access control and limits (`server/middleware/`, `server/lib/`) and the database schema (`server/db/`) |
| `drizzle/` | SQL migrations, applied on every server start |
| `test/` | vitest suites (unit, PostgreSQL, real Chrome) and the coding browser scripts; `ide/test/` and `runner/test/` hold the workspace and runner suites |
| `scripts/` | Build helpers, `scripts/test-all.mjs`, production-mode rehearsals (`scripts/audit/`), simulators and load tools (`scripts/sim/`, `scripts/stress/`) and research evaluations |
| `benchmark/` | Benchmark recipes and results |

Everything ships as one container: the API, the LTI launch endpoints, the built app, the coding workspace and the runner. The repository includes the `Dockerfile`, `docker-compose.prod.yml` (the app with its own PostgreSQL) and `render.yaml`, an early Render blueprint that CI does not exercise and that is a starting point only ([RENDER_DEPLOY.md](../RENDER_DEPLOY.md)). [DEPLOY.md](../DEPLOY.md) describes running the container and its settings.

## How it is tested

The unit suites run with `npm test`. One more command, `npm run test:all`, adds the PostgreSQL suites and the suites that drive the editor, quiz, instructor pages, coding workspace and runner in real Chrome. CI (`.github/workflows/ci.yml`) runs all of that on every pull request and on pushes to `main`, together with the full build and a build and start of the production Docker image. The coding path also has Firefox and WebKit scripts, which have passed in both and are run by hand. [docs/DEVELOPMENT.md](DEVELOPMENT.md#tests) has the full matrix.

[PRODUCTION_READINESS.md](../PRODUCTION_READINESS.md) is the review to read before putting student data in a deployment. It says what was and was not checked, including for coding assignments.

## Open items

Known and not yet done.

**Across the app**

- A quiz cannot be edited after it is created; a typo means a new quiz and a new link. Coding assignments can be edited.
- A second tab on the same work is handled in two ways: writing and quizzes block the new tab, coding stops the old one.
- Two devices on one writing attempt are not arbitrated; this needs a writer lease on the server.
- Writing students cannot view their own record after submitting; coding students can.
- People who come from Canvas have no sign-out on the writing and instructor pages; coding students have "Sign out of this browser".
- Dark mode is uneven: some pages follow the system setting, the writing editor's own toggle is remembered and affects other pages, and there is no toggle at phone width.
- Report analysis runs on the page's main thread, so some report views are slow for long sessions.
- Reports show text that a student hid by colour (transparent, or white on white) as it was written, and a remote image in pasted text still loads when an instructor opens the report.
- After one particular undo sequence, a pasted or Ask AI word can come back labelled as typed. The cases are pinned as expected failures in `test/provenanceRestoreUnit.test.ts`.

**Coding assignments** (details in [docs/CODING_CLASS_GUIDE.md](CODING_CLASS_GUIDE.md))

- Not yet verified: a real Canvas course (a local stand-in was used), Safari itself, Windows, Chromebooks, iPads, and Chinese or Japanese input methods. There is no load test.
- Code cannot run in Safari; the workspace says so before the student starts, and they can still write and submit.
- Limits of the record: a private window or a new name gives a new identity on a link, an automatic typing program looks like typing, dictated text is labelled unknown, and a cut carried across a reload shows as pasted from outside.
- A modified client can gain the few seconds between a submit reaching the server and the server's first read of it. Events are still judged by when they reached the server.
- After a submit request times out, choosing "Keep working" with nothing typed since can still be sealed by that earlier submit.
- Attempts left open are sealed about 17 minutes after their limit.
- One server process only: hand-off tickets, submit ordering and other state are held in memory.
- LTI 1.3 is off by default. Coding launches are routed there too but have had no end-to-end test.
- No grade passback and no export of coding records.
- Coding-data deletion is built but off by default (`CODE_DELETION_ENABLED`).

**Deployment**

- The institution's consent wording and any retention period are not settled and need the institution's input ([PRODUCTION_READINESS.md](../PRODUCTION_READINESS.md)).
- Some server log lines are plain text rather than JSON ([DEPLOY.md](../DEPLOY.md), `LOG_LEVEL`).

**Tests and code hygiene**

- The Firefox and WebKit scripts are not in CI ([docs/DEVELOPMENT.md](DEVELOPMENT.md#tests)).
- `test/` and `scripts/` are not type-checked. Checking them with the server's compiler settings reports type errors in both, a dozen in `scripts/` and more in `test/`.
- Chrome in CI is whatever is current on the day (printed in the log, not pinned), and the image job downloads the Pyodide packages on every run.
- Some tests assert wall-clock speed (for example under 500 ms) and can fail on a slow machine. One browser suite uses the fixed port 5534.
- One PostgreSQL suite (`test/dataControlsDb.test.ts`) creates a database of its own beside the one you name and leaves it behind.
- Some names carry no meaning for a newcomer: the test files named `b5*`, and the migrations `0020_batch2` and `0021_batch3`.
- `/ide/` without an attempt still serves a sample workspace in production (`ide/src/main.ts`). `code-preview.html` and `code-form-preview.html`, fixture pages for tests, sit at the repository root.
- `ide/` has a second capture and replay path that only its own tests use.
