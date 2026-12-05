# Typing advisories: evaluation on local cohorts

Generated 2026-11-25 by `npx tsx scripts/eval/detectors.ts --candidates`. Pattern rules: timing-patterns-v3.
Source hashes (sha256, first 12): src/lib/typeDetection.ts fecfaa3515d4; src/lib/typingCadence.ts e56a8e601169; src/lib/automationPatterns.ts 53138def8ff1; src/lib/sessionMetrics.ts e518db3bc938; scripts/eval/detectors.ts f8b1aa76884d; scripts/eval/synthetics.ts dad45ddeb270; scripts/eval/adoption.ts 8822fea531c7.
Input digests (sha256, first 12): kupa_task1 4d743ba5644e; kupa_task2 8a6506e8eff0; kupa_replay 5b29e9796ae6; classroom e767455f5681; chrome_markov 5f11de8fb071; chrome_personality 76dc80f2b5a7; chrome_release 7b971248a559. A different or edited copy of a recorded cohort gives a different digest here.

Note added 2026-12-05 (not generated). This report was not re-run for the public release: its recorded inputs are not in this repository. After it was generated, four of the hashed source files were edited in comments only (removed pointers to internal notes, and one per-participant statistic generalised); their compiled code is unchanged (comment-stripped esbuild output compared before and after, except one comment inside an object literal in typeDetection.ts that esbuild keeps). The hashes above are of the files as they were on 2026-11-25. Hashes of the files in this tree: src/lib/typeDetection.ts 8aa4d2fcfae3; src/lib/automationPatterns.ts ef7bbd8f7998; src/lib/sessionMetrics.ts 49f6a5efabac; scripts/eval/detectors.ts 0cc5f9521301. The other three files are unchanged. The classroom cohort (81 recordings from one 2026 class) was also used while the rules were developed; it is not a held-out test set, and its counts here are small enough that some cells count a single recording.

How to read this. Every count is a number of recordings, through the shipped computeTypeDetection. "Assessed" means the advisory was not withheld by an abstention rule (too short, too little typing, paste-heavy, chunked input, clock problems). Role says what each cohort is: `copy` recordings are someone typing a text they were given (Flag A should fire), `script` recordings are bots (Flag B should fire), `honest` recordings are composition or honest synthetic input (neither should fire). Recorded cohorts: KUPA-KEYS (Velentzas et al. 2024; English learners in a browser textarea, timing adapter without document replay), the 81-session classroom pilot (observed behaviour, not verified human-only), and 162 real-Chrome humanizer-bot sessions. Everything else is generated: the stress recipes of scripts/stress/run.ts and the fixtures of scripts/eval/synthetics.ts. Synthetic results show how a rule behaves on a constructed stream, not how often it is right about real students. None of the recorded human cohorts includes assistive-technology input. What is in-sample: the Chrome humanizer cohorts are the bot recordings the pattern rules were built against, and the timing-patterns-v3 speed bound was chosen with them and the 2026-09-22 release runs in view, so their Flag B counts are development figures, not detection accuracy on unseen scripts. The classroom pilot also informed development.

All recorded cohorts found.

## Flag A (copy-typing)

