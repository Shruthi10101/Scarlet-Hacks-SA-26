# Phase 3C · Experimental edge inference

**Development only.** The frozen [Phase 3B logistic model](phase-3b-supervised-evaluation.md) achieved **50% overall fall detection coverage (15/30)** on URFD, including four unscorable falls in the denominator. **Conditional recall was 57.69% (15/26 scorable falls)** with 11 scored misses. This experiment provides no emergency protection or evidence for safety monitoring. The production detector, UI and backend remain unchanged.

## Adapter and time base

The old URFD observations retain shoulders, hips and knee heights. To recover other joints we replayed the same 70 cached cam0 previews with MediaPipe Tasks Vision 0.10.34 Pose Landmarker Lite in VIDEO mode, one pose, right 320×240 RGB panel, every 100 ms. The shared projection matched all 4,004 archived samples exactly, including 809 absent poses. This verifies repeatability with one extractor. Paired testing requires the source estimator and MediaPipe on identical footage before integration.

In COCO order use MediaPipe nose 0, eyes 2/5, ears 7/8, shoulders 11/12, elbows 13/14, wrists 15/16, hips 23/24, knees 25/26 and ankles 27/28, anatomical left then right. Multiply normalized x and y by the unmirrored image width and height separately. Ignore z. Require finite mapped coordinates and visibility, torso visibility ≥0.65 and shoulder-to-hip midpoint distance ≥3.5% of image height. Peripheral joints can still be unreliable. Reuse the frozen 21-feature extractor with body-relative motion and timestamp-based horizons. Missing poses remain null. MediaPipe landmark visibility gates quality only. The source person detection confidence is unavailable and receives its training median. This loses its information.

## Causal protocol v1

At each increasing source timestamp take only the preceding 1,600 ms including now. Downsample to 10 Hz before submission. Spacing below 80 ms is rejected, bounding storage at 21 samples by default or 126 at the configurable maximum of 10 seconds. Minimum window is 1,200 ms. Require full elapsed warm-up and ≥80% duration covered by adjacent tracked pairs. A missing sample breaks smoothing and confirmation. Gaps over 200 ms reset history. Explicit interruption clears history and keeps the duplicate latch on an idle stream. Interrupting a busy worker retires it.

Smooth positive-class scores with an exponential average (α 0.5, initialized from first score). Emit once after ≥0.70 for 200 ms. Rearm after ≤0.40 for 500 ms. Model inputs exclude IDs, labels, future poses, clip length and boundary markers. The harness opens one session per recording. Real continuous use across activities and false events per hour remain untested.

Use a new worker and tracker with fresh opaque IDs on subject/source change, consent withdrawal or reset. Close the old pair first. Caller confirmation of identity is required since a single pose tracker cannot recognize subject switches. The worker accepts one request at a time, verifies model and preprocessing digests and rejects failures. Close releases the session or terminates pending work. The [event contract](../my-react-app/evaluation/phase3c/observation.schema.json) records media time in milliseconds, trailing window, evidence onset, confirmation time, coverage, tracking, version identifiers and an uncalibrated score. Consumers should deduplicate by event ID. No transport or backend writes.

## Development findings

