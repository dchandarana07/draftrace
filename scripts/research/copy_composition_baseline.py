"""Exploratory paired-task baseline; no model is exported to the product.

python3 scripts/research/copy_composition_baseline.py \
  .tmp/typing-study-20260922 .tmp/copy-composition.json
Requires numpy, scikit-learn. Uses existing public KUPA timing adapters, not
faithful revision reconstruction. Raw text/identifiers remain local. The task
label is a research condition, never a misconduct label. CC BY-NC-SA 4.0 data.
"""
import collections
import hashlib
import json
import math
import pathlib
import sys

import numpy as np
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import balanced_accuracy_score, confusion_matrix, roc_auc_score
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler

FEATURES = ["log_gap_median", "log_gap_p90", "pause_fraction_2s", "boundary_pause_fraction_2s", "deletion_events_per_100_inserted", "position_jumps_per_100_inserted", "log_inserted_chars", "log_duration_ms"]


def features(events, limit=None):
    """Position jumps / deletes are adapter proxies, not semantic revisions."""
    gaps, boundary_gaps = [], []
    inserted = deletions = jumps = 0
    previous_time = previous_position = None
    previous_text = ""
    start = end = None
    for ts, source, delta, text, position in events:
        if start is None:
            start = ts
        end = ts
        if source != 'input':
            previous_time = previous_position = None
            previous_text = ""
            continue
        if delta < 0:
            deletions += 1
        if text:
            inserted += len(text)
            if previous_time is not None:
                gap = ts - previous_time
                if 1 <= gap < 180000:
                    gaps.append(gap)
                    if previous_text and previous_text[-1].isspace():
                        boundary_gaps.append(gap)
            if position is not None and previous_position is not None and abs(position - previous_position) > 12:
                jumps += 1
            previous_time = ts
            previous_position = position + len(text) if position is not None else None
            previous_text = text
        else:
            previous_time = previous_position = None
            previous_text = ""
        if limit is not None and inserted >= limit:
            break
    if inserted < (limit or 150) or len(gaps) < 100:
        return None
    a = np.array(gaps)
    return [float(np.log1p(np.median(a))), float(np.log1p(np.quantile(a, .9))), float(np.mean(a >= 2000)),
            float(np.mean(np.array(boundary_gaps) >= 2000)) if boundary_gaps else 0.,
            100 * deletions / inserted, 100 * jumps / inserted,
            math.log1p(inserted), math.log1p(max(0, end-start))]


def fit_evaluate(rows, columns):
    train = [r for r in rows if r['split'] == 'development']
    test = [r for r in rows if r['split'] == 'evaluation']
    x_train = np.array([r['x'] for r in train])[:, columns]
    x_test = np.array([r['x'] for r in test])[:, columns]
    y_train, y_test = np.array([r['y'] for r in train]), np.array([r['y'] for r in test])
    assert not {r['id'] for r in train} & {r['id'] for r in test}
    model = make_pipeline(StandardScaler(), LogisticRegression(C=1.0, class_weight='balanced', max_iter=2000, random_state=17))
    model.fit(x_train, y_train)
    p = model.predict_proba(x_test)[:, 1]
    p_dev = model.predict_proba(x_train)[:, 1]
    # Development-only threshold. The strict comparison handles ties explicitly.
    threshold = float(np.quantile(p_dev[y_train == 0], .95, method='higher'))
    conservative = p > threshold
    pred = p >= .5
    tn, fp, fn, tp = confusion_matrix(y_test, conservative, labels=[0, 1]).ravel()
    # Paired task rows must travel together in bootstrap, never independently.
    people = sorted({r['id'] for r in test})
    indices = {person: [i for i, r in enumerate(test) if r['id'] == person] for person in people}
    rng = np.random.default_rng(20261017)
    aucs = []
    for _ in range(500):
        chosen = rng.choice(people, len(people), replace=True)
        ix = [i for person in chosen for i in indices[person]]
        aucs.append(roc_auc_score(y_test[ix], p[ix]))
    return {'features': [FEATURES[i] for i in columns], 'development_people': len({r['id'] for r in train}),
            'evaluation_people': len(people), 'development_recordings': len(train), 'evaluation_recordings': len(test),
            'auroc': float(roc_auc_score(y_test, p)), 'auroc_paired_bootstrap_95_interval': [float(v) for v in np.quantile(aucs, [.025, .975])],
            'balanced_accuracy_at_0_5': float(balanced_accuracy_score(y_test, pred)),
            'confusion_at_0_5_rows_composition_copy_columns_composition_copy': confusion_matrix(y_test, pred, labels=[0, 1]).tolist(),
            'development_95th_percentile_composition_threshold': threshold,
            'evaluation_at_development_threshold': {'composition_false_flags': int(fp), 'composition_total': int(tn+fp), 'copy_flags': int(tp), 'copy_total': int(tp+fn)}}