| Cohort | Role | Words | n | Assessed | Flag A fired | Reading |
|---|---|---|---|---|---|---|
| KUPA copying task (adapter) | copy | estimated | 1006 | 1004 | 92/1004 | recall 9.2% of assessed |
| KUPA essay task (adapter) | honest | estimated | 1006 | 1000 | 0/1000 | no false fires |
| KUPA essays, ProseMirror replay | honest | passed | 151 | 151 | 0/151 | no false fires |
| classroom pilot | honest | passed | 81 | 73 | 0/73 | no false fires |
| Chrome markov humanizer | script | passed | 81 | 81 | 13/81 | bot (not a copy target) |
| Chrome personality humanizer | script | passed | 81 | 81 | 31/81 | bot (not a copy target) |
| Chrome 2026-09-22 release runs (12 Markov + 12 personality) | script | passed | 24 | 24 | 5/24 | bot (not a copy target) |
| stress: human composition recipes (procedural + LLM) | honest | passed | 180 | 133 | 0/133 | no false fires |
| stress: copy-typing recipes | copy | passed | 25 | 25 | 7/25 | recall 28.0% of assessed |
| stress: fixed-delay script recipes | script | passed | 25 | 25 | 25/25 | bot (not a copy target) |
| stress: adversarial human scenarios | honest | passed | 11 | 2 | 0/2 | no false fires |
| stress: adversarial humanized jittered bot | script | passed | 1 | 1 | 1/1 | bot (not a copy target) |
| fixture: planner, 12-25 s before each sentence | honest | passed | 1 | 1 | 0/1 | no false fires |
| fixture: accurate typist, 3-8 s between sentences | honest | passed | 1 | 1 | 0/1 | no false fires |
| fixture: reviser by selection | honest | passed | 1 | 1 | 0/1 | no false fires |
| fixture: L2 writer, mid-word pauses, few deletions | honest | passed | 1 | 1 | 0/1 | no false fires |
| fixture: transcription, no pauses or fixes | copy | passed | 1 | 1 | 1/1 | recall 100.0% of assessed |
| fixture: transcription, 4 typo fixes per 100 | copy | passed | 1 | 1 | 1/1 | recall 100.0% of assessed |
| fixture: transcription, occasional glance | copy | passed | 1 | 1 | 1/1 | recall 100.0% of assessed |
| fixture: transcription, few pauses between words | copy | passed | 1 | 1 | 1/1 | recall 100.0% of assessed |
| T6 synthetic humans (60-129 wpm) | honest | estimated | 200 | 200 | 0/200 | no false fires |
| dwell input, 6 s pause before each sentence | honest | passed | 240 | 240 | 0/240 | no false fires |
| dwell input, no sentence pauses | honest | passed | 240 | 240 | 193/240 | **193 false** |
| slow uneven input, steady slower space key | honest | passed | 160 | 160 | 0/160 | no false fires |
| random-delay bot U(80,200) ms | script | passed | 20 | 20 | 0/20 | bot (not a copy target) |
| random-delay bot U(100,300) ms | script | passed | 20 | 20 | 0/20 | bot (not a copy target) |
| random-delay bot U(150,350) ms | script | passed | 20 | 20 | 0/20 | bot (not a copy target) |
| random-delay bot U(200,400) ms | script | passed | 20 | 20 | 0/20 | bot (not a copy target) |
| random-delay bot U(350,850) ms | script | passed | 20 | 20 | 0/20 | bot (not a copy target) |
| offline robotic | script | estimated | 20 | 20 | 20/20 | bot (not a copy target) |
| offline profile:human | script | estimated | 20 | 20 | 20/20 | bot (not a copy target) |
| offline profile:expert | script | estimated | 20 | 20 | 20/20 | bot (not a copy target) |
| offline profile:nervous | script | estimated | 20 | 20 | 20/20 | bot (not a copy target) |
| offline profile:casual | script | estimated | 20 | 20 | 20/20 | bot (not a copy target) |
| offline markov | script | estimated | 20 | 20 | 3/20 | bot (not a copy target) |
| offline personality | script | estimated | 20 | 20 | 7/20 | bot (not a copy target) |

## Flag B (scripted typing)

