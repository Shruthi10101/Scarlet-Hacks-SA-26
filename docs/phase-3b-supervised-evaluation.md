# SignalCare Phase 3B · Supervised temporal classification

**Experimental only.** The selected logistic classifier detected 9 of 10 staged falls with zero false positives on 10 daily activities from two held-out people. It missed one fall from sitting. This is an internal participant holdout using third-party pose estimates and complete, pre-cut clips. It cannot establish continuous alert performance, safety, clinical validity or compatibility with live MediaPipe input.

The monitoring app and both original detectors are unchanged. No experimental classifier runs in the app. The [Phase 3 benchmark](phase-3-independent-evaluation.md) remains frozen at d3df31c. Any new URFD result is development evidence only. See the [selection plan](../my-react-app/evaluation/phase3b/design.md), [aggregate ML results](../my-react-app/evaluation/phase3b/metrics.json) and [URFD development comparison](../my-react-app/evaluation/phase3b/ur-development.json).

## 1. Acquisition and provenance

| Source | Verified scope and decision |
|---|---|
| [CAUCAFall v5](https://data.mendeley.com/datasets/7w7fccy7ky/5) | CC BY 4.0. Official catalog lists 10 people, 10 activities each, 100 unique AVI hashes totaling 135,044,978 bytes, and 20,001 PNGs totaling 8,182,379,732 bytes. The public video links returned HTTP 403 in curl and Chrome. No videos were obtained or used. The PNG archive was skipped entirely. |
| [khoadole / CAUCAFall-17-keypoints](https://huggingface.co/datasets/khoadole/CAUCAFall-17-keypoints) | The card declares Apache-2.0 and credits [CAUCAFall v4](https://data.mendeley.com/datasets/7w7fccy7ky/4), CC BY 4.0. The approved CSV was 13,731,192 bytes, SHA-256 ec766ee3c8108bacc67ba0fa140f981c0738d71546bfadc54c70ca8209c50ae6. Its 19,939 rows matched the official v5 catalog by frame filename, subject folder and activity. This does not prove pixel-identical versions or validate landmark accuracy. |
| [UP-Fall RGB](https://sites.google.com/up.edu.mx/har-up/p%C3%A1gina-principal) | Reserved for independent evaluation. The stated design is 17 people × 11 activities × 3 trials, up to two camera views. Counted 1,118 distinct camera links versus 1,122 nominal. Two HEAD checks reported 99,660,843 and 94,864,107 bytes. Full transfer size and complete trial availability remain unverified. The authors request citation. No clear blanket reuse license was established for the RGB files. Verify rights before use. No original RGB, sensor recordings or trial labels were downloaded or evaluated. |
| [Koffi, 3D skeletons UP-Fall](https://zenodo.org/records/12773013) | Separate CC BY 4.0 derivative, 4,020,676 bytes. An earlier feasibility check downloaded five ZIPs and examined filenames and headers. The 82 CSV entries covered fall activity IDs only. No model used this data. Keep the original RGB data sealed and conservatively reserve subjects 6–17 for the future test to avoid even this metadata exposure. |
| [SAFER-Activities](https://huggingface.co/datasets/SAFER-Activities/SAFER-Activities) | Gated research dataset, CC BY-NC-SA 4.0. Published split lists cover 467 non-wheelchair and 142 wheelchair in-lab recordings. The pose archive is 2,899,357,071 bytes. Metadata only, no access request or payload download. |

Credit to Jose Camilo Eraso, Elena Muñoz, Mariela Muñoz and Jesus Pinto for CAUCAFall, DOI 10.17632/7w7fccy7ky.5, and to khoadole for the derived pose CSV. This study aligned frames, resampled tracks and summarized joint motion. Respect [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) attribution and [Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0) terms. No endorsement implied. No raw data, poses, subject-level decisions or trained weights are included in Git.

## 2. Split, labels and audit

The participant map was defined before window extraction or fitting. Participants 1–6 supplied 60 training clips, 7–8 supplied 20 validation clips, and 9–10 supplied 20 locked test clips. Every participant contributes one clip per activity. Positive clips cover forward, backward, left, right and seated falls. Negative clips cover sitting down, walking, hopping, kneeling and picking up an object. All features from any one clip belong to exactly one partition.

The parser derives sequence truth from official activity filenames. It verifies subject, action, numeric action ID and frame identity before processing. Frame-level is_fall, participant ID, action, filename, file size and duration are excluded from the feature vector. The CSV frame counter spans the dataset. Frame positions come from the local filename suffix instead. A copy suffix represented the only entry at its position. Catalog gaps and absent poses are left missing. The reconstructed grid had 20,029 slots, 28 numbering gaps and 62 catalog frames without rows. Repeated content existed within subjects. Neither exact pose vectors nor catalog image hashes crossed participant IDs. This check cannot establish biometric identity, remove within-person correlation or rule out pose-estimator pretraining overlap.

URFD was excluded from supervised fitting, selection and testing. Cross-dataset identity linkage is unavailable. The small participant count and weak sequence labels do not justify a CNN or recurrent network.

## 3. Features and baseline compatibility

The CSV contains COCO-style 17-point pixel coordinates at 720 × 480 and one detection score. Its card does not identify the exact pose estimator, checkpoint, training set, smoothing or calibration. SignalCare consumes MediaPipe Pose Landmarker Lite with 33 landmarks and individual visibility values. For the two rule comparisons, the adapter maps bilateral shoulders, hips and knees, normalizes x/y and supplies the person score as a proxy for visibility to the unchanged V2 detector. V1 uses the original signed vertical posture rule. Neither baseline here is a replay of direct MediaPipe inference.

The source describes a 23 fps camera. Missing timestamps require assuming nominal 23 Hz, then selecting nearest indices around 10 Hz. Timing errors affect derivative features and the temporal rule. The browser-compatible JS extractor creates one 21-value vector per clip.

- Four tracking and posture summaries include missing proportion, longest gap fraction, low detection-score quantile and horizontal proportion.
- Torso orientation, keypoint bounding-box width/height, knee and shoulder–hip–knee angles, and observed upright-to-horizontal transition summarize posture.
- Median movement and interquartile spread, downward velocity and absolute acceleration use torso-center coordinates, average projected torso scale and actual differences in nominal sample times.
- For configurable 400 and 1,200 ms windows (±50 ms), aggregate the 95th percentile of angular change, hip descent and shoulder descent normalized by initial torso length, and fractional keypoint-height loss. Windows break at missing observations. Unsupported summaries stay null until training-only median imputation.

The clip boundary is supplied in advance. Pooling over complete clips can use post-event frames and may reflect editing or missingness patterns. No online warning latency or sensitivity per hour can be derived.

## 4. Locked model comparison

Seed 20261223. Imputation, logistic scaling, class weights and model parameters used only the training partition. No feature subset search. The [plan](../my-react-app/evaluation/phase3b/design.md) specifies all hyperparameters. Thresholds ranged from 0.20 to 0.80 in steps of 0.05. Selection maximized validation F2 subject to specificity ≥80%, with predefined tie breaking. This experimental constraint has no safety meaning.

| Validation approach | Threshold | TP / TN / FP / FN | Precision | Recall | Specificity | F1 | AP |
|---|---:|---:|---:|---:|---:|---:|---:|
| V1 posture | — | 10 / 5 / 5 / 0 | 66.7% | 100% | 50% | .800 | — |
| V2 temporal | — | 1 / 10 / 0 / 9 | 100% | 10% | 100% | .182 | — |
| V3 logistic | .70 | 10 / 10 / 0 / 0 | 100% | 100% | 100% | 1.000 | 1.000 |
| V3 random forest | .65 | 10 / 9 / 1 / 0 | 90.9% | 100% | 90% | .952 | .981 |
| V3 XGBoost | .70 | 10 / 9 / 1 / 0 | 90.9% | 100% | 90% | .952 | .991 |
| V4 logistic OR V2 | — | 10 / 10 / 0 / 0 | 100% | 100% | 100% | 1.000 | — |

V4 added no validation recall or F2. It was dropped before testing. Logistic regression was selected and exported before the test pass. The test command checks the validation lock, trainer digest and input digest. All models were fixed before reporting test scores. There was no reselection on test.

| Held-out approach | TP / TN / FP / FN | Precision | Recall | Specificity | F1 | AP |
|---|---:|---:|---:|---:|---:|---:|
| V1 posture | 10 / 6 / 4 / 0 | 71.4% | 100% | 60% | .833 | — |
| V2 temporal | 1 / 9 / 1 / 9 | 50% | 10% | 90% | .167 | — |
| **V3 logistic** | **9 / 10 / 0 / 1** | **100%** | **90%** | **100%** | **.947** | **1.000** |
| V3 random forest | 9 / 9 / 1 / 1 | 90% | 90% | 90% | .900 | .991 |
| V3 XGBoost | 9 / 10 / 0 / 1 | 100% | 90% | 100% | .947 | 1.000 |

AP is average precision, the step integral of precision over recall, reported for continuous scores only. Perfect ranking can coexist with a miss at a fixed operating threshold. No threshold was relaxed to recover it. All 20 validation and all 20 test clips were classified with zero abstentions for each evaluated approach. The test grid contained 2,020 samples, 2,013 detected and 1,882 accepted by V2.

Descriptive 95% Wilson intervals for logistic precision, recall and specificity are 70.1–100%, 59.6–98.2% and 72.2–100%. Intervals for all models are in metrics.json. Clip independence is doubtful with only two people. No reliable population-level uncertainty estimate is possible, including for F1 or AP. One additional error changes a class rate by ten points.

## 5. Errors and trade-offs

Compared with V2 on this same input the selected classifier recovered eight net true positives and avoided one false alarm. Compared with V1 it avoided four false positives but missed one more fall. V1 flagged two object pickups, one kneel and one sit-down. V2 missed nine falls and flagged one sit-down. Logistic missed a seated fall. XGBoost missed a forward fall and the forest missed a forward fall and flagged a kneel. The different errors motivate a new study. Combining models based on these test outcomes would leak test information.

The earlier rule-only URFD development experiment used normalized center and hip descent, speed, rotation or foreshortening and a short observed hold. Two missing 100 ms samples could be bridged without counting their duration. These results describe the same 70 development clips. No model was selected for production.

| URFD development variant | TP / TN / FP / FN | Precision | Recall | Specificity | F1 |
|---|---:|---:|---:|---:|---:|
| Frozen V1 | 29 / 18 / 22 / 1 | 56.9% | 96.7% | 45% | .716 |
| Frozen V2 | 8 / 40 / 0 / 22 | 100% | 26.7% | 100% | .421 |
| Experimental transition v1 | 13 / 37 / 3 / 17 | 81.3% | 43.3% | 92.5% | .565 |
| No gap bridging | 10 / 37 / 3 / 20 | 76.9% | 33.3% | 92.5% | .465 |
| Rotation without shortening | 13 / 39 / 1 / 17 | 92.9% | 43.3% | 97.5% | .591 |
| Longer hold | 10 / 39 / 1 / 20 | 90.9% | 33.3% | 97.5% | .488 |

The experimental rule retained all eight V2 positives and gained five falls, with three floor-lying false positives. Removing shortening retained the same count of true positives and removed two false positives. The CAUCAFall and URFD figures use different datasets and extractors. Do not describe them as a before-and-after improvement.

## 6. ONNX feasibility and performance

On Apple M1 macOS 15.6.1, Chrome 159 and ONNX Runtime Web 1.23.2, the selected logistic model with standardization converted to an 846-byte ONNX file. A 1-thread WASM session ran locally. On all 20 validation vectors, maximum absolute probability deviations from scikit-learn were 5.92 × 10⁻⁸ in native ONNX Runtime and 6.64 × 10⁻⁸ in Chrome. This verifies model arithmetic on identical imputed inputs. The external feature order, median imputation, threshold and pose extractor remain separate.

Initial single-call timing frequently rounded to zero. After 200 warm-ups, 100 batches of 100 sequential single-vector predictions gave median and p95 batch means of 0.027 ms and 0.041 ms per prediction. These are not individual tail latencies. Input tensors were preallocated. JS heap was 737,813 bytes before session creation, 3,653,609 after warm-up, 4,598,273 at the highest sampled batch boundary and 3,651,197 at the end. Sampling misses peaks and excludes native and WASM allocations. Garbage collection can lower the final value. The runtime's WASM binary alone was 11,905,541 bytes. The model size excludes runtime and preprocessing.

Browser timing excludes pose inference, feature extraction, video decoding and event delivery. No camera frames leave the device in the experiment. The benchmark serves only validation vectors and the model via loopback. This is not a deployment or a safety-monitoring feature.

## 7. Required validation before integration

First obtain authorized RGB from a development cohort and run the app's MediaPipe pipeline. Compare coverage, timing, feature distributions and alert behavior on paired inputs. Verify the joint mapping, train or recalibrate on MediaPipe development participants if needed, and lock the continuous-window logic, threshold and event matching before any external test. Measure false events per observed hour and onset delay on annotated continuous recordings. Include repeated rest, occlusion, multiple views and different devices. Confirm subject separation across all views, verify UP-Fall permissions and keep the independent set sealed until the full system is frozen. No emergency, diagnostic or long-term behavioral claims follow from these experiments.

## 8. Engineering and reproducibility

[Reproduction commands and local artifact guide](../my-react-app/evaluation/phase3b/README.md). The Python tests cover group integrity, duplicate detection, labels, thresholds and metric arithmetic. JS tests cover scale invariance, time, missingness and state transitions. All 44 Node tests and six Python tests passed, together with strict TypeScript, targeted lint and the production build. The Vite chunk-size warning remains. These checks are separate from the recorded-data results. The original Vite app and CI remain unchanged.

A defensible resume statement is “Built a participant-disjoint comparison of three temporal classifiers on 100 staged activity sequences and verified a logistic ONNX export against browser WASM with maximum probability error below 10⁻⁶ on 20 validation inputs.”
