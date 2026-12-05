# DraftTrace

DraftTrace is a web application that records how a piece of student work is produced, so that an instructor can see how it came together and not only the result. It covers writing assignments opened from an LMS (Canvas, LTI), timed quizzes on a link, and coding assignments in a browser code editor. From the recorded edit log it reconstructs, for every character of the final text, how that character entered the document (typed in the editor, inserted from the built-in Ask AI assistant, pasted with a named source, or pasted without one), and gives instructors that attribution, a replay, descriptive process measures and exports. It is a React/TypeScript application with an Express API and PostgreSQL. It records and attributes; it does not detect AI-written text and does not decide authorship or misconduct, and its experimental typing-rhythm indicators are advisory only.

This repository accompanies the paper:

> Divyansh Chandarana, Sandipan De and Vivek Gupta. *DraftTrace: A Multi-View Analytics Environment for AI-Integrated Writing.* arXiv:2609.36544, 2026. <https://arxiv.org/abs/2609.36544>

```bibtex
@misc{chandarana2026drafttrace,
  title         = {DraftTrace: A Multi-View Analytics Environment for AI-Integrated Writing},
  author        = {Chandarana, Divyansh and De, Sandipan and Gupta, Vivek},
  year          = {2026},
  eprint        = {2609.36544},
  archivePrefix = {arXiv},
  primaryClass  = {cs.CL},
  url           = {https://arxiv.org/abs/2609.36544}
}
```

- Project site: <https://draftrace.com>
- Public example: <https://demo.draftrace.com> (a finished, read-only example of the instructor report)

The code has continued to change since the paper was submitted in September 2026; coding assignments, for example, were added in November 2026.

## Status and limitations

This is research software from a project at Arizona State University. It was used in a classroom pilot in 2026; it is not a hardened product.