| Cohort | Role | n | Assessed | Flag B fired | via cadence score | via pattern only (kinds) |
|---|---|---|---|---|---|---|
| KUPA copying task (adapter) | copy | 1006 | 1004 | 0/1004 | 0 | 0 |
| KUPA essay task (adapter) | honest | 1006 | 1000 | 0/1000 | 0 | 0 |
| KUPA essays, ProseMirror replay | honest | 151 | 151 | 0/151 | 0 | 0 |
| classroom pilot | honest | 81 | 72 | 0/72 | 0 | 0 |
| Chrome markov humanizer | script | 81 | 81 | 81/81 | 0 | 81 (repeated_space_delay 81) |
| Chrome personality humanizer | script | 81 | 81 | 69/81 | 0 | 69 (uniform_word_rhythm 69) |
| Chrome 2026-09-22 release runs (12 Markov + 12 personality) | script | 24 | 24 | 19/24 | 0 | 19 (repeated_space_delay 12, uniform_word_rhythm 7) |
| stress: human composition recipes (procedural + LLM) | honest | 180 | 133 | 0/133 | 0 | 0 |
| stress: copy-typing recipes | copy | 25 | 25 | 0/25 | 0 | 0 |
| stress: fixed-delay script recipes | script | 25 | 25 | 25/25 | 25 | 0 |
| stress: adversarial human scenarios | honest | 11 | 2 | 0/2 | 0 | 0 |
| stress: adversarial humanized jittered bot | script | 1 | 1 | 0/1 | 0 | 0 |
| fixture: planner, 12-25 s before each sentence | honest | 1 | 1 | 0/1 | 0 | 0 |
| fixture: accurate typist, 3-8 s between sentences | honest | 1 | 1 | 0/1 | 0 | 0 |
| fixture: reviser by selection | honest | 1 | 1 | 0/1 | 0 | 0 |
| fixture: L2 writer, mid-word pauses, few deletions | honest | 1 | 1 | 0/1 | 0 | 0 |
| fixture: transcription, no pauses or fixes | copy | 1 | 1 | 0/1 | 0 | 0 |
| fixture: transcription, 4 typo fixes per 100 | copy | 1 | 1 | 0/1 | 0 | 0 |
| fixture: transcription, occasional glance | copy | 1 | 1 | 0/1 | 0 | 0 |
| fixture: transcription, few pauses between words | copy | 1 | 1 | 0/1 | 0 | 0 |
| T6 synthetic humans (60-129 wpm) | honest | 200 | 200 | 0/200 | 0 | 0 |
| dwell input, 6 s pause before each sentence | honest | 240 | 240 | 100/240 **false** | 100 | 0 |
| dwell input, no sentence pauses | honest | 240 | 240 | 100/240 **false** | 100 | 0 |
| slow uneven input, steady slower space key | honest | 160 | 160 | 98/160 **false** | 0 | 98 (repeated_space_delay 98) |
| random-delay bot U(80,200) ms | script | 20 | 20 | 18/20 | 18 | 0 |
| random-delay bot U(100,300) ms | script | 20 | 20 | 0/20 | 0 | 0 |
| random-delay bot U(150,350) ms | script | 20 | 20 | 6/20 | 6 | 0 |
| random-delay bot U(200,400) ms | script | 20 | 20 | 0/20 | 0 | 0 |
| random-delay bot U(350,850) ms | script | 20 | 20 | 0/20 | 0 | 0 |
| offline robotic | script | 20 | 20 | 20/20 | 20 | 0 |
| offline profile:human | script | 20 | 20 | 20/20 | 20 | 0 |
| offline profile:expert | script | 20 | 20 | 20/20 | 20 | 0 |
| offline profile:nervous | script | 20 | 20 | 20/20 | 18 | 2 (uniform_word_rhythm 2) |
| offline profile:casual | script | 20 | 20 | 12/20 | 12 | 0 |
| offline markov | script | 20 | 20 | 20/20 | 0 | 20 (repeated_space_delay 20) |
| offline personality | script | 20 | 20 | 4/20 | 0 | 4 (uniform_word_rhythm 4) |

## Steady dwell input grid

dwell input, 6 s pause before each sentence: Flag B fired / Flag A fired (10 seeds per cell)

