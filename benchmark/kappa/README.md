# Per-character agreement with a second automated reader (Cohen's κ)

**What this is.** A consistency check on the engine's per-character labels for
the 30 synthetic essays. It is not an independent ground truth, not human
inter-annotator agreement, and not an accuracy estimate on real writing.

**Where the evidence comes from.** `scripts/stress/kappa-dump.ts` builds the
evidence pack from the recipe's own segments (the generator's text for each
paste and Ask-AI insert, with the generator's cited / uncited / AI label). It
does not read it back from the recorded event log. The adjudicator is therefore
given the generator's answer about *what* was pasted or inserted and *how it
is categorised*; the only thing withheld is *where* in the final text each item
ended up. An earlier version of this file called that "independent of the
generator". It is not.

**The adjudicators were LLM agents, not people.** No human annotated these
essays. Each adjudicator was a language-model agent given one essay's blind
file. The essays themselves are LLM-authored recipes, not student writing.

**A plain string search does the same job.** Looking up each evidence text in
the final text with an exact substring search, and labelling the match with the
evidence's own category, reproduces the engine's labels on all 39,976
characters (agreement 1.0, no evidence item unmatched; run
`python3 benchmark/kappa/search_baseline.py`).
That is higher than the LLM adjudicators' 0.9941, and 31 of their 49 spans are
exactly a search hit. So the κ below mostly measures how well an LLM reader
performs a substring search.

**What the check does show.** After each recipe is replayed through the real
editor build path (typing with simulated in-flight corrections, pastes and
Ask-AI inserts; these 30 recipes contain no deliberate deletion, trimming or
moving of pasted text), the engine's labels land on the same characters where the supplied texts actually
sit in the final document. A mapping bug that shifted or dropped labels would
show up here. **What it does not show:** that the engine attributes text
correctly when no one supplies the list of pasted and inserted texts, or
anything about writing by real students.

## Protocol
1. `scripts/stress/kappa-dump.ts` builds each of the 30 LLM-authored recipes
   through the real engine and emits, per essay: the final `text`, the engine's
   per-character category string `engine` (T/A/C/U), and an `evidence` pack
   taken from the recipe's segments (paste texts with cited/uncited status,
   Ask-AI inserts) in **shuffled order, with no positions**. `docs/` keeps
   `engine`; `blind/` strips it.
2. 30 LLM-agent adjudicators (one per essay, one pass each, no second rater),
   each **blind to `engine`**, locate each
   evidence item in the text and label spans ai / cited / uncited; everything
   uncovered is implicitly typed. Output: `adjudications.json`.
3. `score.py` maps adjudicator spans to a per-character label string and
   computes Cohen's κ against `engine`, pooled over all characters (engine
   `residual` positions excluded).

## Result (`python3 score.py adjudications.json`)
- 30 docs, **39,976 characters**
- observed agreement **0.9941**, chance **0.4872**, **Cohen's κ = 0.9884**
- The residual is dominated by ONE adjudicator error (`llm-sanctioned_ai-2`:
  an AI-inserted passage labeled "uncited" by the judge, against the
  generator's own label; see confusion cell A→U = 219).

The adjudication was done once, in July 2026, and has not been repeated.

Reproduce the scoring: `npx tsx scripts/stress/kappa-dump.ts && python3 benchmark/kappa/score.py benchmark/kappa/adjudications.json`.
`kappa-dump.ts` rewrites `docs/` (text, evidence and the engine's labels) from
the current engine; on 2026-12-05 it reproduced the committed files unchanged.
`blind/` holds the same files without `engine`, as the adjudicators received
them, and `adjudications.json` is their output. The adjudication prompt is not
part of this repository, so the adjudication step itself cannot be re-run from
here.
