# DraftTrace

**See how student work comes together, not only how it ends.**

DraftTrace records the process behind a piece of student work and turns it into evidence an instructor can read. For every character of a final submission it shows how that character got there: typed in the editor, inserted from the built-in AI assistant, pasted with a named source, or pasted without one. Instructors get that attribution alongside a full replay, process measures and exports.

It is built for classrooms where AI use is expected and allowed. DraftTrace does not guess whether text "sounds like AI". It shows what was recorded, so that sanctioned AI use is visible as exactly that, and the conversation between an instructor and a student starts from the record.

- **Project site:** <https://draftrace.com>
- **Live example:** <https://demo.draftrace.com> (a finished instructor report you can click through)
- **Paper:** <https://arxiv.org/abs/2609.36544>

## What it does

- **Writing assignments** that open from an LMS such as Canvas, with autosave, source disclosure on paste and a built-in Ask AI assistant.
- **Timed quizzes** on a shareable link, with locked questions and offline recovery.
- **Coding assignments** in a browser workspace that runs Python, JavaScript and TypeScript in a sandbox, with every edit and run recorded.
- **Instructor reports** with four views of each submission: its overall composition, the text colour-coded character by character, a replay of how the draft was built, and where its process sits against the class.
- **Exports** of the record for grading, review or research.

DraftTrace records and attributes. It does not detect AI-written text and does not decide authorship or misconduct; its typing-rhythm indicators are experimental and advisory.

## Quickstart

You need Node.js 24 and PostgreSQL 16.

```sh
git clone https://github.com/dchandarana07/draftrace.git
cd draftrace
npm ci
cp .env.example .env
```

Point `DATABASE_URL` in `.env` at a development database. If you have Docker, this starts one that matches the example file:

```sh
docker run -d --name drafttrace-dev-db -e POSTGRES_USER=asuwriter -e POSTGRES_PASSWORD=devpass -e POSTGRES_DB=asu_writer -p 127.0.0.1:5433:5432 postgres:16
```

Once the database accepts connections:

```sh
npm run db:migrate
npm run build:code
npm run dev
```

The app is at `http://localhost:5173` and the API on port 3001. `npm run build:code` builds the coding workspace and its runner; writing and quizzes work without it.

To sign in locally, open `http://localhost:5173/api/auth/dev-login?handle=NAME&role=instructor&redirect=/instructor` (or `role=student&redirect=/` for a student). The name chip in the header switches that account between the two roles. Dev sign-in exists only outside production.

[docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) has the rest: launching a writing assignment without an LMS, sign-in details, and the full test matrix.

## Where things are in the app

- `/write`: the writing editor, with autosave, source disclosure and submission.
- `/q/:token`: a timed classroom quiz.
- `/c/:token`: a coding assignment. The student edits and runs code in the browser workspace and submits.
- `/instructor`: assignments, submission reports, replay and exports.
- `/instructor/code/:id`: a coding assignment's roster and each attempt's report.

## Repository layout

| Path | What |
|---|---|
| `src/` | The React app: editor and recorder, replay, attribution, and the student, quiz, coding and instructor pages |
| `server/` | The Express API: routes, access control, the reconstruction worker, exports and the database schema |
| `drizzle/` | SQL migrations |
| `ide/`, `runner/` | The coding workspace and the sandboxed in-browser code runner |
| `test/` | Unit, PostgreSQL and real-browser test suites |
| `scripts/` | Build helpers, the benchmark and load harnesses, and typing simulators |
| `benchmark/` | Benchmark recipes, results and reports |
| `docs/` | Developer guide, project state and a guide to running a class with coding assignments |

## Tests

```sh
npm test -- --maxWorkers=2
npm run build
```

`npm test` runs the unit suites. The PostgreSQL and browser suites run with one more command:

```sh
TEST_PG_URL=postgres://USER:PASSWORD@127.0.0.1:PORT npm run test:all
```

CI runs the full set, the build and the production Docker image on every pull request. The test suites reset the databases they are given, so point them only at a local test database. Details are in [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md#tests).

## Benchmark

`benchmark/` holds the evaluation inputs and outputs. All essays in it are synthetic; it contains no student writing.

- **Reconstruction.** `npx tsx scripts/stress/run.ts` builds 242 synthetic writing sessions with a known composition, runs each through the attribution engine and checks that the engine recovers what was recorded. It needs no database.
- **End to end.** `npx tsx scripts/stress/e2e-live.ts 25` replays the same sessions through the running API and database and checks that nothing is lost on the way.
- **Label agreement.** `benchmark/kappa/` checks that the engine's per-character labels land on the right characters, using LLM adjudicators.
- **Typing indicators.** `benchmark/detector-eval.md` reports how the experimental typing-rhythm indicators behave on recorded and synthetic sessions.

What each of these does and does not show is written up in [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md#benchmark-notes) and in the README files inside `benchmark/`.

## Deploying

DraftTrace ships as a single container. [DEPLOY.md](DEPLOY.md) covers environment variables and health checks, [LTI13_RUNBOOK.md](LTI13_RUNBOOK.md) covers LTI 1.3, and [PRODUCTION_READINESS.md](PRODUCTION_READINESS.md) is the review to read before putting student data in a deployment. For classes with coding assignments, see [docs/CODING_CLASS_GUIDE.md](docs/CODING_CLASS_GUIDE.md).

## Citation

If you use DraftTrace in your work, please cite the paper:

> Divyansh Chandarana, Sandipan De and Vivek Gupta. *DraftTrace: A Multi-View Analytics Environment for AI-Integrated Writing.* arXiv:2609.36544, 2026.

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

## License

DraftTrace is released under the MIT License; see [LICENSE](LICENSE). Third-party dependencies keep their own licenses, listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