| mean \ spread | ±5% | ±10% | ±15% | ±20% | ±25% | ±30% |
|---|---|---|---|---|---|---|
| 300 ms | 10 / 0 | 10 / 0 | 4 / 0 | 1 / 0 | 0 / 0 | 0 / 0 |
| 500 ms | 10 / 0 | 10 / 0 | 4 / 0 | 1 / 0 | 0 / 0 | 0 / 0 |
| 700 ms | 10 / 0 | 10 / 0 | 4 / 0 | 1 / 0 | 0 / 0 | 0 / 0 |
| 900 ms | 10 / 0 | 10 / 0 | 4 / 0 | 1 / 0 | 0 / 0 | 0 / 0 |

dwell input, no sentence pauses: Flag B fired / Flag A fired (10 seeds per cell)

| mean \ spread | ±5% | ±10% | ±15% | ±20% | ±25% | ±30% |
|---|---|---|---|---|---|---|
| 300 ms | 10 / 10 | 10 / 10 | 4 / 10 | 1 / 10 | 0 / 10 | 0 / 10 |
| 500 ms | 10 / 10 | 10 / 10 | 4 / 10 | 1 / 10 | 0 / 10 | 0 / 10 |
| 700 ms | 10 / 10 | 10 / 10 | 4 / 10 | 1 / 10 | 0 / 10 | 0 / 2 |
| 900 ms | 10 / 10 | 10 / 10 | 4 / 1 | 1 / 0 | 0 / 0 | 0 / 0 |

slow uneven input, steady slower space key (letters ±35%, 6 s pause before each sentence): Flag B fired (of which by the space-delay pattern alone) / Flag A fired (10 seeds per cell). Letter means where the space interval nears 1 s lose space intervals from the pattern sample (it drops gaps over 1 s), so their zeros are not protection.

| letter mean \ space key | space 2.3x ±15% | space 2.3x ±25% | space 2.5x ±15% | space 2.5x ±25% |
|---|---|---|---|---|
| 260 ms | 10 (10) / 0 | 9 (9) / 0 | 10 (10) / 0 | 10 (10) / 0 |
| 300 ms | 10 (10) / 0 | 8 (8) / 0 | 10 (10) / 0 | 9 (9) / 0 |
| 350 ms | 10 (10) / 0 | 5 (5) / 0 | 7 (7) / 0 | 0 (0) / 0 |
| 400 ms | 0 (0) / 0 | 0 (0) / 0 | 0 (0) / 0 | 0 (0) / 0 |

## Space-delay pattern and speed

Only the word-rhythm pattern is bounded by speed (under 250 ms). The space-delay pattern applies at any speed and raises Flag B alone. This table shows the recordings it flagged alone and how many of them a bound at the same speed would no longer flag (a recall cost on bots, a protection on honest input).

| Cohort | Role | Flag B fired by the space-delay pattern alone | of which pattern-sample median >= 250 ms | median range (ms) |
|---|---|---|---|---|
| Chrome markov humanizer | script | 81 | 27 | 184-340 |
| Chrome 2026-09-22 release runs (12 Markov + 12 personality) | script | 12 | 8 | 201-386 |
| slow uneven input, steady slower space key | honest | 98 | 98 | 281-393 |
| offline markov | script | 20 | 7 | 164-421 |

## Motor-CV estimators: cadence (Flag B score) vs pattern check

