# Phase 3 · External evaluation of two fall-like transition rules

**The temporal rule eliminated 22 observed false positives but missed 21 additional staged falls.** It detected 8 of 30 falls. The original detected 29. F1 decreased from 0.716 to 0.421. This benchmark does not support an overall performance improvement.

## Results on recorded activities

Both rules classified all 70 clips, so the common and individual sets are identical. There were no unusable clips, no inference exceptions and zero sequence abstentions for either class. All 70 passed the panel check. The two confusion matrices share the same row totals.

| Ground truth | Original positive | Original negative | Temporal positive | Temporal negative |
|---|---:|---:|---:|---:|
| Fall (30) | 29 TP | 1 FN | 8 TP | 22 FN |
| ADL (40) | 22 FP | 18 TN | 0 FP | 40 TN |

| Sequence metric | Original | Temporal |
|---|---:|---:|
| Precision | 56.9% (43.3–69.5) | 100% (67.6–100) |
| Recall | 96.7% (83.3–99.4) | 26.7% (14.2–44.4) |
| F1 | 0.716 | 0.421 |
| Specificity | 45.0% (30.7–60.2) | 100% (91.2–100) |
| False-positive rate | 55.0% (39.8–69.3) | 0% (0–8.8) |
| Usable pose samples | 3,195/4,004 (79.8%) | 3,017/4,004 (75.3%) |
| Missing or rejected samples | 809 | 987 |

Parentheses for sequence proportions give descriptive 95% Wilson intervals. These assume independent trials and may be too narrow for repeated participants. F1 and correlated frame availability are reported as point estimates. Only eight temporal alerts support its precision estimate. Zero observed false positives remains compatible with nonzero error. The staged class mix also shapes precision.

Both rules detected the same eight falls, only the original detected another 21, and both missed one. Among ADLs the rules agreed on 18 negatives. Relative to the original, specificity increased 55 percentage points and recall decreased 70 points. No threshold changes were made after this result.

## Error analysis

