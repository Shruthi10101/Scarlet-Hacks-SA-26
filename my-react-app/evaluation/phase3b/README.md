# Phase 3B offline investigation

Read [the full results and license notes](../../../docs/phase-3b-supervised-evaluation.md) and [the pre-fit design](design.md) first. This code has no route into production. No raw image archive, UP-Fall data or URFD recording is required for the supervised experiment.

## Reproduce in a fresh private checkout

Tested on arm64 macOS 15.6.1, Node 25.9.0, npm 11.12.1, Python 3.12.16 with uv 0.14.0, curl 8.7.1 and Chrome 159.0.8154.113. Run from the repository root. All generated inputs and model files belong in Git-ignored evaluation/.local/phase3b. Avoid shared storage, public hosting, Git force-add and untrusted browser profiles. The local files include sensitive pose coordinates, even without images.

```sh
cd my-react-app
npm ci
npm test
npm run typecheck
npx eslint --max-warnings 0 evaluation/phase3b/*.js tests/phase3b.test.js
npm run build
cd evaluation/phase3b
D="$PWD/../.local/phase3b"
mkdir -p "$D"
uv venv --python 3.12.16 "$D/venv"
uv pip install --python "$D/venv/bin/python" -r requirements.txt
P="$D/venv/bin/python"
export OMP_NUM_THREADS=1
export PYTHONDONTWRITEBYTECODE=1
export DYLD_LIBRARY_PATH="$D/venv/lib/python3.12/site-packages/sklearn/.dylibs"
"$P" test_methods.py
"$P" data.py
node prepare.js
"$P" train.py select
npm install --prefix "$D/edge" --ignore-scripts --no-audit --no-fund --save-exact onnxruntime-web@1.23.2
node edge.js
"$P" train.py test
"$P" report.py > "$D/reproduced.json"
```

The macOS library path points XGBoost at the isolated scikit-learn wheel's bundled OpenMP runtime. It avoids a machine-wide installation. Set CHROME to the executable if Chrome is elsewhere. The web benchmark creates a temporary isolated Chrome profile and binds its server to 127.0.0.1. No external model host is used.

### Stages

1. **Input verification.** data.py fetches the official Mendeley v5 metadata and one 13,731,192-byte CSV from [khoadole](https://huggingface.co/datasets/khoadole/CAUCAFall-17-keypoints). No video or PNG is fetched. The script verifies the CSV digest, activity and participant labels, catalog inventory, duplicates and joint ordering. It creates the split before writing private manifest.json and tracks.json. Each track is reconstructed on the local image-number grid. All 100 clips must be present.
2. **Feature preparation.** prepare.js maps joints to the unchanged rule functions. features.js pools within each clip separately, so overlapping windows cannot cross clips or participants. The process writes features.json including private metadata. Only the numerical vectors are passed to the estimator.
3. **Selection.** train.py select fits each model on training subjects only. It fixes validation thresholds and records source and feature hashes in lock.json. export_model.py writes model.onnx and parity.json with training medians, column order and validation vectors. The latter is sensitive. The experimental threshold is in the lock, outside ONNX.
4. **Browser check.** edge.js and bench.js compare probabilities with native scikit-learn references at tolerance 1e-5 and write edge.json. The output is a classifier microbenchmark. Timing, memory, browser strings and serialized model hashes may vary between runs.
5. **Test and aggregation.** train.py test deterministically reconstructs the training-only fit, verifies the selection lock and evaluates the predeclared models. Use only after validation is locked. The locked internal test has already been examined for this report. Reproduction cannot renew its independence. Compare reproduced.json with metrics.json for classification metrics and model choice. report.py contains no per-person output.

To inspect this working copy without refitting or reopening the internal test, run the following from my-react-app/evaluation/phase3b.

```sh
D="$PWD/../.local/phase3b"
"$D/venv/bin/python" -B report.py | cmp - metrics.json
```

### Separate URFD development experiment

Only for an existing authorized [Phase 3 local inventory](../ur/README.md). The command checks both original results against the frozen aggregate. It never overwrites the Phase 3 report.

```sh
node run.js | cmp - ur-development.json
```

transition.js is an experimental, versioned, clip-only state machine. It requires an upright anchor within 300–1,200 ms, center descent ≥0.8 and hip descent ≥0.35 anchor torso lengths, downward center speed ≥1.25 torso lengths/s and either a ≥30° rotation to ≥55° or a projected torso length ≤50% of the anchor. Confirmation requires 200 ms of observed low posture. A gap between valid poses up to 300 ms retains state but adds no hold time. The original URFD [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/) terms and Kwolek/Kepski attribution in the [frozen report](../../../docs/phase-3-independent-evaluation.md) apply to these derived aggregate findings.
