#!/usr/bin/env python3
"""Plain string-search baseline for the agreement study.

For each essay in docs/, look up every evidence text in the final text with an
exact substring search and label the match with the evidence's own category
(ai_insert -> A, cited paste -> C, uncited paste -> U); everything else is
typed (T). Compare the result with the engine's per-character labels.

  python3 benchmark/kappa/search_baseline.py

No model is involved. If this agrees with the engine about as well as the LLM
adjudicators do, the adjudication adds little beyond a substring search.
"""
import glob
import json
import os

here = os.path.dirname(os.path.abspath(__file__))
total = same = missing = docs = 0
for path in sorted(glob.glob(os.path.join(here, 'docs', '*.json'))):
    with open(path, encoding='utf-8') as fh:
        doc = json.load(fh)
    text, engine = doc['text'], doc['engine']
    labels = ['T'] * len(text)
    for ev in doc['evidence']:
        code = 'A' if ev['kind'] == 'ai_insert' else ('C' if ev.get('cited') else 'U')
        needle = ev['text']
        at = text.find(needle)
        if at < 0:
            at = text.find(needle.strip())
            needle = needle.strip()
        if at < 0:
            missing += 1
            continue
        for i in range(at, at + len(needle)):
            labels[i] = code
    docs += 1
    for mine, theirs in zip(labels, engine):
        if theirs == 'R':
            continue
        total += 1
        same += mine == theirs
print(f'{docs} docs, {total} characters')
print(f'agreement with the engine: {same}/{total} = {same / total:.4f}')
print(f'evidence items not found by exact search: {missing}')
