# Developing DraftTrace

The [README](../README.md) covers setup in a few commands. This page holds the detail behind it: local sign-in, launching a writing assignment without an LMS, the full test matrix, and notes on the benchmark.

## Local setup notes

`npm run build:code` builds the coding workspace (`ide/`) and its sandboxed runner (`runner/`). The API server serves them at `/ide/` and `/code-runner/`, and Vite proxies both. Run it once, and again after changing `ide/` or `runner/`. It needs network access the first time: the runner downloads Pyodide package wheels from the Pyodide CDN. Without it the server logs a `code_bundle_missing` warning at start and coding assignments do not open. Writing and quizzes work without it.


To sign in during development, open `http://localhost:5173/api/auth/dev-login?handle=NAME&role=instructor&redirect=/instructor` (or `role=student&redirect=/` for a student). It creates the account if needed. The name chip in the page header then switches that account between student and instructor. Dev sign-in exists only when `NODE_ENV` is not `production`, as under `npm run dev`; the built server (`npm start`, the Docker image) runs in production mode and answers 404. The chip does not switch accounts from an LMS launch or a sign-in code. Production uses signed sessions, instructor codes or configured LMS launches. Without `DEMO_SESSION_ID`, the demo's finished example is not available locally. Ask AI requires a configured provider; an API key is not needed to test editing, attribution or replay. Do not use production credentials or a production database for tests.


## A writing assignment on your machine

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


## Tests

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

- Firefox and WebKit (the engine of Safari): `test/code-workspace-cross-browser.mjs` (a student's coding path in each browser; needs the three builds and `CODE_E2E_DATABASE_URL` as above) and `ide/test/capture.cross-browser.mjs` (the workspace's labels in each browser; run from `ide/` with `../node_modules/.bin/tsx test/capture.cross-browser.mjs` after `npm run build:test`). Choose browsers with `XB_BROWSERS=chromium,firefox,webkit`. The repository's Playwright (`playwright-core` 1.61.1) drives its own builds of Firefox and WebKit, installed with `npx playwright-core install firefox webkit`. On macOS 27 its Firefox build does not start; `PLAYWRIGHT_CORE=/path/to/playwright-core/index.mjs` points the scripts at a newer copy, and `playwright-core` 1.65.1 with its own Firefox build starts there. Both scripts have passed in Chrome, Firefox and WebKit. A browser that cannot start is reported as "NOT RUN" while the others run.
- The production-mode browser rehearsals in `scripts/audit/browser-main.ts` and `scripts/audit/browser-recovery.mjs` target fixed, isolated local endpoints and cover document switching, writer handover, offline submission, draining acknowledgements and sealed-answer recovery. Read their endpoint requirements before running.
- Type checks of `test/` and `scripts/`: neither is type-checked yet, and both have type errors (see [docs/PROJECT_STATE.md](PROJECT_STATE.md)).


## Benchmark notes

`benchmark/` holds the inputs and outputs of the evaluations. There is no student writing in it. The essays are synthetic, and the only classroom figures are counts.

- **Reconstruction benchmark.** `npx tsx scripts/stress/run.ts` builds 242 synthetic sessions (200 procedural, 12 adversarial and edge cases, and the 30 LLM-authored recipes in `benchmark/recipes/`), runs each through the provenance engine and compares the result with the composition the generator put in. It needs no database and rewrites `benchmark/metrics.md`, `benchmark/labels.jsonl` and `benchmark/results.jsonl`. The generator and the engine consume the same ProseMirror step log, so agreement here shows that the engine reconstructs what was recorded. The expected review band is derived from the generator's composition with the same thresholds the engine uses, so the review-band row in `benchmark/metrics.md` is a consistency check too. None of this is an accuracy estimate on real writing.
- **End to end.** With the development server running (`npm run dev`), `npx tsx scripts/stress/e2e-live.ts 25` replays the same recipes through the HTTP API and the database and checks that nothing is lost on the way; see `benchmark/e2e/README.md`.
- **Agreement study.** `benchmark/kappa/` compares the engine's per-character labels on the 30 LLM-authored essays with labels from LLM-agent adjudicators, not people. Each adjudicator was handed the generator's own list of pasted and inserted texts with their categories and had only to find them in the final text; a plain substring search does that with complete agreement. It is a check that labels land on the right characters, not an independent ground truth; `benchmark/kappa/README.md` says what it does and does not show. `python3 benchmark/kappa/score.py benchmark/kappa/adjudications.json` recomputes the reported figures from the committed files.
- **Typing indicators.** `benchmark/detector-eval.md` is a generated report of the experimental typing-rhythm indicators on recorded and synthetic cohorts. It cannot be regenerated from this repository alone: its inputs are a local copy of the KUPA-KEYS dataset (CC BY-NC-SA 4.0, not redistributed) and private recordings that are not published. The report contains aggregate counts only.

The script that asked a language model to author the 30 recipes in `benchmark/recipes/` is not in this repository; the recipes themselves are. The "pasted" passages in those recipes were written by the model to look like web or paper text, and some follow public pages closely: the first uncited passage of `benchmark/recipes/llm-likely_copied-4.json` opens with a sentence that is almost word for word from the Grantham Research Institute (LSE) explainer "What is a carbon price and why do we need one?" (2019). The other recipes were not checked against the web one by one.

**Invented names.** The student names in the coding fixtures (`src/code/fixtures/attempts.ts`), the demo personas, and the names and essays that `scripts/stress/make-demo-student.ts` and the simulators create are made up for testing and demonstration.

**Simulators.** `scripts/sim/` holds synthetic typists (ports of three open-source typing simulators, credited in [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)) used to test DraftTrace's own typing-rhythm indicators, and `scripts/stress/` holds load and end-to-end harnesses. The ones that talk to a server refuse any address that is not loopback unless `DRAFTTRACE_SIM_ALLOW_REMOTE=1` is set, and then require https (`scripts/sim/targetGuard.ts`). Run them only against a deployment you operate.