- [PRODUCTION_READINESS.md](PRODUCTION_READINESS.md) is the readiness review: what was and was not checked, and the known limitations. Read it before putting student data in a deployment.
- [docs/PROJECT_STATE.md](docs/PROJECT_STATE.md) lists what exists and the open items, as of November 2026.
- The attribution describes the recording, not the writer. Text typed from another screen is recorded as typed. Client timestamps and source labels are untrusted observations.
- The typing-rhythm indicators are experimental, were calibrated on limited data, abstain often and can be wrong in both directions. They are not evidence of misconduct.
- The benchmark results are on synthetic sessions and are consistency checks, not accuracy estimates. The agreement study in `benchmark/kappa/` used LLM agents as adjudicators, not people, and they were given the generator's own list of pasted and inserted texts (see [Benchmark](#benchmark)).
- The instructor report shows a review band (`src/lib/verdict.ts`; the internal names run from `fully_human` to `copied`). It is a triage label computed from the share of uncited pasted text against thresholds that are heuristic and uncalibrated. It is advisory and not a finding about a student.
- No student writing and no row-level classroom records are in this repository. Counts from the 2026 classroom pilot (81 recordings) do appear, in `benchmark/detector-eval.md` and in a few code comments. Most are totals over the cohort, but some cells count a single recording (for example 1 of 73), so "aggregate" does not mean every figure covers many students. Those recordings were also used while the typing indicators were being developed; they are not a held-out test set.
- Nothing in this repository detects AI-written text. The database and some report code still carry fields for an AI-detector score from an early design; nothing fills them (see "The unused AI-detector fields" in [PRODUCTION_READINESS.md](PRODUCTION_READINESS.md)).
- Known security limitations are listed in [PRODUCTION_READINESS.md](PRODUCTION_READINESS.md#known-security-limitations).

## Repository layout

| Path | What |
|---|---|
| `src/` | The React app: the writing editor and recorder (`src/editor/`, `src/hooks/`), replay, provenance and process measures (`src/lib/`), student, quiz and instructor pages (`src/pages/`, `src/components/`), and the coding record pages and recorder protocol (`src/code/`, `src/lib/code/`, `src/pages/code/`) |
| `server/` | The Express API: routes (`server/routes/`), access control and limits (`server/middleware/`), the reconstruction worker, exports and queues (`server/lib/`), the database schema (`server/db/`) |
| `drizzle/` | SQL migrations |
| `ide/`, `runner/` | The coding workspace and the sandboxed in-browser code runner (Python through Pyodide, JavaScript, TypeScript). Separate packages, built by `npm run build:code` |
| `test/` | vitest suites (unit, PostgreSQL, real Chrome) and browser scripts; `ide/test/` and `runner/test/` hold the workspace and runner suites |
| `scripts/` | Build helpers, `scripts/test-all.mjs`, the benchmark and load harnesses (`scripts/stress/`), typing simulators (`scripts/sim/`), evaluations (`scripts/eval/`, `scripts/audit/`, `scripts/research/`) |
| `benchmark/` | Benchmark recipes, results and reports |
| `docs/` | The project state and a guide to running a class with coding assignments |

Deploying the container (environment variables, health checks, why it runs as one instance): [DEPLOY.md](DEPLOY.md). LTI 1.3, which is off by default: [LTI13_RUNBOOK.md](LTI13_RUNBOOK.md). Running a class with coding assignments: [docs/CODING_CLASS_GUIDE.md](docs/CODING_CLASS_GUIDE.md).

## Quickstart

Requirements: Node.js 24 (`.nvmrc`; `package.json` asks for 24 or later) and PostgreSQL 16. Google Chrome is needed only for the browser test suites. Clone the repository and install the locked dependencies:

```sh
git clone https://github.com/dchandarana07/draftrace.git
cd draftrace
npm ci
cp .env.example .env
```

Set `DATABASE_URL` to a development database. `COOKIE_SECRET` is optional in development: left commented out (or empty), the server warns and uses a built-in development secret. The example database URL uses port 5433. With Docker available, one way to create that database is:

```sh
docker run -d --name drafttrace-dev-db -e POSTGRES_USER=asuwriter -e POSTGRES_PASSWORD=devpass -e POSTGRES_DB=asu_writer -p 127.0.0.1:5433:5432 postgres:16
```

A new PostgreSQL container takes a few seconds before it accepts connections. Wait until `docker exec drafttrace-dev-db pg_isready -U asuwriter` reports that it is accepting connections (or, with your own PostgreSQL, until you can connect), then:

```sh
npm run db:migrate
npm run build:code
npm run dev
```

`npm run build:code` builds the coding workspace (`ide/`) and its sandboxed runner (`runner/`). The API server serves them at `/ide/` and `/code-runner/`, and Vite proxies both. Run it once, and again after changing `ide/` or `runner/`. It needs network access the first time: the runner downloads Pyodide package wheels from the Pyodide CDN. Without it the server logs a `code_bundle_missing` warning at start and coding assignments do not open. Writing and quizzes work without it.

The web application is at `http://localhost:5173`; the API runs on port 3001.

To sign in during development, open `http://localhost:5173/api/auth/dev-login?handle=NAME&role=instructor&redirect=/instructor` (or `role=student&redirect=/` for a student). It creates the account if needed. The name chip in the page header then switches that account between student and instructor. Dev sign-in exists only when `NODE_ENV` is not `production`, as under `npm run dev`; the built server (`npm start`, the Docker image) runs in production mode and answers 404. The chip does not switch accounts from an LMS launch or a sign-in code. Production uses signed sessions, instructor codes or configured LMS launches. Without `DEMO_SESSION_ID`, the demo's finished example is not available locally. Ask AI requires a configured provider; an API key is not needed to test editing, attribution or replay. Do not use production credentials or a production database for tests.

### A writing assignment on your machine

Writing assignments exist only once an LMS launches them: there is no "new writing assignment" button (quizzes and coding assignments have one on `/instructor`). Locally, `scripts/lti-sim.mts` signs an LTI 1.1 launch the way Canvas would, with the development key and secret the server accepts outside production. The function below turns its output into a page that posts the launch from your browser. With `npm run dev` running, in Chrome (the launch's cookie is marked `Secure`, which Chrome accepts on `http://localhost`; other browsers were not tried). If your `.env` sets `LTI_CONSUMER_KEY` and `LTI_SHARED_SECRET`, use those values below instead of the development ones:

```sh
launch() {  # $1: the launch's fields as JSON, $2: the page to write
  LTI_CONSUMER_KEY=asu-writer-dev LTI_SHARED_SECRET=asu-writer-dev-secret \
  LTI_LAUNCH_URL=http://localhost:3001/api/lti/launch \
  npx tsx scripts/lti-sim.mts "$1" | node -e '
    let d = ""; process.stdin.on("data", (c) => (d += c)).on("end", () => {
      const { params } = JSON.parse(d)
      const q = (s) => String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;")
      console.log(`<form method="post" action="${process.argv[1]}">` +
        Object.entries(params).map(([k, v]) => `<input type="hidden" name="${q(k)}" value="${q(v)}">`).join("") +
        "</form><script>document.forms[0].submit()</script>")
    })' http://localhost:5173/api/lti/launch > "$2"
}
launch '{"user_id":"teacher-1","roles":"Instructor","lis_person_name_full":"Test Teacher","resource_link_id":"essay-1","custom_canvas_assignment_id":"101"}' teacher.html
launch '{"user_id":"student-1","roles":"Learner","lis_person_name_full":"Test Student","resource_link_id":"essay-1","custom_canvas_assignment_id":"101"}' student.html
```

Open `teacher.html` in Chrome within ten minutes (a launch's timestamp is checked, and each one works once): it creates the assignment and lands on its submissions page. Open `student.html` in another Chrome profile or a private window: it opens the writing editor on that assignment. The signature is checked against the API's own address (port 3001) because Vite forwards `/api` to it with that host name. Keep `custom_canvas_assignment_id`: `scripts/lti-sim.mts` adds Canvas course fields, and a Canvas launch without an assignment id goes to the dashboard instead of an assignment. Use a new `resource_link_id` and assignment id for another assignment.

## Workflows

- `/write`: writing editor, autosave, source disclosure, recorded changes and submission.
- `/q/:token`: timed classroom quiz, locked questions, offline recovery and submitted-answer download.
- `/instructor`: assignments, submission reports, source evidence, replay and exports.
- `/c/:token`: a coding assignment. The student opens the workspace (`/ide/`), edits and runs code in a sandboxed runner frame (`/code-runner/`: Python, JavaScript or TypeScript, run in the browser), and submits. Edits, runs and the submission are recorded on the server. A student who opens it from Canvas goes through a hand-off page that opens the workspace in a tab of its own.
- `/instructor/code/:id`: a coding assignment's roster, and each attempt's report: how the code got there, the runs and the submitted files. Instructors create one with "New coding assignment" on `/instructor`, or turn an unstarted Canvas assignment into one.

Where the public demo is on (`DEMO_ENABLED`, see [DEPLOY.md](DEPLOY.md)), visitors can use the student editor and view a prepared instructor example. They cannot run instructor analysis on arbitrary personal input; when the deployment sets `DEMO_CONTACT_EMAIL`, the demo shows a contact link for that workflow, and otherwise none.

## Tests

```sh
npm test -- --maxWorkers=2
npm run build
```

`npm test` runs the unit suites and **skips** every suite that needs PostgreSQL or Chrome, so a green run alone is not complete verification. Everything that is automated runs with one command:

```sh
npm ci && npm run build
TEST_PG_URL=postgres://USER:PASSWORD@127.0.0.1:PORT npm run test:all
```

`scripts/test-all.mjs` (read its header) creates the databases it needs on that server when they are missing, runs the five steps below, keeps going when one fails, and lists the failures at the end. It needs PostgreSQL on loopback with a user that may create databases, Google Chrome, and fresh builds (`npm run build`; the workspace, runner and end-to-end steps test the built bundles). A full run takes about ten minutes.

| Suite | How it runs | Needs | Database |
|---|---|---|---|
| Unit tests (`test/*.test.ts`) | `npm test` | nothing | none |
| Access and AI (`test/accessAiDatabase.test.ts`) | `npm test` with `DRAFTTRACE_ACCESS_TEST_URL` | PostgreSQL | `drafttrace_access_test`, schema reset each run |
| Server integrity (`test/serverIntegrity.test.ts`) | `npm test` with `DRAFTTRACE_INTEGRITY_TEST_URL` | PostgreSQL | `drafttrace_integrity_test`, schema reset |
| Data notice and deletion (`test/dataControlsDb.test.ts`) | `npm test` with either of the two above | PostgreSQL | creates `drafttrace_data_controls_test` beside it and leaves it there |
| Coding server, six suites (`test/codeServer.test.ts`, `codeSubmitTiming`, `codeWarmQueue`, `codeSubmitLateCopies`, `codeDataControls`, `codeLaunch`) | `npm test` with `DRAFTTRACE_CODE_TEST_URL` | PostgreSQL | `drafttrace_code_test` (schema reset); the other five each create a database of their own beside it for the run (named after the suite and the process id, for example `drafttrace_code_launch_test_12345`) and drop it at the end (`test/helpers/ownTestDb.ts`) |
| Snapshot storage (`test/b5B1Snapshots.test.ts`) | `npm test` with `DRAFTTRACE_B5B1_TEST_URL` | PostgreSQL | `drafttrace_b5b1_test`, schema reset |
| Editor, quiz and instructor pages in real Chrome (`test/*Browser.test.ts`) | `npm test` with `DRAFTTRACE_BROWSER_TESTS=1` | Chrome | none; one suite uses the fixed port 5534 |
| Coding workspace (`ide/test/ide.browser.mjs`) | `npm --prefix ide run build:test`, then `npm --prefix ide run test:only` | Chrome, `ide/dist` | none |
| Code runner (`runner/test/browser.test.mjs`) | `node test/browser.test.mjs` in `runner/` | Chrome, `runner/dist` | none |
| Coding record pages (`test/code-record-browser.mjs`) | against a Vite dev server: `BROWSER=none npx vite --host 127.0.0.1 --port 5199 --strictPort`, then `node scripts/warm-page.mjs 'http://127.0.0.1:5199/code-preview.html?v=pastes'` (a cold Vite start is slower than the test allows) and `CODE_RECORD_BASE=http://127.0.0.1:5199 node test/code-record-browser.mjs` | Chrome | none |
| A student's whole coding path (`test/code-workspace-browser.mjs`) | starts its own server on port 3108; set `CODE_E2E_DATABASE_URL` to a migrated database, otherwise it uses `DATABASE_URL` from `.env` (your development database) | Chrome, all three builds | `drafttrace_code_e2e` under `test:all`; adds an assignment and an attempt each run |

Every database URL must point at loopback and name the database exactly as above; the suites refuse anything else, and they reset or fill what they are given, so never point them at real data. `test:all` never drops a database, and the suites drop only the per-run databases they made themselves. What is left afterwards (the five named databases above, `drafttrace_code_e2e`, `drafttrace_data_controls_test`, and a per-run database whose suite was interrupted) is yours to drop when you no longer need it.

CI (`.github/workflows/ci.yml`) runs all of the above on every pull request and on pushes to `main`, plus the full build, the runner typecheck and the production Docker image. It provisions three PostgreSQL services (one per job) and the databases on them.

**Not in CI, run by hand:**

- Firefox and WebKit (the engine of Safari): `test/code-workspace-cross-browser.mjs` (a student's coding path in each browser; needs the three builds and `CODE_E2E_DATABASE_URL` as above) and `ide/test/capture.cross-browser.mjs` (the workspace's labels in each browser; run from `ide/` with `../node_modules/.bin/tsx test/capture.cross-browser.mjs` after `npm run build:test`). Choose browsers with `XB_BROWSERS=chromium,firefox,webkit`. The repository's Playwright (`playwright-core` 1.61.1) drives its own builds of Firefox and WebKit, installed with `npx playwright-core install firefox webkit` (not run for this README; they were already installed). On macOS 27 its Firefox build does not start; `PLAYWRIGHT_CORE=/path/to/playwright-core/index.mjs` points the scripts at a newer copy, and `playwright-core` 1.65.1 with its own Firefox build starts there. On November 25, 2026, on a Mac, both scripts passed in Chrome, Firefox (driven by `playwright-core` 1.65.1) and WebKit. A browser that cannot start is reported as "NOT RUN" while the others run.
- The production-mode browser rehearsals in `scripts/audit/browser-main.ts` and `scripts/audit/browser-recovery.mjs` target fixed, isolated local endpoints and cover document switching, writer handover, offline submission, draining acknowledgements and sealed-answer recovery. Read their endpoint requirements before running.
- Type checks of `test/` and `scripts/`: neither is type-checked anywhere today, and both have type errors (see [docs/PROJECT_STATE.md](docs/PROJECT_STATE.md)).

## Benchmark

`benchmark/` holds the inputs and outputs of the evaluations. There is no student writing in it. The essays are synthetic, and the only classroom figures are counts (see the note on those under [Status and limitations](#status-and-limitations)).

- **Reconstruction benchmark.** `npx tsx scripts/stress/run.ts` builds 242 synthetic sessions (200 procedural, 12 adversarial and edge cases, and the 30 LLM-authored recipes in `benchmark/recipes/`), runs each through the provenance engine and compares the result with the composition the generator put in. It needs no database and rewrites `benchmark/metrics.md`, `benchmark/labels.jsonl` and `benchmark/results.jsonl`. The generator and the engine consume the same ProseMirror step log, so agreement here shows that the engine reconstructs what was recorded. The expected review band is derived from the generator's composition with the same thresholds the engine uses, so the review-band row in `benchmark/metrics.md` is a consistency check too. None of this is an accuracy estimate on real writing.
- **End to end.** With the development server running (`npm run dev`), `npx tsx scripts/stress/e2e-live.ts 25` replays the same recipes through the HTTP API and the database and checks that nothing is lost on the way; see `benchmark/e2e/README.md`.
- **Agreement study.** `benchmark/kappa/` compares the engine's per-character labels on the 30 LLM-authored essays with labels from LLM-agent adjudicators, not people. Each adjudicator was handed the generator's own list of pasted and inserted texts with their categories and had only to find them in the final text; a plain substring search does that with complete agreement. It is a check that labels land on the right characters, not an independent ground truth; `benchmark/kappa/README.md` says what it does and does not show. `python3 benchmark/kappa/score.py benchmark/kappa/adjudications.json` recomputes the reported figures from the committed files.
- **Typing indicators.** `benchmark/detector-eval.md` is a generated report of the experimental typing-rhythm indicators on recorded and synthetic cohorts. It cannot be regenerated from this repository alone: its inputs are a local copy of the KUPA-KEYS dataset (CC BY-NC-SA 4.0, not redistributed) and private recordings that are not published. The report contains aggregate counts only.

The script that asked a language model to author the 30 recipes in `benchmark/recipes/` is not in this repository; the recipes themselves are. The "pasted" passages in those recipes were written by the model to look like web or paper text, and some follow public pages closely: the first uncited passage of `benchmark/recipes/llm-likely_copied-4.json` opens with a sentence that is almost word for word from the Grantham Research Institute (LSE) explainer "What is a carbon price and why do we need one?" (2019). The other recipes were not checked against the web one by one.

**Invented names.** The student names in the coding fixtures (`src/code/fixtures/attempts.ts`), the demo personas, and the names and essays that `scripts/stress/make-demo-student.ts` and the simulators create are made up for testing and demonstration.

**Simulators.** `scripts/sim/` holds synthetic typists (ports of three open-source typing simulators, credited in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)) used to test DraftTrace's own typing-rhythm indicators, and `scripts/stress/` holds load and end-to-end harnesses. The ones that talk to a server refuse any address that is not loopback unless `DRAFTTRACE_SIM_ALLOW_REMOTE=1` is set, and then require https (`scripts/sim/targetGuard.ts`). Run them only against a deployment you operate.

## Notes on the design

The server receives batched document transactions, not physical key presses and releases. Client timestamps and source labels are untrusted observations. Cross-device writer leases and stronger causal recording and snapshot boundaries remain architectural work; a new indicator does not change those guarantees.

Never use production credentials or a production database for tests: the PostgreSQL suites reset the databases they are given.

## License

DraftTrace is released under the MIT License; see [LICENSE](LICENSE). Third-party dependencies keep their own licenses, a few of which are not MIT (LGPL, MPL): see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md), which also notes the KUPA-KEYS dataset used to calibrate the typing indicators (CC BY-NC-SA 4.0; not redistributed here).
