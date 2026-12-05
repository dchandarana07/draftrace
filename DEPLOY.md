# Deploying DraftTrace

One container serves everything: the API, the LTI launch endpoints, the built
React app (`dist/`) and the two bundles coding assignments need, the workspace
at `/ide/` (`ide/dist`) and the sandboxed runner at `/code-runner/`
(`runner/dist`). It needs a PostgreSQL database and a public HTTPS origin.

What this repository contains for deployment is the `Dockerfile`,
`docker-compose.prod.yml` (the app with its own Postgres on one box) and
`render.yaml`. The 2026 pilot ran on a single EC2 instance, with Postgres on the
instance and Caddy for HTTPS; that deployment was shut down on 2026-11-24, and
its operations scripts are not part of this repository. This page covers what is
true of the container wherever it runs. To take Canvas launches, see
[Canvas and LTI variables](#canvas-and-lti-variables) below. `render.yaml` dates
from an early Render blueprint, is not exercised by CI, and is a starting point
only ([RENDER_DEPLOY.md](RENDER_DEPLOY.md)). Running a class with coding
assignments: [docs/CODING_CLASS_GUIDE.md](docs/CODING_CLASS_GUIDE.md).

## Run exactly one instance

Do not run replicas behind a load balancer. These live in the server process's
memory and are not shared between instances:

- LTI 1.1 nonce replay protection (`server/lib/nonceStore.ts`)
- every rate limit (`express-rate-limit` with its default memory store) and the
  Ask AI request pacing (`server/routes/chat.ts`)
- the post-submit metrics queue, the deadline sweeper's retry schedule and the
  per-session event counts
- for coding assignments: the hand-off tickets that move a student from the
  Canvas frame into the workspace's own tab (`server/lib/codeHandoff.ts`), and
  the new-identity buckets, the one-at-a-time submit queue per attempt and the
  recent seal times in `server/routes/code.ts`

A second instance would accept a replayed LTI launch that the first has already
seen, multiply every limit by the instance count, and run a second sweeper.
A restart, a redeploy included, drops open hand-off tickets. A student whose
"Open" page was up at that moment is told the link has expired and opens the
assignment again from Canvas (a ticket lasts 10 minutes anyway). Saved code,
attempts and submissions are in the database and are not affected.
Scale the machine instead; one instance handled the 80 to 100 student rehearsals.

## Build and run

`docker build` needs outbound network: the runner stage downloads Pyodide
package wheels from the official Pyodide CDN and checks each against the
sha256 in `pyodide-lock.json`.

```bash
docker build -t drafttrace .
docker run -p 8080:8080 \
  -e DATABASE_URL=postgres://user:pass@host:5432/db \
  -e COOKIE_SECRET="$(openssl rand -hex 32)" \
  drafttrace
```

`docker-compose.prod.yml` starts the app with its own Postgres for a single-box
staging stack, with the public demo off (`DEMO_ENABLED: '0'`). It passes the
LTI 1.1, Canvas, `ADMIN_LOGIN_TOKEN` and `CODE_DELETION_ENABLED` variables (empty
when unset), but not the `ASKAI_*` or `PILOT_*` variables, so add the ones you
need under `app.environment` first. **With only `POSTGRES_PASSWORD` and
`COOKIE_SECRET` set, the stack starts but nobody can sign in:** the image runs
in production mode (no dev sign-in), the demo is off, and the two remaining ways
in both need configuration. Set `ADMIN_LOGIN_TOKEN` (24 or more characters) to
get the instructor sign-in form at `/api/auth/admin-login`, or set all four
`LTI_*` variables and launch from the LMS. The file publishes port 8080
directly, which suits a private staging box only; see "Known security
limitations" in [PRODUCTION_READINESS.md](PRODUCTION_READINESS.md) before using
a public address. Neither this file nor the image build was run for the latest
documentation update (no Docker on the machine used).

- **Migrations** run on every boot: the image's command is
  `sh -c "node dist-server/migrate.mjs && exec node --enable-source-maps dist-server/index.mjs"`
  (`npm start` runs the same two commands without `exec`), and the server
  does not start if a migration fails. Outside Docker, `npm start` does the same
  after `npm run build`, which also builds the coding bundles (`build:code`,
  which needs the same network access). There is no separate release step.
- **The bundled server runs in production mode.** `dist-server/` sets
  `NODE_ENV=production` when it is unset, so `npm start` gets the same guards
  as the image. Development sign-in (`/api/auth/dev-login`, which signs anyone
  in under any name and role), the insecure cookie-secret fallback and the
  public development LTI key and secret exist only when `NODE_ENV` is
  something else, as it is under `npm run dev` (the server run from source).
  Never set `NODE_ENV` on a deployment, not even to an empty value.
- **Coding bundles.** If `ide/dist` or `runner/dist` is missing, the server
  still starts but logs a `code_bundle_missing` warning at boot, and coding
  assignments fail to open for students.
- **Health**: `GET /api/health` is liveness only (the process answers).
  `GET /api/readiness` also queries the database and checks the replay worker;
  it answers 503 when either is down. Point uptime checks and deploy gates at
  `/api/readiness`. The image's own `HEALTHCHECK` already does. The public
  body is only `{"ok":…,"db":…}`; event-loop lag, worker, metrics-queue and
  Ask AI detail go to the signed-in admin and to a request made from inside
  the container (loopback socket, no `X-Forwarded-For`), which is how a
  monitoring script on the host can read them.
- **Sign-in cookies expire on the server too.** The identity cookie carries
  its issue time, its expiry (the same lifetime the browser is given: 12 h
  from an LMS launch, 24 h for a quiz link or guest, 30 days for a sign-in
  code or a coding link `/c/<token>`) and the account's session epoch. The
  cookie a Canvas student gets when the coding hand-off opens the workspace
  in its own tab ends when the browser closes, and the server stops honouring
  it after 12 h. Starting or resuming a quiz attempt
  that is still open renews the quiz-link cookie (a submitted one does not).
  Signing out raises the epoch, which
  ends that account's cookies in every browser; reissuing or revoking an
  instructor's code does the same. The shared admin account is the exception:
  its sign-out clears only that browser, and rotating `ADMIN_LOGIN_TOKEN` ends
  every admin session. Cookies from before this change (a bare signed user
  id) keep working for 30 days after the migration that adds
  `users.cookies_versioned_at`, and each is replaced with the new format the
  first time it is used, so the release signs nobody out. Rotating
  `COOKIE_SECRET` still signs everyone out at once.
- **HTTPS is required.** In production the sign-in cookie is `Secure`, the LTI
  cookie is always `SameSite=None; Secure`, and Canvas refuses a non-HTTPS launch URL.
  Terminate TLS in a reverse proxy directly in front of the app; the server
  trusts exactly one proxy hop for client IPs.
- **Shutdown**: on `SIGTERM` the server stops accepting connections, lets
  in-flight uploads finish, and exits within 10 seconds.

## Environment

Required:

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | PostgreSQL connection string |
| `COOKIE_SECRET` | signs session cookies; the server refuses to start in production without it |
| `NODE_ENV` | `production`: set by the image, and the default for the bundled server. Leave it unset rather than empty. |
| `PORT` | listen port; 8080 in the image, 3001 otherwise |

Optional features, each off until configured, the public demo included
(`DEMO_ENABLED=1` turns it on; never with `PILOT_MODE=1`) (`.env.example` lists every
variable the server reads, with defaults). Leave a variable out to get its
default: an empty value is not the same as unset. For example an empty
`DEMO_DB_MAX_MB` is a zero limit. The Ask AI settings are the exception: an
empty `ASKAI_MODEL`, `ASKAI_BASE_URL`, `ASKAI_RPM` or `ASKAI_MAX_CONCURRENT`
means the default. To turn Ask AI off, leave `ASKAI_API_KEY` empty or unset;
emptying the model or base URL does not.

| Variable | Purpose |
|---|---|
| `ASKAI_API_KEY` | OpenRouter key for the Ask AI coach. Without it Ask AI answers "not configured". |
| `ASKAI_MODEL` | `openrouter/free` (default, also used when empty) or up to three comma-separated OpenRouter models whose ids end in `:free`. Any other non-empty value disables Ask AI. |
| `ASKAI_BASE_URL` | must be `https://openrouter.ai/api/v1` (the default, also used when empty). Any other non-empty value disables Ask AI. |
| `ASKAI_RPM`, `ASKAI_MAX_CONCURRENT` | Ask AI pacing for the whole instance: default 12 requests a minute (maximum 20) and 4 at once (maximum 8). Each signed-in identity gets a third of the per-minute budget (at least one). The share is per identity. Every public-demo guest counts as one identity together, so creating more guest cookies gains nothing. Anonymous quiz identities can still be created freely and each gets its own share (each one that uses Ask AI appears in the roster as its own attempt), so someone rotating them deliberately is held only by the instance-wide limit, which is the real bound on provider use. There is deliberately no per-IP limit, because a whole class often shares one campus address. |
| `ADMIN_LOGIN_TOKEN` | 24+ characters. Enables the instructor sign-in form at `/api/auth/admin-login`. |
| `LTI_CONSUMER_KEY`, `LTI_SHARED_SECRET` | LTI 1.1 credentials. In production, launches are refused while either is unset or still the development default. |
| `LTI_LAUNCH_URL` | the exact public `https://<host>/api/lti/launch` URL configured in Canvas (used to rebuild the signature base string) |
| `LTI_APP_BASE` | public base URL for the redirect after a launch |
| `LTI13_ENABLED`, `LTI13_PRIVATE_KEY`, `LTI13_PUBLIC_KEY`, `LTI13_KID` | LTI 1.3, see below |
| `CANVAS_BASE_URL`, `CANVAS_API_TOKEN`, `CANVAS_COURSE_ID` | Canvas REST sync of assignments and roster counts; `CANVAS_BASE_URL` is also allowed to embed the app in a frame |
| `LTI_FRAME_ANCESTORS` | optional space-separated `https://` origins of other LMSes allowed to embed the app (for example `https://moodle.example.edu`). Unset: any `*.instructure.com` plus `CANVAS_BASE_URL`. Set: only the listed origins plus `CANVAS_BASE_URL`. Anything that is not an https origin is ignored with an error at boot. An LMS that is not listed can still open the tool in a new window. |
| `MEMBERSHIP_TTL_DAYS` | days a course instructor's or TA's access lasts without a new launch from that course (default 180). LTI 1.1 never reports that someone left a course, so this is what ends a removed TA's access; launching again restores it at once. |
| `PILOT_MODE`, `PILOT_TITLE` | `PILOT_MODE=1` serves only quiz links (`/q/`), coding links (`/c/`) and the instructor pages, under a neutral page title, and turns the public demo off. Every other page, the student home `/` included, answers "Nothing here". Do not use it where students open writing assignments from an LMS: a writing launch sends the student to `/?assignment=…`, which pilot mode does not serve. Coding launches and staff launches still work. |
| `DEMO_ENABLED` | the public demo: the "Try it" chooser at `/`, guest student accounts (`/api/demo`) and the finished example. Off unless set to `1`; always off with `PILOT_MODE=1`. **Leave it off on a school's own install:** with the demo on, any visitor can create guest student accounts in its database. With it off, a signed-out visitor at `/` is told to open DraftTrace from their course or from the link their instructor gave them. `GET /api/auth/me` reports `demo` and `demoExample`. |
| `DEMO_SESSION_ID`, `DEMO_DB_MAX_MB` | public demo: the example session it opens (without it the finished example is not offered), and the database size at which guest writes stop |
| `DEMO_CONTACT_EMAIL` | public demo: the address its "Request a live demo" link writes to. Unset, the demo shows no contact link. No address is built in. |
| `CODE_DELETION_ENABLED` | `1` lets instructors and the admin delete coding attempts (one attempt, or all of an assignment's data). Unset, empty or any other value (the default): coding records cannot be deleted from DraftTrace; the delete routes answer 409 `code_deletion_off` and delete nothing, an assignment-wide delete on an assignment with any coding attempt is refused as a whole, the coding pages show no delete control, and the coding data notice says records are kept. Writing and quiz deletion do not depend on it. Read on every request; see [docs/CODING_CLASS_GUIDE.md](docs/CODING_CLASS_GUIDE.md). |
| `LOG_LEVEL` | `debug`, `info` (default), `warn` or `error`. It applies to the structured log (`server/lib/log.ts`): request lines and named events, one JSON object per line with `level` and `event`. A few lines are plain text, not JSON: start-up, shutdown and migration messages and some warnings, each starting with a bracketed tag such as `[server]`, `[migrate]`, `[lti]` or `[loop]`. A log filter that parses JSON or matches on `level` (for example a log-metric filter on `$.level = "error"`) does not see those; the `[lti] REFUSING` line at boot is one of them. |

There is no AI-detection service and no Gemini or Sapling key: the server reads
neither `GEMINI_API_KEY` nor `SAPLING_API_KEY`.

## Canvas / LTI

- **LTI 1.1** is the default launch path. Install an External Tool with
  launch URL `https://<host>/api/lti/launch` and the consumer key and secret
  above. An instructor can install it in a course without an account admin,
  but prefer an install at account level by a Canvas admin: everyone who
  holds the secret can sign a launch with any opaque user or course context
  id, so give it out as little as possible.
- **What a launch is trusted for.** The signature proves only that someone
  holding the shared secret sent it. The opaque LTI `context_id` and
  `user_id` are taken on its word. The Canvas course id is not: it is a
  small public number that an installer can put in a custom field. With
  `CANVAS_BASE_URL` and `CANVAS_API_TOKEN` set, the server asks Canvas which
  course the launch's context is (`/api/v1/courses/lti_context_id:<id>`) and
  uses only that answer, whether or not the launch claims a course id.
  Without them, a launch's Canvas course id is ignored and access follows
  the LTI context alone. The token must be able to read the courses that use
  the tool. A context Canvas does not report (404, or 401/403 for a course
  the token cannot read) is treated like a made-up one, and so is every
  context while the token is invalid or expired: that is a refusal, not an
  outage (the server logs `canvas_token_rejected`). Any launch from a course
  that Canvas confirms, a course-navigation launch included, records the
  course's LTI context on every assignment synced from that course, and the
  syncs it starts record it on the assignments they add. From then on every
  launch from the course goes to its synced assignments, even while Canvas
  is down or after a restart. A launch Canvas has not confirmed (refused, or
  Canvas unreachable or throttling) is never bound to a synced assignment
  that has no context yet; it gets its own link's row, which has none of the
  synced instructions, dates or Ask AI setting. The next confirmed launch of
  that assignment fixes this: if no synced row holds the assignment yet, the
  link's row becomes the course's row for it and gets the synced
  instructions and dates. If one does, everyone goes to the synced row
  except someone who already started an attempt in the link's row, who
  stays on it so no draft is hidden; the instructor then sees that row as a
  separate assignment in the course. An assignment added with the
  "Sync from Canvas" button gets the context at the next confirmed launch
  from its course. A link's row is bound only by launches from the course it
  was made in; a launch from another course that carries the same
  resource_link_id gets a row of its own. So keep the token valid, and have
  the instructor open DraftTrace from the course after creating its
  assignments in Canvas, and again after adding new ones, before students
  open them.
- **Who sees what.** Each verified launch records the person's role in that
  course (`course_memberships`). An assignment that came from the LMS belongs
  to its course: every instructor and TA of the course sees it and its
  submissions (TAs cannot change its settings), whoever launched it first.
  Students see only their own courses' assignments. Assignments made in
  DraftTrace ("New quiz") stay with the instructor who made them. An
  instructor who signs in with a code keeps every assignment they created,
  including ones the older Canvas sync linked to a course. The host-wide
  admin sees everything.
- **Upgrading to course access.** The `course_memberships` table starts
  empty. Until an instructor or TA opens DraftTrace from a course again, that
  course's LMS assignments are hidden from them on `/instructor`, and the
  "Sync from Canvas" button is hidden too. Until a student launches from the
  course again, their list shows only assignments they have already started.
  An LMS assignment whose launch carried no course context is visible only to
  the admin. Ask instructors and TAs to open DraftTrace once from each course
  after the deploy. To keep LMS instructors' access in the meantime, and to
  find quizzes the older sync wrongly linked to a Canvas course, run the
  queries below once, right after the migration and before reopening the app.

  1. Give each LMS instructor read access to the courses of the LMS
     assignments they created. This widens "the assignments I created" to
     "that course", so it skips a creator who has any attempt in that course
     (most likely a student who launched first and later taught somewhere
     else). `users.role` cannot tell an instructor from a TA, so the row is
     recorded as `ta` (read-only); the person's next launch from the course
     records their real role and gives write access back to instructors. It
     records no Canvas course id, because those were never confirmed.
     `users.role` is also only the role of the person's latest launch from
     any course, so someone who first launched an assignment in course X as
     a student (with no attempt there) and later taught elsewhere would be
     listed for X. Run the `select` first, check that every person listed
     really teaches or assists in that course, and remove anyone who does
     not before running the insert.

     ```sql
     -- preview
     select distinct a.created_by, u.handle, a.lti_context_id
     from assignments a join users u on u.id = a.created_by
     where u.role = 'instructor' and u.lti_user_id is not null
       and a.lti_context_id is not null
       and not exists (
         select 1 from sessions s join assignments a2 on a2.id = s.assignment_id
         where s.user_id = a.created_by and a2.lti_context_id = a.lti_context_id);

     insert into course_memberships (user_id, context_id, canvas_course_id, role, last_launch_at)
     select distinct a.created_by, a.lti_context_id, null::bigint, 'ta', now()
     from assignments a join users u on u.id = a.created_by
     where u.role = 'instructor' and u.lti_user_id is not null
       and a.lti_context_id is not null
       and not exists (
         select 1 from sessions s join assignments a2 on a2.id = s.assignment_id
         where s.user_id = a.created_by and a2.lti_context_id = a.lti_context_id)
     on conflict (user_id, context_id) do nothing;
     ```

     These memberships lapse after `MEMBERSHIP_TTL_DAYS` like any other.
     Assignments synced from Canvas with no LTI context yet come back when
     the instructor launches from the course.

  2. List quizzes the older Canvas sync linked to a Canvas course by title.
     Their creators keep them, but that course's staff can see them too.

     ```sql
     select a.id, a.title, u.handle, a.mode, a.entry_token is not null as has_quiz_link,
            a.canvas_course_id, a.canvas_assignment_id, a.created_at,
            (select count(*) from sessions s join users su on su.id = s.user_id
             where s.assignment_id = a.id and su.lti_user_id is not null) as lms_attempts
     from assignments a join users u on u.id = a.created_by
     where starts_with(u.handle, 'instr_') and a.lti_resource_link_id is null
       and (a.canvas_assignment_id is not null or a.canvas_course_id is not null);
     ```

     For each row that is really a "New quiz" (a quiz link, attempts from
     before the Canvas link), unlink it. The next sync gives the Canvas
     assignment its own row. Leave rows the instructor synced on purpose.
     `lms_attempts` counts attempts by students who came in from Canvas:
     after an unlink those stay with the quiz's creator and that course's
     staff no longer see them, so decide those rows with the instructor.

     ```sql
     update assignments set canvas_assignment_id = null, canvas_course_id = null
     where id in ('<audited id>', '...');
     ```
- **Coding assignments from Canvas.** A Canvas link becomes a coding
  assignment when an instructor sets it up in DraftTrace: "Set it up as a
  coding assignment" on its submissions page (offered while nobody has
  started it), which opens `/instructor/code/<id>/setup`. To send instructors
  straight to that page from Canvas, add the custom field
  `drafttrace_kind=code` to the tool installation used for coding links
  (Canvas sends it as `custom_drafttrace_kind`). Prefer a separate
  installation: on a shared one, every writing link nobody has started also
  opens the coding setup page for staff, until the instructor chooses. The
  field only chooses which page opens and grants nothing. It is ignored once
  the instructor has chosen (set up as code, or kept as writing), and on a
  writing assignment that already holds work. Until setup, a student who
  opens such a link is told it is not set up yet. Once it is set up, a
  student's launch shows a hand-off page that opens the workspace in a tab of
  its own (the workspace never runs inside the Canvas frame), and staff
  launches open the coding roster.
- **Other LMSes.** Any LTI 1.1 consumer works the same way: each link is an
  assignment, created on its first launch. Canvas adds the REST assignment
  sync and roster counts. Add the LMS origin to `LTI_FRAME_ANCESTORS` to embed
  it, or set the tool to open in a new window.
- **LTI 1.3** is implemented (`server/routes/lti13.ts`, `server/lib/lti13.ts`)
  and mounted at `/api/lti13` only when `LTI13_ENABLED=1`. It needs an RSA key
  pair in `LTI13_PRIVATE_KEY` / `LTI13_PUBLIC_KEY` and a Developer Key created by
  a Canvas account admin. Steps: [LTI13_RUNBOOK.md](LTI13_RUNBOOK.md).
  **Keep `LTI13_ENABLED` unset for now:** the 1.3 launch still records the
  Canvas course id the launch claims without asking Canvas, and binds an
  assignment by the claimed Canvas assignment id alone, so it lacks the
  course checks the 1.1 launch above has. It also has no resource-link
  binding.

## Canvas and LTI variables

The app reads the LTI 1.1 and Canvas variables from its environment
(`docker-compose.prod.yml` passes them through, empty when unset). For these
variables the server treats an empty value as unset: every launch is refused
(the server logs `[lti] REFUSING LTI 1.1 launches` at start), Canvas REST sync
is off, framing falls back to `*.instructure.com`, and memberships last 180
days. Nothing else changes, so a deployment without Canvas needs none of them.
Keep LTI 1.3 (`LTI13_*`) off (see above).

To take Canvas launches, set these in the app's environment and restart it:

- A public hostname with HTTPS in front of the app. Canvas needs an HTTPS
  launch URL.
- `LTI_CONSUMER_KEY`: any name, for example `drafttrace-<school>`.
- `LTI_SHARED_SECRET`: a long random value, for example `openssl rand -hex 32`.
- `LTI_LAUNCH_URL`: `https://<host>/api/lti/launch`, exactly as entered in
  Canvas. `LTI_APP_BASE`: `https://<host>`.
- `CANVAS_BASE_URL` and `CANVAS_API_TOKEN`: strongly recommended. Without them a
  launch's Canvas course id is never confirmed and access follows the LTI
  context alone (see "What a launch is trusted for" above).
- `CANVAS_COURSE_ID`, `LTI_FRAME_ANCESTORS`, `MEMBERSHIP_TTL_DAYS`: optional, as
  in the table above.
- `PILOT_MODE`: see below.

Then install the External Tool in Canvas with that launch URL, key and secret.
For coding assignments, install it a second time with the custom field
`drafttrace_kind=code` (see "Coding assignments from Canvas" above and
[docs/CODING_CLASS_GUIDE.md](docs/CODING_CLASS_GUIDE.md)).

**`PILOT_MODE` decides which Canvas launches work.** With `PILOT_MODE=1`:

| Launch | Result with `PILOT_MODE=1` |
|---|---|
| Instructor or TA, any assignment | works (`/instructor/...` is served) |
| Student, coding assignment that is set up | works: the hand-off page, then `/c/<token>` and the workspace in a tab of its own |
| Student, coding link not set up yet | the "not set up yet" message, as without pilot mode |
| Student, writing assignment | **does not work**: the launch redirects to `/?assignment=…`, which answers "Nothing here." |
| Student, course navigation (no assignment) | **does not work**: `/` answers "Nothing here." |

So: for Canvas coding assignments, quizzes on links and instructor pages,
`PILOT_MODE=1` is fine. Leave `PILOT_MODE` off when students open writing
assignments from Canvas. With pilot mode off, every page of the app is served
under its own title instead of `PILOT_TITLE`, and with the public demo off a
signed-out visitor at `/` is told to open DraftTrace from their course or from
their instructor's link.

How this was checked: the table above was reproduced on a local server run in
production mode with `PILOT_MODE=1`, its own database and a locally generated
key, using signed LTI 1.1 launches (no real Canvas). The same launches with
`PILOT_MODE=0` and `DEMO_ENABLED=0` all succeeded, the student writing and
course-navigation launches included.
