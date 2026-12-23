# Phase 5A · Frontend integration readiness

Local-only workflow on the Phase 3D research branch base. The only active pages are getting started and monitoring. Legacy URLs redirect to getting started. The mock provider, alerts, fabricated histories and demo recordings are excluded from the build. No automatic fall alerts, emergency notifications, backend writes or persistent profiles.

## Session behavior

Consent precedes model loading and camera/file access. Pose inference and Phase 2 windows run locally. Only MediaPipe runtime/model assets are requested from external hosts. External asset availability and browser policy remain dependencies. The three-minute minimum is a six-window experimental warm-up. Review labels and up to 100 observations remain in memory until reset, new source, withdrawal or navigation. Stopping releases the source and tracker. Disconnects, timeouts and persistent processing errors return control to the user. A participant change requires stopping first. Tracking loss resets learning because a camera cannot verify continuity.

Phase 3C is separately opt-in per session and has no authority to trigger notifications. Tracking interruption retires the classifier until the source is restarted. Phase 3D weights have no runtime path. The ordinary build omits all private classifier assets. With the previously authorized Phase 3B model, preprocessing and runtime under ignored evaluation/.local, use `npm run dev:research` from my-react-app for loopback-only research. The middleware exposes the specific runtime files and frozen metadata only to same-origin local requests. Keep these files out of public hosting. Missing or invalid assets leave Phase 2 usable.

## Backend handoff

Read-only comparison against SignalCare API 0.4.0 and the backend ingestion validator. The pure deviceBatch adapter in src/services/ingest.js prepares contract 1.0 for POST /v1/device/ingest. It is deliberately disconnected from transport.

| Input | Contract mapping |
|---|---|
| Phase 2 completed summary | observations, signalcare.window.v1, seconds, coverage, mean visibility and derived features |
| Phase 2 behavior event | events, behavior rule version, baseline version, robust_deviation |
| Optional confirmed Phase 3C research output | predictions only, model and feature versions, uncalibrated_score |

Server-issued monitoring session ID, media-zero UTC anchor and stable client batch ID are mandatory. Never substitute a local profile ID. Retries must reuse the identical body and ID. Scope each batch to one source and server session. Do not send replayed video as live history. Research scores are uncalibrated smoothed values. Landmark visibility cannot be inferred from those scores. No raw frames, landmark arrays, filenames or local identity fields belong in a batch.

Before connecting, agree on device enrollment and credential storage, subject binding, separate sharing consent and revocation, session start/end and time anchoring, handling of recorded media, retry/expiry policy, review synchronization, and backend treatment of experimental predictions. No live API, authentication or notification behavior was exercised. The backend worktree was read only.

## Reproduction

From my-react-app with Node 24+ and Google Chrome installed, run npm ci, npm test, npm run typecheck, npm run build and npm run test:e2e. The browser test uses a simulated camera, controlled pose outputs, accelerated source time and a generated WebM. It checks consent, warm-up, sustained changes, review, resource teardown, late camera acquisition, failures and offline research behavior. CI uses this data-free path. For an additional private local check, run the commands below with the appropriate local assets and backend validator path.

```sh
SIGNALCARE_INGEST_CONTRACT=/absolute/path/to/server/src/modules/ingest/contract.ts node --test tests/ingest.test.js
TEST_RESEARCH=1 npm run test:e2e
```

The second run exercises the ONNX worker on synthetic landmarks and separately tests the real MediaPipe chunk with cached WASM and model assets against a simulated camera. It does not measure detection accuracy or validate live connectivity. No independent data is needed.

The initial JS chunk decreased from 784.17 to 240.19 kB (238.85 to 77.19 kB gzip). Monitoring loads 22.87 kB on navigation and pose code loads 134.79 kB on source start. These sizes exclude external WASM and model downloads.