| Cohort | n with both | max abs difference | median abs difference |
|---|---|---|---|
| KUPA copying task (adapter) | 1004 | 0.023 | 0.000 |
| KUPA essay task (adapter) | 1000 | 0.023 | 0.000 |
| KUPA essays, ProseMirror replay | 151 | 0.016 | 0.000 |
| classroom pilot | 72 | 0.005 | 0.000 |
| Chrome markov humanizer | 81 | 0.000 | 0.000 |
| Chrome personality humanizer | 81 | 0.017 | 0.000 |
| Chrome 2026-09-22 release runs (12 Markov + 12 personality) | 24 | 0.000 | 0.000 |
| stress: human composition recipes (procedural + LLM) | 133 | 0.004 | 0.000 |
| stress: copy-typing recipes | 25 | 0.002 | 0.000 |
| stress: fixed-delay script recipes | 25 | 0.000 | 0.000 |
| stress: adversarial human scenarios | 2 | 0.000 | 0.000 |
| stress: adversarial humanized jittered bot | 1 | 0.000 | 0.000 |
| fixture: planner, 12-25 s before each sentence | 1 | 0.000 | 0.000 |
| fixture: accurate typist, 3-8 s between sentences | 1 | 0.000 | 0.000 |
| fixture: reviser by selection | 1 | 0.000 | 0.000 |
| fixture: L2 writer, mid-word pauses, few deletions | 1 | 0.000 | 0.000 |
| fixture: transcription, no pauses or fixes | 1 | 0.000 | 0.000 |
| fixture: transcription, 4 typo fixes per 100 | 1 | 0.000 | 0.000 |
| fixture: transcription, occasional glance | 1 | 0.004 | 0.004 |
| fixture: transcription, few pauses between words | 1 | 0.000 | 0.000 |
| T6 synthetic humans (60-129 wpm) | 200 | 0.000 | 0.000 |
| dwell input, 6 s pause before each sentence | 240 | 0.001 | 0.000 |
| dwell input, no sentence pauses | 240 | 0.001 | 0.000 |
| slow uneven input, steady slower space key | 160 | 0.003 | 0.000 |
| random-delay bot U(80,200) ms | 20 | 0.000 | 0.000 |
| random-delay bot U(100,300) ms | 20 | 0.000 | 0.000 |
| random-delay bot U(150,350) ms | 20 | 0.000 | 0.000 |
| random-delay bot U(200,400) ms | 20 | 0.000 | 0.000 |
| random-delay bot U(350,850) ms | 20 | 0.000 | 0.000 |
| offline robotic | 20 | 0.000 | 0.000 |
| offline profile:human | 20 | 0.000 | 0.000 |
| offline profile:expert | 20 | 0.000 | 0.000 |
| offline profile:nervous | 20 | 0.000 | 0.000 |
| offline profile:casual | 20 | 0.000 | 0.000 |
| offline markov | 20 | 0.000 | 0.000 |
| offline personality | 20 | 0.006 | 0.000 |

## Flag A pause-vote alternatives (count fired / assessed)

Closed form vs shipped decision: 3 mismatch(es) over 3688 assessed recordings (rounding of the reported features at a threshold).

