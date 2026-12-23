# Offline UR evaluation runner

This directory is independent of the Vite app. Only synthetic fixtures run in CI. Read [the frozen protocol](protocol.md) and [the evaluation report](../../../docs/phase-3-independent-evaluation.md) before comparing scores.

## Acquisition and use

The [University of Rzeszów dataset page](https://fenix.ur.edu.pl/mkepski/ds/uf.html) specifies [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/) and noncommercial academic use. Contact the authors for commercial use. Cite B. Kwolek and M. Kepski, *Human fall detection on embedded platform using depth maps and wireless accelerometer*, Computer Methods and Programs in Biomedicine 117(3), 489–501 (2014). The local evaluation crops the RGB half and derives pose features. Keep recordings, extracted data and individual decisions private. Respect attribution, noncommercial and share-alike terms for any permitted adaptation.

Use a private working copy on a local machine. The commands below assume macOS, Python 3.14 with standard library only, curl, Node 25.9, npm and installed Google Chrome. Chrome needs MP4 decoding. Other installations can set CHROME to the browser executable. No camera, account, Python packages, backend or cloud inference required.

From the repository root, for a fresh run

```sh
cd my-react-app
npm ci
npm test
python3 evaluation/ur/acquire.py
python3 evaluation/ur/acquire.py --download
UR_WORKERS=4 node evaluation/ur/infer.js
node evaluation/ur/score.js
diff -u evaluation/ur/aggregate.json evaluation/.local/aggregate.json
```

The first Python invocation checks the official index and HEAD sizes. The second repeats those checks before downloading only cam0 MP4s and the pose model. There is a 200,000,000 byte cap on the indicated payload. No ZIP, other camera or accelerometer files are needed. Downloads are direct from the university and Google. The model URL follows the application's latest alias. The runner checks its frozen SHA-256 and the combined clip inventory digest before inference. If upstream bytes change, stop and identify the difference before comparing. A local checksum records reproducibility, without authenticating an unpublished upstream reference hash.

For this working copy with a completed manifest, skip acquisition. Inference only schedules IDs without a JSON export, with one worker by default and a maximum of four. Interrupted writes use temporary files. Each worker uses a fresh browser profile in the OS temporary directory and a random path on a loopback-only server. Each sequence has a separate VIDEO tracker. After acquisition no network service is required. Files flow through localhost only. An errored sequence remains in the denominator inventory. To repeat from scratch use a separate private working copy. Avoid mixing runs across versions. Compare the metric fields separately if runtime metadata differs. Browser decoding and WASM can vary across environments even with fixed input bytes.

## Files and schema

Everything under `my-react-app/evaluation/.local/` is ignored by Git via `*.local`. Git ignore does not provide encryption or access control. Never put the directory under public/, sync it to a shared drive, or attach it to CI. Retain only for the authorized evaluation period.

- `index.html` and `manifest.json` record the source, license, index checksum and schema 1 inventory. Each entry includes URL, filename, size and SHA-256. Sequence entries contain an ID, official fall/adl label and null participant. The inventory must contain exactly fall-01 through fall-30 and adl-01 through adl-40.
- `lite.task` and 70 compressed source clips remain local. The one-second panel check precedes the sweep from timestamp zero.
- `<id>.json` schema 1 includes input and model hashes, browser and library versions, RGB dimensions, duration in ms, panel color proportions and ordered frames. Each frame is [requested ms, features]. Features contain normalized x, y and visibility for landmarks 11, 12, 23 and 24 in order, then y for knees 25 and 26. Null indicates no pose. A third field "inference" marks an exception. A clip-level error replaces the frames if decoding or layout checks fail.
- `decisions.json` stores private sequence decisions and diagnostics. Only the reviewed `aggregate.json` belongs alongside this guide. Scoring never edits the tracked reference file. Repeated scoring of identical records on the same runtime should be byte identical.

The scorer rejects missing files, mismatched source versions, malformed features, wrong ordering and incomplete sample grids. Run `node --test tests/ur.test.js` from my-react-app for data-free checks.