[Aggregate results](../my-react-app/evaluation/phase3c/results.json) include all feature quartiles and descriptive Wilson intervals. Credit Kwolek and Kepski for [URFD](https://fenix.ur.edu.pl/mkepski/ds/uf.html). Retain academic noncommercial restrictions and see Phase 3B for CAUCAFall attribution and licensing. No footage, poses, individual predictions or model files belong in Git.

| Median | CAUCAFall training clips (60) | URFD clips (70) | URFD eligible windows (1,740) |
|---|---:|---:|---:|
| Missing fraction | 0 | .143 | 0 |
| Torso angle q90 (degrees) | 51.953 | 33.670 | 10.889 |
| Aspect | .768 | 1.081 | .530 |
| Knee angle q10 (degrees) | 108.107 | 77.636 | 146.112 |
| Rotation over 1,200 ms | 33.827 | 24.127 | 4.981 |
| Shoulder drop over 1,200 ms | 1.245 | 1.250 | .242 |
| Person score | .784 | unavailable | unavailable |

Overlapping windows favor longer well-tracked segments. Camera, activity mix, extractor and complete-clip training versus short windows all confound the comparison.

3,017 samples passed tracking (75.35%). Of 4,004 ticks, 987 were unavailable, 755 warming up, 522 under coverage and 1,740 scored including 138 latched. Native CPU ONNX on independently sliced batch windows matched browser raw scores within 1.50×10⁻⁷ with zero threshold disagreements. Both paths share the feature formulas.

167 windows at or above the raw threshold yielded 19 events. Count any event as a positive clip, scored clips without events as negative, and unscored clips separately. On 66 scored clips TP/TN/FP/FN were 15/36/4/11. Precision 78.95%, conditional recall 57.69% (15/26), specificity 90%, F1 0.667. Six missed falls briefly met the raw threshold without confirmed evidence and five stayed below. False positives involved two floor-lying activities, one squat and one sit using [secondary activity groupings](https://annals-csis.org/Volume_11/drp/pdf/405.pdf#page=4). Four additional falls were unscorable. These correlated recordings cannot establish generalization.

## Browser benchmark

Headless Chrome 159.0.8154.113 on Apple M1, macOS 15.6.1. ONNX Runtime Web 1.23.2 single-thread WASM in a module worker. Separate classic worker variant transfers ImageBitmap to MediaPipe. Each configuration processed the same two cached previews (adl-01 and fall-01), 104 frames, 50 scored, identical timestamps, availability and scores. Times in ms are median / p95.

| Stage | Main-thread pose | Worker pose |
|---|---:|---:|
| Crop through pose result | 46.6 / 56.1 | 47.4 / 56.3 |
| Dispatch through response, scored only | 0.9 / 1.8 | 0.8 / 1.4 |
| Crop through decision, all ticks | 47.3 / 66.0 | 48.4 / 61.4 |
| Including local video seek | 191.1 / 306.3 | 191.0 / 316.0 |
| Classifier worker startup, two runs | 457.8 and 360.4 | 452.6 and 316.8 |

Three post-seek ticks exceeded 100 ms in each run. Moving pose computation off the UI thread retained similar processing time. Page heap sampled peaks were 15.81 and 1.93 MB respectively, excluding worker, WASM and native memory. UI responsiveness, total memory, camera latency, other browsers and sustained mobile performance remain unmeasured. Phase 3B isolated ONNX inference took 0.027 / 0.041 ms per call using batch means. Pose dominates processing. Corrupt model bytes were rejected in Chrome.

## Frozen UP-Fall pilot, blocked before retrieval

Reserve participants 6–17 because of previous derivative exposure for 1–5. The [university inventory](https://sites.google.com/up.edu.mx/har-up/p%C3%A1gina-principal) and [Martínez-Villaseñor et al., Sensors 2019](https://doi.org/10.3390/s19091988) describe public access and citation. Explicit RGB reuse permission remains unclear. Four HEAD responses indicated binary files and four returned HTML. Metadata suggests 2,459,531,821 bytes total. No archive downloaded, no scores, no independent validation.

[Locked manifest](../my-react-app/evaluation/phase3c/up-manifest.json) pins the model, preprocessing, thresholds and public URL digests. Subjects 6, 9, 13, 17, camera 1, trial 1, activities 1 (fall) and 8 (daily activity). Require verified private research permission and direct access within 2.46 GB. Before scoring record local archive checksums and verify timestamps and camera identity. Stop on mismatch or missing records. No substitutions. Use full RGB frames at native aspect, latest preceding or coincident frame on each 100 ms tick, missing if older than 100 ms, fresh tracker and stream per recording. Use causal v1 above and identical clip aggregation including abstentions and all-fall yield. Join labels only after inference. No tuning or extrapolation to other activities.

## Local reproduction

From my-react-app, follow the [URFD](../my-react-app/evaluation/ur/README.md) and [Phase 3B](../my-react-app/evaluation/phase3b/README.md) setup under applicable terms. Keep all private inputs and intermediate results in ignored evaluation/.local. Set CHROME to the browser executable if needed. Capture skips cached records. Replay checks recorded browser and input versions.

```sh
node --test tests/phase3c.test.js
node evaluation/phase3c/run.js capture
node evaluation/phase3c/run.js fault
node evaluation/phase3c/run.js replay
node evaluation/phase3c/run.js bench
node evaluation/phase3c/run.js offload
node evaluation/phase3c/analyze.js
evaluation/.local/phase3b/venv/bin/python -B evaluation/phase3c/parity.py
```

Only the final command prints the shareable aggregate report. The optional up_inventory.py checks public metadata separately and never scores or retrieves video payloads.
