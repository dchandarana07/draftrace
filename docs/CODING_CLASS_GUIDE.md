# Running a class with coding assignments

This guide is for the person who sets up DraftTrace for an instructor and looks
after it while a class uses coding assignments. It describes the code as of
November 22, 2026. Each statement names the file it was checked against, so it
can be checked again when the code changes. Where something was not tested, it
says so.

Deployment itself (the server, the database, HTTPS, environment variables) is
in [DEPLOY.md](../DEPLOY.md). The 2026 pilot ran on one EC2 instance, which was
shut down on November 24, 2026; the scripts that operated it are not part of
this repository.

## What it is

A coding assignment gives each student a code editor in the browser (the
workspace, served at `/ide/`) with starter files the instructor wrote. Students
edit, run their code and the instructor's tests, and submit. The code runs in
the student's own browser, inside a sandboxed frame (`/code-runner/`); the
server never runs student code.

While the student works, the workspace records every change to the files and
how it got there (typed, pasted from outside, copied inside the workspace,
added by the editor, written by a program), every run and its output, notes
the student adds about pastes, and when the window was in front. The server
stores this record and replays it to rebuild the files. The instructor sees a
roster of attempts and, for each attempt, a record page that replays how the
code was written.

Nothing on the record page is a score or a verdict. It shows labels and counts
(`src/lib/code/summary.ts`), and states what it cannot know (see
[What the record shows and what it cannot tell](#what-the-record-shows-and-what-it-cannot-tell)).

## Languages

Python, JavaScript and TypeScript (`CODE_LANGUAGES` in `server/routes/code.ts`).

- **Python** runs on Pyodide 314.0.8 (CPython 3.14), downloaded to the browser.
  The standard library is available. The only extra package bundled is numpy
  (`runner/runner.config.json`); any other `import` of a third-party package
  fails.
- **JavaScript and TypeScript** run in a browser worker. TypeScript is
  converted to JavaScript by removing the types (sucrase,
  `runner/src/worker-js.ts`); it is **not type-checked**, so a type error does
  not stop a run. There are no npm packages and no Node.js built-ins beyond
  very small `fs` and `process` stand-ins (`readline` is not available)
  (`runner/README.md`, "JS/TS fidelity").

## Browsers

What the code enforces:

| Browser | What happens |
|---|---|
| Chrome, Microsoft Edge, Firefox (current versions) | The supported browsers the workspace names to students (`BROWSERS` in `ide/src/entry.ts`). On a Chromebook the workspace tells students to use Chrome. |
| Safari (macOS, iPhone, iPad) | Opens, records and submits, but **cannot run code**. Before the student starts, the workspace checks whether the browser can start the runner (`src/code/runnerProbe.ts`); WebKit cannot load the runner's code in its sandboxed frame. The student sees "Your code can't run in this browser", is told to use Chrome, Edge or Firefox to run code, and can continue without running. |
| Any browser missing what the recorder needs | The workspace does not start: "This browser can't be used for this assignment … Nothing has been recorded or changed." It checks for module scripts, `Intl.Segmenter`, `beforeinput` events (or EditContext), Web Locks or BroadcastChannel, and current JavaScript syntax (`ide/index.html`). |
| A phone (screen 640 px wide or less) | The entry page says "Open this on a laptop or desktop. The coding workspace needs a larger screen than a phone." (`src/pages/CodeEntry.tsx`), and the workspace shows a dismissible warning that parts of it do not fit, adding that work is still saved and recorded (`ide/src/session/session.ts`). It is not blocked. |
| Inside a frame from another site | The workspace refuses to run framed ("Open this assignment in its own tab") because the browser would keep its storage and sign-in apart from the real tab (`ide/src/entry.ts`). Canvas launches avoid this with the hand-off page described below. |
| A private window, or storage turned off | Works, with a warning that the browser is not keeping a backup copy of unsent work (`ide/src/session/session.ts`). A private window is also a fresh identity on a link (see names, below). |

Interactive `input()` in Python while a program runs depends on a browser
feature (JSPI) that Chrome has from version 137; where it is missing, the
runner falls back to input supplied before the run (`runner/README.md`,
"Interactive input needs JSPI"). How each browser behaves here was not checked for this guide.

In Firefox, pasting text copied outside the workspace through the editor's
right-click menu or the command palette asks the student to confirm with
Firefox's own Paste button. Pasting with the keyboard (Ctrl+V, or Cmd+V on a
Mac) does not ask.

**Tested:** Chrome, by the automated suites (in CI on Linux and by hand on a
Mac). WebKit (the engine of Safari) and Firefox were driven through Playwright
on a Mac by the developers (`test/code-workspace-cross-browser.mjs`; how to run
it, and its current state, are in the [README](../README.md#tests)). **Not
tested:** Safari itself, Windows, Chromebooks, iPads, phones beyond the
narrow-screen check, and real classroom networks.

## Limits

Per attempt and per assignment (`LIMITS` in `src/lib/code/protocol.ts`,
`server/routes/code.ts`, `src/lib/code/runUpload.ts`):

| What | Limit |
|---|---|
| Files in a workspace | 60 |
| One file | 200,000 characters |
| All files together | 5,000,000 bytes (UTF-8); the runner refuses a bigger workspace |
| File path | 200 characters, at most 8 folder levels |
| Starter files (all together, set by the instructor) | 400,000 characters |
| Instructions | 20,000 characters |
| Tests | 50 per assignment; each input and expected output up to 20,000 characters; tests can be hidden from students |
| Run time per run | set per assignment, 1 to 120 seconds (default 10), not counting time waiting for the student to type input |
| Time limit per attempt | none, or 1 to 600 minutes. The clock starts when the student presses Start, and never runs past the assignment's closing time (`deadlineFor` in `server/routes/sessions.ts`). |
| Output kept per run | 262,144 characters per stream (standard output, standard error); the runner itself stops a program that prints more than about 32 MB |
| Output kept per attempt | 1,000 runs and 6,000,000 bytes; past that, a run keeps only its outline, and the record says the output was not kept |
| Notes | 2,000 characters each; the submit reflection up to 4,000 characters |
| Events per upload | 500 events, each at most 300,000 bytes |
| Events per attempt | 400,000; past that the server refuses further events for the attempt ("attempt event limit reached", `MAX_ATTEMPT_EVENTS` in `server/lib/codeBatch.ts`). How the workspace presents that to the student was not checked for this guide. |

The server also limits
how often one person may start, resume or submit (per hour), and how many new
typed names one network address may create (5,000 an hour, `IDENTITY_MINTS`),
so a whole class behind one campus address is not blocked.

## How a student gets in

There are two ways, and an assignment uses one or both.

**A link (`/c/<token>`).** The instructor creates the assignment with "New
coding assignment" on `/instructor` and copies the student link. A student
opening the link types their full name, reads the data notice and presses the
button to open the workspace. Nothing is recorded and no clock runs until then.
On a link, a student is whoever types the name:

- the name is typed, not checked; the roster marks typed names as typed;
- the browser keeps that identity for 30 days (an identity cookie), so the
  student can come back to the same attempt; "Sign out of this browser" ends it;
- a different name typed in the same browser, or a private window, makes a new
  identity. When one browser has held several identities, the roster and the
  record list the other attempts from that browser, without claiming they are
  the same person (`users.browser_lineage`).

**Canvas.** The student opens the assignment in Canvas. Their name and course
role come from Canvas, signed by the launch. Because the workspace never runs
inside the Canvas frame, the launch answers with a hand-off page: "This
assignment opens in its own browser tab. Nothing has started yet, and no time is
running", with an "Open in a new tab" button (or, when Canvas already opened
the tool in a tab of its own, it continues at once) (`server/lib/codeHandoff.ts`).
The button carries a single-use ticket that lasts 10 minutes; after that, or
after a server restart, the student reloads the Canvas page and opens the
assignment again. The sign-in in the new tab ends when the browser closes.

**Course launches only.** For an assignment that came from Canvas, the
assignment form has "Students start only from Canvas", on by default when a
Canvas assignment is set up for code (`CodeAssignmentDialog.tsx`,
`withLmsOnly` in `server/routes/code.ts`). With it on, every new attempt is
under the name Canvas gives the student; the student link starts nothing and
answers "Open this assignment from your course in Canvas", while attempts that
already exist can still be continued. The option is not offered for an
assignment made from "New coding assignment" (it has no course).

## Setting up the coding tool in Canvas

Canvas needs the server to accept LTI 1.1 launches first: the key, secret,
launch URL and HTTPS described in [DEPLOY.md](../DEPLOY.md) ("Canvas / LTI"
and "Canvas and LTI variables"). LTI
1.3 is off and should stay off (DEPLOY.md).

1. **Install the tool a second time for coding.** In Canvas, add another
   External Tool installation with the same launch URL, consumer key and shared
   secret as the writing tool, and the custom field `drafttrace_kind=code`
   (Canvas sends it as `custom_drafttrace_kind`; `server/routes/lti.ts`). Give
   it a name instructors will recognise, such as "DraftTrace coding". A
   separate installation matters: on a shared one, every writing link nobody
   has started would also send staff to the coding setup page.
2. **Create the assignment in Canvas** with the submission type "External
   Tool", pointing at the coding installation.
3. **The instructor opens it from Canvas once, before students do.** The
   instructor's launch opens the setup page (`/instructor/code/<id>/setup`):
   language, starter files, the file Run starts, tests, time limit, opening and
   closing times, reflection, and "Students start only from Canvas". "Keep this
   as a writing assignment" is there too, for a link added to the wrong tool.
   Until setup is done, a student who opens the link is told "Your instructor
   has not set up this coding assignment yet."
4. After setup, a student's launch shows the hand-off page and staff launches
   open the roster.

The custom field only chooses which page opens and grants nothing. It is
ignored once the instructor has chosen, and on a writing assignment that
already holds work.

**Converting an existing Canvas assignment** (a link already installed with
the writing tool): on its submissions page in DraftTrace, "Set it up as a
coding assignment" is offered while no student has started. Setup is refused
while any student has work in it (the message says whose, and what to do), and
while a student has a blank editor open on it; a blank editor closed for 15
minutes does not block it, and its empty session is kept as it is: it stays
stored, is not shown on the coding pages, and takes no more writing
(`server/routes/code.ts`, setup route; `server/routes/sessions.ts`). Setup
deletes nothing.

**There is no grade passback.** DraftTrace does not send grades or submissions
to Canvas (no LTI Outcomes or Assignment and Grade Services). Grade in Canvas
by hand, or set the Canvas assignment to not be graded.

**What was tested:** signed LTI 1.1 launches from a local stand-in for Canvas,
in automated tests and by hand (including with `PILOT_MODE=1`). **Not tested:** a
real Canvas course.

## What the record shows and what it cannot tell

The roster (`/instructor/code/<id>`, `src/pages/code/CodeRoster.tsx`) lists one
row per attempt with the columns Student (the name, marked as typed on the link
or given by Canvas), Status, Final code by origin, Pasted from outside, Unknown
cause, Runs, Active time and Last activity. Attempts still in progress show a
summary that may be a little behind.

The record page for one attempt has:

- **Where the final code came from:** each part of the files labelled Typed,
  Added while typing, Completion, Editor command, Pasted from outside, Pasted
  (copy not traced), Dropped in, Written by a program or the workspace, Unknown
  cause, or Starter code (`src/code/originMeta.ts`);
- **How the work unfolded:** a replay with a position slider, the files at each
  event, each insertion with its details and the student's note, the runs with
  their input and output and the tests they passed, and when the window was not
  in front;
- **Run the tests now in your browser:** the instructor can run the files
  against every test, hidden ones included, in their own browser's sandbox; that
  result is not saved;
- **What this record can and cannot tell you** (`src/code/ui/Limits.tsx`).

The last section is the one to read before drawing any conclusion. For every
record it says:

- every label is what the student's browser sent; someone who alters the
  workspace page, or what it sends, can produce any label, time or test result;
  the server checks that the steps fit together, not where they came from;
- nothing is inferred from speed or size: retyping from another screen, or
  software that types, is recorded as typing; pasted from outside means only
  that the text was not copied inside this workspace (the student's own
  earlier code looks the same as anyone else's); the student's note is the only
  account of where a paste came from;
- moved text keeps its first label when the record can match it;
- active time adds up gaps of two minutes or less, and a gap over 30 minutes
  starts a new sitting;
- nothing outside the window is recorded (other tabs, programs, devices,
  conversations), so the record shows how the files came to be, not whether the
  work is the student's own.

For one attempt it adds what applies: whether replaying the events gives
exactly the stored or submitted files, events that reached the server after the
time limit or the closing time (with how long after, by the server's clock),
work the browser tried to send after the seal (counted, not kept), run output
that was not kept, causes that were not captured, input the browser marked as
scripted, and a computer clock that was ahead. Run output and test results are
as the student's browser reported them.

Students can open their own record after they submit. **There is no export or
download of coding records**: the instructor exports (`server/lib/exportPackage.ts`)
contain writing and quiz data only.

## The student data notice

Students see a data notice above the start button on the entry page
(`src/pages/CodeEntry.tsx`) and on their own record page. Its text is in
`src/lib/code/dataNotice.ts`: what is recorded, how it is used, who can see it
(the student, the assignment's instructors, the course's TAs when the course
comes from Canvas, and the site administrator; they can look while the student
works), and how long it is kept. Each new attempt is stamped with the notice
version shown (`code_attempts.notice_version`, `notice_mode`), and the staff
record page says which. The notice is separate from the writing notice;
agreeing to one is never taken as agreeing to the other. It records; it does
not block anyone.

The institution's own consent wording and retention period are still open (see
[PRODUCTION_READINESS.md](../PRODUCTION_READINESS.md), item 1). Have whoever
owns that at the institution read the notice before a class uses it.

## Deleting coding data

Off by default. The server setting `CODE_DELETION_ENABLED` decides
(`codeDeletionEnabled` in `server/lib/dataDeletion.ts`):

- **Unset, empty or anything other than `1` (the default):** coding records
  cannot be deleted from DraftTrace. The coding pages show no delete control;
  the delete routes (`DELETE /api/instructor/code-attempts/:id`, and the
  assignment-wide `DELETE /api/instructor/assignments/:id/data` when the
  assignment has any coding attempt) answer 409 `code_deletion_off` and delete
  nothing; an assignment-wide delete is refused as a whole, never only its
  writing part. The data notice says the record is kept and staff cannot delete
  it on this site (notice version 2).
- **`1`:** instructors and the admin can delete one coding attempt ("Delete this
  attempt…" on its record) or all of an assignment's student data ("Delete
  student data…"). Deleting removes the attempt's files, record, runs and their
  output, notes and reflection, and a typed-name identity with nothing else
  under it. A row in `data_deletions` keeps who deleted what and when, with the
  attempt ids but no names or work. An attempt open in a workspace right now is
  not deleted under the student. The data notice then says staff can delete the
  record (notice version 1).

The setting is read on every request, so a restart is enough to change it.
Changing it while students have the entry page open makes their next Start ask
them to reload, because the notice they saw is no longer the current one.
Writing and quiz deletion do not depend on it. Nothing expires coding data on a
schedule. Set `CODE_DELETION_ENABLED` in the app's environment.

## One server process only

Run exactly one instance of the server ([DEPLOY.md](../DEPLOY.md), "Run exactly
one instance"). For coding assignments these live only in that process's
memory:

- the Canvas hand-off tickets (`server/lib/codeHandoff.ts`); a restart drops
  them, and a student whose hand-off page was open then reopens the assignment
  from Canvas;
- the per-network buckets for new typed names, the one-at-a-time submit queue
  for each attempt and the recent seal times (`server/routes/code.ts`).

A second process would not see the first one's tickets, would apply every
limit once per process, and could let two submits for the same attempt run at
once. Saved code, attempts and submissions are in the database and survive a
restart.

## Capacity

- **Each student's browser downloads the runner** the first time code runs,
  then keeps it in its cache. Measured on the current build (`runner/dist`):
  Python needs about 13.4 MB (the 9.6 MB WebAssembly interpreter, a 2.5 MB
  standard library and the loader), plus 3 MB when numpy is imported. The
  server sends brotli-compressed copies to browsers that accept them
  (`server/lib/codeStatic.ts`, built by `scripts/compress-code-static.mjs`; the
  runner's `.br` files total about 3 MB). JavaScript and TypeScript need
  far less. The workspace page itself (`ide/dist`, the code editor) comes on top
  and was not measured per student.
- `runner/README.md` ("First download") estimates that 80 students pressing Run at
  the same time draw about 0.5 to 1 GB from the app server, and that this needs
  compression, long caching and probably a content delivery network or a
  warm-up on page load. That is an estimate, not a measurement.
- Each run starts a fresh interpreter: about 1 second of processor time on a
  recent Mac, likely 3 to 5 seconds on a low-end Chromebook (estimate,
  `runner/README.md`, "Startup cost"). This costs the student's computer, not the server.
- **No load test of coding assignments exists.** The 80 to 100 student
  rehearsals on the 2026 pilot's AWS stack were writing quizzes. Before a
  large coding class, run a rehearsal of your own, and ask students to open
  the assignment and press Run once before the class starts so the download is
  not all at once.

## What to watch on class day

- The server itself: `GET /api/readiness` answers 503 when the database or the
  replay worker is down, and shows load detail to the signed-in admin
  ([DEPLOY.md](../DEPLOY.md), "Build and run"). The repository has no
  class-day monitoring script for coding assignments.
- Students on Safari, an iPad or a phone: they can write and submit but Safari
  cannot run code, and a phone screen is too small. Have them switch browsers or
  devices before they start, not halfway.
- Students coming from Canvas who see "This link from your course has expired
  or was already used": reload the Canvas page and open the assignment again.
- Timed attempts are sealed automatically a little over 17 minutes after their
  limit if the student did not submit (`server/lib/codeAttempts.ts`, sweeper);
  untimed attempts are sealed when the assignment closes, or never if it has no
  closing time.
- Restarting the app mid-class drops the open hand-off tickets (above); the
  students' work is safe.

## Known limits

- Not tested: a real Canvas course, Safari, Windows, Chromebooks, iPads,
  input methods for Chinese or Japanese, a load test.
- Code cannot run in Safari (students are warned first).
- A private window or a new name gives a new identity on a link; an automatic
  typing program looks like typing; dictated text is labelled unknown; a cut
  carried across a reload shows as pasted from outside.
- Run output and test results come from the student's browser and are not
  evidence of correctness; the server does not re-run code.
- No grade passback to Canvas, no export of coding records, no package
  installation, no TypeScript type checking.
- One server process only.
- Coding data deletion is built but off by default (`CODE_DELETION_ENABLED`).
- The current list of open items is in [docs/PROJECT_STATE.md](PROJECT_STATE.md).
