# SignalCare v2 — December 31 resume-ready milestone

## Product direction
Accessible, consent-based behavioral observation using existing compatible cameras, with on-device pose processing and personalized activity patterns. Falls are one event type, not the entire product. No diagnosis, emergency protection, or clinically validated claims. Public early-access is for consenting adult testers and research/demo scenarios.

## Architecture decisions
- TypeScript web application and browser-side MediaPipe/WASM edge inference (initial integration is JavaScript, to preserve the prototype).
- Worker-based frame processing and local video by default; only minimized derived observations should reach the API after consent.
- Node.js + TypeScript API (Fastify candidate) and PostgreSQL; Python is reserved for offline model training/evaluation (scikit-learn/PyTorch/ONNX). This deliberately differs from Argos's Python security orchestration.
- Initial transport: HTTPS observation batches, durable idempotent event ingestion, WebSocket updates. Choose managed queue only if retry/scale needs justify it.
- Deploy with static hosting and a small managed backend after security, consent, and data-retention checks. Avoid Kubernetes and unnecessary infrastructure.

## Milestone gates
1. **Temporal edge detector**: tests for false positives, tracking loss, replay, session teardown; real camera/local file source; honest measurement and explicitly labeled legacy screens. Benchmarks are synthetic regression checks, not independent accuracy results.
2. **Measured behavior**: activity windows, per-person baseline with cold start and quality/coverage indicators; real labeled evaluation data and participant-disjoint splits. Compare original baseline versus temporal rule and a trained model if justified. Publish errors and limitations.
3. **Product server**: authenticated accounts, subject consent and access control, persistence, event acknowledgement, idempotency, session heartbeat and deletion; integration tests.
4. **Product UI**: onboarding, accessible responsive monitoring and history, distinguish unavailable from observed, actual events instead of mock data, no misleading health scores.
5. **Release**: CI, dependency inspection, secure deployment, privacy review, end-to-end browser checks, latency/performance report, demo and truthful resume bullets. Launch as an experimental product, not clinically validated safety technology.

## Phase 1 limitations
- Temporal rules are heuristic and uncalibrated. A fall-like transition is not a confirmed fall. The current camera view, occlusion, pose quality, framing and motion can all affect results.
- No model accuracy claims; deterministic feature fixtures are not a real dataset.
- MediaPipe assets load from third-party hosts; the model path still uses the upstream latest alias. Pin/checksum and self-host assets before release, and move inference off the UI thread.
- Phase 1 events are session-memory only. Existing setup, trends and alerts are legacy mock-data screens; do not use them for actual monitoring.
- Webcam/browser tests and production bundle must be verified on a machine with dependencies and supported camera access.
