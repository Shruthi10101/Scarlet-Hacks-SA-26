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

## Phase 2 progress · December 23, 2026

[Behavioral analytics and evaluation report](phase-2-behavioral-intelligence.md) covers the local TypeScript windows, frozen personal baselines, deviation rules and review timeline. Each source starts a fresh baseline. Tracking loss restarts the experimental three-minute minimum warm-up. Representative long-term history remains unverified. All 33 tests passed, along with strict engine type checks, targeted lint and the production build. Headless Chrome loaded the model and exercised a synthetic camera and consent withdrawal. The 24-hour simulation measured analytics processing only.

Gate 2 remains open for consented real recordings, participant-disjoint evaluation and comparisons. Physical camera and file validation, worker migration, asset pinning, bundle sizing and release checks remain outstanding. No backend or deployment was added.

## Phase 3 progress · December 23, 2026

[External staged-video evaluation](phase-3-independent-evaluation.md) compared two frozen JavaScript rules on identical camera-0 RGB observations from all 70 URFD sequences. False positives decreased from 22/40 to 0/40 while recall decreased from 29/30 to 8/30. F1 fell from 0.716 to 0.421. Treat the temporal rule as experimental. All 40 automated tests passed, including seven new data-free evaluation checks.

Gate 2 remains open. This benchmark has no verified participant split or aligned onset times. Next evaluation needs new participants, labeled tracking interruptions and complete transition footage. Long-term personalized behavior requires a separate longitudinal study.