def main():
    base, output = map(pathlib.Path, sys.argv[1:3])
    full, prefix = [], []
    source_hashes = {}
    counts = collections.Counter()
    for task in (1, 2):
        path = base / f'kupa-task{task}.jsonl'
        digest = hashlib.sha256()
        with path.open() as handle:
            for line in handle:
                digest.update(line.encode())
                s = json.loads(line)
                counts[f'task_{task}_recordings'] += 1
                for target, limit in ((full, None), (prefix, 600)):
                    x = features(s['events'], limit)
                    if x is not None:
                        target.append({'id': s['id'], 'split': s['split'], 'y': int(task == 1), 'x': x})
        source_hashes[path.name] = digest.hexdigest()
    def paired(rows):
        counts = collections.Counter(r['id'] for r in rows)
        return [r for r in rows if counts[r['id']] == 2]
    full, prefix = paired(full), paired(prefix)
    experiments = {
        'whole_recording_timing_and_revision_proxies': fit_evaluate(full, list(range(6))),
        'whole_recording_timing_only': fit_evaluate(full, list(range(4))),
        'whole_recording_revision_proxies_only': fit_evaluate(full, [4, 5]),
        'whole_recording_amount_duration_controls': fit_evaluate(full, [6, 7]),
        'first_600_inserted_chars_timing_and_revision_proxies': fit_evaluate(prefix, list(range(6))),
    }
    result = {
        'purpose': 'Exploratory copy-task versus composition-task discrimination; no misconduct labels, exported weights or deployed classifier.',
        'source': 'https://huggingface.co/datasets/ALTACambridge/KUPA-KEYS', 'license': 'CC BY-NC-SA 4.0',
        'source_hashes': source_hashes, 'script_sha256': hashlib.sha256(pathlib.Path(__file__).read_bytes()).hexdigest(),
        'split': 'Existing 2026-09-22 participant split: SHA-256 public identifier prefix modulo 3 == 0 is evaluation, except 151 historically inspected people assigned development. Both tasks remain together.',
        'model': 'StandardScaler + LogisticRegression(C=1, balanced classes, no feature/threshold tuning against evaluation)',
        'counts': dict(counts), 'experiments': experiments,
        'limitations': [
            'KUPA task labels are observed study conditions, not proof of original thought or plagiarism.',
            'Task, genre, length, duration, copying source and order can confound the comparison; a new matched same-editor study is required.',
            'Existing adapters approximate deletion/navigation from keyboard events. They cannot evaluate actual removed spans or the new replay-based revision module.',
            'Participants are disjoint across splits, but this corpus and evaluation partition were used previously for automation research; this is not a new external validation set.',
            'All five prespecified descriptive experiments are reported; no winning model is selected for deployment.',
            'Scores are uncalibrated task-discrimination scores. No estimated individual misconduct probability.',
            'Eligibility requires both paired tasks; report eligible counts rather than treating excluded participants as correct classifications.',
            'Paired bootstrap intervals reflect sampling within this corpus, not uncertainty about domain transfer.',
            'No raw text, participant identifiers or trained coefficients are written to the aggregate report.',
        ],
    }
    output.write_text(json.dumps(result, indent=2) + '\n')
    print(json.dumps({'counts': dict(counts), 'experiments': experiments}, indent=2))


if __name__ == '__main__':
    main()