The official class labels determine all performance statistics. For descriptive subgroups only, [Table I of the published URFD activity breakdown](https://annals-csis.org/Volume_11/drp/pdf/405.pdf#page=4) maps matching accelerometer sequence numbers to activities. These secondary categories were not independently re-annotated.

| Daily activity | Clips | Original false positives | Temporal false positives |
|---|---:|---:|---:|
| Lying on floor | 11 | 11 | 0 |
| Lying on bed | 5 | 2 | 0 |
| Sitting | 9 | 2 | 0 |
| Bending | 3 | 3 | 0 |
| Squatting | 12 | 4 | 0 |

Ordinary lying accounted for 13 of 22 original false positives. In 12 of the 22, no accepted torso ever reached the temporal horizontal angle. A small signed vertical separation can occur during bending, foreshortening or unreliable tracking. The data cannot distinguish these causes for each clip.

Of the 22 temporal misses, 10 never reached accepted horizontal orientation, 10 reached it but never maintained a continuous 750 ms hold, and two showed a long enough horizontal segment without satisfying the complete event sequence. Three short-hold clips ended while horizontal, so additional follow-through is unknown. Thirteen misses never entered the transition candidate state. The following observations overlap.

- **Tracking and occlusion.** All eight temporal true positives had complete temporal tracking. Seventeen misses had at least one absent pose and 11 had an internal tracking gap bracketed by valid poses. Five missed despite complete tracking. Of the 4,004 sample requests, 809 returned no pose. Another 178 failed the torso scale floor and none failed visibility among returned poses. The benchmark lacks frame-level occlusion annotations. Missing poses cannot establish occlusion as the cause.
- **Slow or ambiguous transitions.** In one original false positive the interval from the most recent upright observation to the first horizontal observation exceeded 1.3 s without a gap. No temporal miss met that particular delay proxy. It cannot diagnose slow descent through interrupted tracking. A long horizontal segment alone supplies no proof of a qualifying preceding drop.
- **Landmark stability.** An exploratory check found no consecutive valid torso angle jumps of at least 45° per 100 ms among the temporal misses or original false positives. Eight temporal misses had at least one too-short projected torso. Smaller jitter, motion along the view axis and instability across tracking gaps remain possible. These diagnostics did not change the rules.
- **Camera angle.** The single shared view permits a paired comparison. No estimate of robustness to changing camera angle or a ceiling view follows from these results.

The strongest follow-up question is why the temporal detector loses evidence around transitions. Collect synchronized, onset-labeled multi-view examples with independent subjects and enough post-event video before proposing new thresholds.

## Study design

This is an external benchmark with recorded, staged activities, conducted by the project team. Both rules were frozen before evaluation. Neither was trained or tuned on URFD. See the [protocol and source hashes](../my-react-app/evaluation/ur/protocol.md), [runner and acquisition guide](../my-react-app/evaluation/ur/README.md) and [aggregate JSON](../my-react-app/evaluation/ur/aggregate.json).

### Data and rights

On December 23, 2026 the [University of Rzeszów index](https://fenix.ur.edu.pl/mkepski/ds/uf.html) listed 30 staged falls and 40 activities of daily living (ADLs). All 70 camera-0 MP4s were downloaded, totaling 96,963,523 bytes with 70 distinct SHA-256 digests. Camera 1 is only supplied for falls. Using it would mix camera placement with the class label and duplicate events. The raw RGB archives, depth archives and accelerometer records were not used. An ignored local manifest records source URLs, class labels, file sizes, checksums, model and null participant IDs.

Credit to the University of Rzeszów dataset creators. B. Kwolek and M. Kepski, *Human fall detection on embedded platform using depth maps and wireless accelerometer*, Computer Methods and Programs in Biomedicine 117(3), 489–501 (2014). The authors specify noncommercial academic use and [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/). The evaluation extracts RGB panels, computes pose features and summarizes predictions. Only aggregate figures are included here, under the same terms. No permission for commercial use is inferred.

### Frozen comparison

| Method | Verified execution path |
|---|---|
| Original | The [historical monitoring hook](https://github.com/Shruthi10101/Scarlet-Hacks-SA-26/blob/003b64a40c3bd935451e909a35e597a6f3244cec/my-react-app/src/cv/types/usePoseMonitor.js#L99-L102) fires when orientation equals lying. The runner imports the unchanged getBodyOrientation function. Signed mean hip Y minus mean shoulder Y below 0.075 triggers, including negative differences. The separate detectFall helper was unused. |
| Temporal | The runner imports the [production JavaScript detector](../my-react-app/src/cv/v2/temporalDetector.js) at 2cc7e97, including visibility, scale, descent, orientation, hold, gap handling and latching. No thresholds are overridden. Each video starts with fresh state. |

The unit is one official sequence. At least one trigger anywhere counts as positive, regardless of timing or repeated events. A usable observation without any trigger gives a negative, even when tracking is too brief to satisfy the hold. Zero usable samples gives an abstention. An unreadable clip stays in the inventory. Availability pools valid sample counts across clips, whereas each clip has equal weight for classification. The temporal method can reject landmarks that the original accepts. The JSON records full-class positive fractions, conditional rates, and results on clips eligible for both methods. Precision uses TP/(TP+FP), recall TP/(TP+FN), F1 2TP/(2TP+FP+FN), specificity TN/(TN+FP), and FPR FP/(TN+FP). Undefined ratios are null.

The official sequence labels and general composition were known. There is no reliable per-clip participant mapping in the source index. Repeated actors, rooms and staging can correlate outcomes. No participant split or claim of independent subjects is possible here. Pretraining overlap with the public MediaPipe model is unknown. Once reviewed, this dataset cannot serve as an untouched holdout for changes inspired by these errors. Use a new participant-disjoint set for future tuning and evaluation. Supervised learning was deferred because 70 clips without reliable subject groups cannot support the requested leakage controls.

### Inference and reproducibility

The application and offline runner use @mediapipe/tasks-vision 0.10.34 with Pose Landmarker Lite float16, VIDEO, numPoses 1 and default confidence settings. The scorer reuses the same pose samples for both rules. The original demo used floating version aliases, so historical model bytes and browser timing cannot be reconstructed. The comparison isolates decision logic.

Each preview is a 640×240 composite. The runner checks left and right panel color at one second, then extracts the right RGB panel at 320×240. It starts at zero and seeks every 100 ms below media duration. Each requested time drives both inference and scoring. Browser seeking can repeat or skip native frames. The live app throttles using wall time and passes source time to the detector. Offline sampling avoids wall-clock jitter. Preview compression, reduced resolution and media timing can all affect tracking. The index describes synchronization and depth labels, but no verified onset alignment to these MP4 previews was established. Detection latency was not measured.

The browser and WASM path avoids a second pose runtime and Python reimplementation. Python 3.14.3 and curl 8.7.1 handled acquisition. Node 25.9.0, npm 11.12.1, Google Chrome 159.0.8154.113 and an Apple M1 with 16 GB on macOS 15.6.1 ran the evaluation. The model SHA-256 is `59929e1d1ee95287735ddd833b19cf4ac46d29bc7afddbbf6753c459690d574a`. Worker count varied from one to four with independent per-sequence trackers.

## Engineering checks

All 33 existing regressions and seven new fixture tests passed locally. The evaluation fixtures cover inventory integrity, class and activity mapping, export validation, missing inputs, original and temporal trajectories, confusion accounting and Wilson intervals. They need no dataset or imagery in CI. Strict TypeScript checks, targeted ESLint and the Vite production build passed. The JS bundle remained 784.17 kB (238.85 kB gzip) with the chunk-size warning. No application code was changed.

These staged recordings cannot validate clinical effectiveness, emergency reliability, actual home false alarms per hour or the long-term personalized behavioral anomaly system.