| A1 pause vote | KUPA copy, dev | KUPA copy, eval (confirmation) | stress copy | KUPA essays, dev | KUPA essays, eval (confirmation) | KUPA replay | classroom | stress honest | dwell, no sentence pauses | other synthetic honest | meets the bar |
|---|---|---|---|---|---|---|---|---|---|---|---|
| shipped: 1.2 s pauses < 0.6 per 100 chars | 65/730 | 27/274 | 7/25 | 0/728 | 0/272 | 0/151 | 0/73 | 0/135 | 193/240 | 0/604 | (shipped) |
| 1.2 s pauses < 0.8 per 100 | 93/730 | 34/274 | 8/25 | 0/728 | 0/272 | 0/151 | 0/73 | 5/135 | 198/240 | 0/604 | no |
| 1.2 s pauses < 1 per 100 | 117/730 | 47/274 | 8/25 | 0/728 | 0/272 | 0/151 | 0/73 | 9/135 | 200/240 | 265/604 | no |
| 1.2 s pauses < 1.2 per 100 | 146/730 | 57/274 | 9/25 | 3/728 | 0/272 | 2/151 | 0/73 | 16/135 | 206/240 | 294/604 | no |
| 1.2 s pauses < 1.5 per 100 | 171/730 | 62/274 | 9/25 | 4/728 | 1/272 | 2/151 | 0/73 | 18/135 | 207/240 | 311/604 | no |
| 2 s pauses < 0.6 per 100 | 198/730 | 80/274 | 16/25 | 2/728 | 2/272 | 1/151 | 0/73 | 35/135 | 240/240 | 0/604 | no |
| 2 s pauses < 0.8 per 100 | 230/730 | 90/274 | 17/25 | 6/728 | 4/272 | 2/151 | 0/73 | 54/135 | 240/240 | 0/604 | no |
| 2 s pauses < 1 per 100 | 247/730 | 96/274 | 18/25 | 12/728 | 4/272 | 3/151 | 0/73 | 64/135 | 240/240 | 402/604 | no |
| 3 s pauses < 0.5 per 100 | 277/730 | 101/274 | 22/25 | 8/728 | 2/272 | 1/151 | 0/73 | 72/135 | 240/240 | 197/604 | no |
| 3 s pauses < 0.7 per 100 | 301/730 | 109/274 | 24/25 | 22/728 | 5/272 | 5/151 | 0/73 | 72/135 | 240/240 | 197/604 | no |
| pauses >= max(1.2 s, 6x own median gap) < 0.6 per 100 | 65/730 | 27/274 | 16/25 | 0/728 | 0/272 | 0/151 | 0/73 | 22/135 | 240/240 | 0/604 | no |
| pauses >= max(1.2 s, 6x own median gap) < 0.8 per 100 | 94/730 | 34/274 | 16/25 | 0/728 | 0/272 | 0/151 | 0/73 | 37/135 | 240/240 | 0/604 | no |
| pauses >= max(1.2 s, 8x own median gap) < 0.6 per 100 | 77/730 | 29/274 | 21/25 | 0/728 | 0/272 | 0/151 | 0/73 | 48/135 | 240/240 | 60/604 | no |
| pauses >= max(1.2 s, 8x own median gap) < 0.8 per 100 | 113/730 | 40/274 | 22/25 | 0/728 | 0/272 | 0/151 | 0/73 | 57/135 | 240/240 | 60/604 | no |
| pauses >= max(1.2 s, 10x own median gap) < 0.6 per 100 | 127/730 | 45/274 | 24/25 | 0/728 | 0/272 | 0/151 | 0/73 | 64/135 | 240/240 | 120/604 | no |
| 2 s pauses at word/sentence boundaries < 0.3 per 100 | 219/730 | 83/274 | 19/25 | 5/728 | 0/272 | 0/151 | 0/73 | 18/135 | 240/240 | 0/604 | no |
| 2 s pauses at word/sentence boundaries < 0.5 per 100 | 260/730 | 105/274 | 24/25 | 12/728 | 3/272 | 3/151 | 0/73 | 43/135 | 240/240 | 0/604 | no |
| 2 s pauses at word/sentence boundaries < 0.7 per 100 | 291/730 | 118/274 | 25/25 | 28/728 | 8/272 | 7/151 | 1/73 | 64/135 | 240/240 | 0/604 | no |
| shipped, or 1.2 s < 1.0 and deleted chars < 1.0 per 100 | 65/730 | 27/274 | 8/25 | 0/728 | 0/272 | 0/151 | 0/73 | 0/135 | 200/240 | 265/604 | no |
| shipped, or 1.2 s < 1.5 and boundary 2 s pauses < 0.2 per 100 | 152/730 | 52/274 | 9/25 | 0/728 | 0/272 | 0/151 | 0/73 | 1/135 | 207/240 | 0/604 | no |
| shipped, or 1.2 s < 1.0 and boundary 2 s pauses < 0.3 per 100 | 116/730 | 47/274 | 8/25 | 0/728 | 0/272 | 0/151 | 0/73 | 5/135 | 200/240 | 0/604 | no |
| shipped, or 1.2 s < 1.0 and own median gap < 250 ms | 117/730 | 47/274 | 7/25 | 0/728 | 0/272 | 0/151 | 0/73 | 7/135 | 193/240 | 0/604 | no |

Adoption bar: more recall on the KUPA copying development split, and no honest development-split or synthetic group (KUPA essays, dev, KUPA replay, classroom, stress honest, dwell, no sentence pauses, other synthetic honest) fired more often than under the shipped vote. The evaluation-split columns are not part of the bar; they confirm an adopted vote, measured after selection. Alternatives meeting it: none, so the shipped rule is kept.
