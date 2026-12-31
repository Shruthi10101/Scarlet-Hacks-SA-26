# Phase 3D · Streaming-aware supervision

**Stop after this experiment.** On URFD development data, two additional detected fall sequences came with 13 additional false-positive sequences. F1 declined on all three comparisons. Keep the candidate offline. No safety, generalization or emergency-response claims.

## Evidence and design

[CAUCAFall v5](https://data.mendeley.com/datasets/7w7fccy7ky/5) describes manually assigned fall/non-fall frame labels. The previously approved [derived keypoints](https://huggingface.co/datasets/khoadole/CAUCAFall-17-keypoints) have an is_fall field. See [3B](phase-3b-supervised-evaluation.md) for provenance and version differences. Matching names and catalog positions cannot establish exact agreement with original annotations. The CSV contains no verified physical onset time. Sorted by within-recording frame number, 50 daily activities stayed zero, 49 fall recordings switched from zero to one and one switched back to zero. Only 49 fall clips had an adjacent first transition. A gap at that boundary disqualifies supervision.

The [fixed protocol](../my-react-app/evaluation/phase3d/protocol.md) uses these flags as weak supervision. The 500 ms positive interval is an experimental design choice. Frame flags and activity names never enter the predictor. Training uses 124 eligible positive windows from 26 recordings and 2,051 negative windows from 30 daily activities across six participants. Four training falls contributed no usable positive windows. Other fall-clip windows remain unlabeled, including preparatory motion. Overlapping windows are correlated. Equal recording and class weighting limits domination by long clips. Drop constant training columns before weighted scaling to avoid round-off in zero variances. No threshold search or model export.

Both paths use the frozen Phase 3C causal implementation and training-only imputation. For CAUCAFall the last grid index at or before each 100 ms tick uses nominal 23 fps. The COCO coordinates pass through inverse index mapping with assumed visibility for present joints. No actual visibility measurement exists there. URFD uses the existing MediaPipe observations. The frozen ONNX model reproduced all 3C URFD counts. The candidate uses scikit-learn. The comparison changes supervision, window distribution and training weights together.

## Sequence results

Recall excludes unscorable falls. Coverage includes every fall. Abstentions are falls / daily activities. Any confirmed event within a positive recording earns sequence credit. Counts are TP / TN / FP / FN. [Machine-readable results](../my-react-app/evaluation/phase3d/results.json).

| Group | Model | Counts | Recall | Specificity | Precision | F1 | Abstentions | Coverage |
|---|---|---|---:|---:|---:|---:|---|---:|
| Validation 7–8 | 3C | 8 / 10 / 0 / 2 | 80% | 100% | 100% | .889 | 0 / 0 | 8/10 |
| Validation 7–8 | 3D | 9 / 8 / 2 / 1 | 90% | 80% | 81.82% | .857 | 0 / 0 | 9/10 |
| Reused holdout 9–10 | 3C | 7 / 10 / 0 / 3 | 70% | 100% | 100% | .824 | 0 / 0 | 7/10 |
| Reused holdout 9–10 | 3D | 8 / 8 / 2 / 2 | 80% | 80% | 80% | .800 | 0 / 0 | 8/10 |
| URFD development | 3C | 15 / 36 / 4 / 11 | 57.69% | 90% | 78.95% | .667 | 4 / 0 | 15/30 |
| URFD development | 3D | 17 / 23 / 17 / 9 | 65.38% | 57.50% | 50% | .567 | 4 / 0 | 17/30 |

Four candidate first events in each CAUCAFall comparison group preceded the observed positive transition, versus zero for 3C. Annotation delay and unrelated motion remain possible explanations. A missing adjacent transition prevents that check. Sequence credit alone cannot prove timely event detection. The two-person groups have been evaluated previously. URFD is development data and UP-Fall remained sealed. No paired extractor comparison, continuous false-alert rate or independent evaluation.

## Integration boundary

Use evaluation/phase3d/session.js only in an opt-in experimental host. Pass openExperiment opaque subjectId and sourceId, consent=true and a makeWorker factory for the privately provisioned Phase 3C module worker with its local assets. Await observe serially with those identifiers, current consent, returned sessionId, source t in ms, width, height and 33 landmarks or null. Use display for experimental state and observation for optional review against the [v1 contract](../my-react-app/evaluation/phase3c/observation.schema.json). Validate the full schema and deduplicate IDs at ingestion before any future backend use. No automatic transmission. Never route to alarms.

Immediately call close on withdrawal, replacement, reset or unmount even when no frame arrives. The host owns tracker disposal and identity confirmation. Start a fresh tracker and session on restart. Tests use the actual stream with simulated inference and worker messaging. Browser asset provisioning, live frontend lifecycle and backend transport remain outside this study. The study reuses the state machine for both score arrays and discards event objects after reading timestamps. Only frozen 3C is supported by the integration boundary.

## Reproduction

From my-react-app with existing verified local 3B and 3C caches, run the following. The study reads local data only and prints aggregate JSON. No fitted weights or per-recording predictions are persisted.

```sh
python3 -B evaluation/phase3d/test_study.py
node --test tests/phase3d.test.js
evaluation/.local/phase3b/venv/bin/python -B -W error evaluation/phase3d/study.py | diff - evaluation/phase3d/results.json
```
