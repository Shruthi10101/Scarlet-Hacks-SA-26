# Phase 5B · Connected care

The React app uses the [Phase 4 ingestion contract](integration-contract.md) and [OpenAPI specification](openapi.json) directly. No backend endpoints or database tables were added. See the [server guide](../server/README.md) for all server settings and the [Phase 5A guide](phase-5a-frontend-integration.md) for local research provisioning. Phase 5A's disconnected-only restriction still applies to Local monitoring.

## Local startup

Use Node 24 or later, npm and a current Chrome installation. Run from the repository root in three separate terminals. Use a private development machine with no real subject data.

First start PostgreSQL 18. This creates local databases on loopback port 54329 and applies the committed migrations. Leave the process running.

```sh
cd server
npm ci
npm run db:local
```

Next start the API after database initialization. Use the sample environment for local development only. If an environment already exists, check its DATABASE_URL before migrating. Use db:migrate for an existing local instance or after schema updates.

```sh
cd server
test -f .env || cp .env.example .env
npm run db:generate
npm run db:migrate
npm run dev
```

Check readiness with `curl -fsS http://127.0.0.1:3000/health/ready`. Start the frontend in the third terminal.

```sh
cd my-react-app
npm ci
npm run dev
```

Visit the URL printed by Vite. The dev and preview proxy forwards /v1, including WebSocket upgrades, to http://127.0.0.1:3000. Override with SIGNALCARE_PROXY in the Vite process environment. Use localhost or loopback for camera access during development. No seed or classifier artifact is required.

## Workflows

- **Local monitoring** works without login or a backend. Camera and file playback remain local. MediaPipe downloads runtime/model assets from external hosts. No behavioral records are transmitted in this mode.
- **Connected care** supports registration, sign-in, subject creation and selection. Owners choose consent basis and data scopes. Confirm the applicable authority before submitting. This experimental UI's policyVersion 1.0 and attestation require governance review before real use.
- Enroll a named browser device. Select sharing for that subject, confirm camera consent and start the camera. File playback is excluded from connected sessions. The app uses separate account and device bearer tokens. It holds them in memory only. Leaving connected care signs out, and switching subjects discards the device key. Revoke unused devices before enrolling again. Sign-out and session end requests are best effort on tab close or network loss.
- The displayed status distinguishes device availability from observed tracking. An online device with no tracking does not establish safety. The server uses receive time for heartbeats. Its default heartbeat interval is 15 seconds and stale threshold is 45 seconds. During disconnect, treat cached data as stale. WebSocket reconnect uses fresh single-use tickets, replay since the latest received change and REST refresh. Status and history are also refreshed every 20 seconds.
- Behavioral observations and event history support older pages. Recent sessions and baseline snapshots use the server's default result limits. A caregiver can acknowledge or label events, stop active sessions and view authorized changes. Withdrawal ends sessions and keeps earlier history. It does not request deletion.
- Experimental Phase 3C requires a separate opt-in and a provisioned local runtime. Without it the UI reports unavailable. Only the model_predictions scope permits sharing experimental outputs. They remain uncalibrated predictions, separate from behavioral events. No automatic fall alerts, emergency notifications or clinical claims.

## Clock, persistence and failure behavior

The client obtains a server session ID and aligns the camera media clock to the server-issued start time at receipt. This approximation includes request latency and assumes continuous real-time playback. No recording timestamps are inferred. Five-second non-overlapping derived summaries, sustained Phase 2 deviations and optional predictions use contract 1.0. Baseline snapshots carry counts, robust statistics and versions under a separate scope. The backend supports snapshot history, not restoring raw learning rows. Each new source and tracking interruption starts a fresh profile. Six qualifying 30-second windows are experimental warm-up only.

The memory queue holds up to 60 pending entries in addition to the in-flight batch. Every three seconds the sender drains ready entries, reusing the entire batch and its identifiers on retry. Network, rate-limit, batch-in-progress and server failures allow up to three attempts. Rejection, exhausted retries or overflow stops monitoring. A normal stop attempts a final flush. Withdrawal, disconnection, reset and navigation discard pending data. In-flight requests may already have reached the server. No durable retry across reloads. Check for an active session in history and end it remotely after interrupted cleanup.

## Testing

Run from the repository root. Use a clean frontend build with VITE_API_ORIGIN unset. The integration script uses the compiled Fastify API and Vite preview on temporary loopback ports. It starts an isolated embedded PostgreSQL cluster, migrates it and tears it down. It requires no credentials or existing database.

```sh
(cd server && npm run build && npm run lint && npm run typecheck && npm test)
cd my-react-app
npm run lint
npm run typecheck
SIGNALCARE_INGEST_CONTRACT="$PWD/../server/src/modules/ingest/contract.ts" npm test
npm run build
npm run test:fullstack
npm run test:e2e
```

With the private Phase 3B environment available, run the eight Python checks using the commands below. The additional browser run needs the existing authorized Phase 3C assets.

```sh
evaluation/.local/phase3b/venv/bin/python -B evaluation/phase3b/test_methods.py
python3 -B evaluation/phase3d/test_study.py
TEST_RESEARCH=1 npm run test:e2e
```

The integrated test uses a simulated camera and controlled landmark outputs with the actual analytics. A test-only 600-second skew allowance accommodates accelerated movement windows. The normal server default remains 120 seconds. The test deliberately loses a committed batch response, verifies identical replay, checks PostgreSQL-backed history, verifies changes in a second browser context, disconnects and reconnects realtime, and tests withdrawal, isolation and logout. No API responses are synthesized. A separate browser smoke test uses the real MediaPipe runtime with cached assets. These checks provide no evidence of clinical accuracy.

## Production configuration and open risks

Build the SPA with `npm run build`. Serve dist over HTTPS with SPA fallback and route /v1 to the backend before that fallback. Forward WebSocket upgrades for /v1/realtime. Alternatively set VITE_API_ORIGIN to the trusted HTTPS API origin at build time and configure CORS_ORIGINS on the server to the exact frontend origin. Never put secrets in VITE variables. Set production DATABASE_URL, NODE_ENV, trusted proxy hops and server limits per the server guide. Run migrations before serving requests. Keep databases, environments and research assets out of public hosting. Redact authorization headers and WebSocket ticket query strings in proxy logs.

Memory-only bearer credentials remain accessible to malicious same-origin scripts. Browser key loss does not automatically revoke a server device. Account revocation and device revocation are separate operations. Review credential lifecycle, data retention, consent policy, restricted browser origins, TLS and access logs before deployment. Physical cameras, mobile browsers, cross-origin production routing, multiple API instances and prolonged outages were not tested. No infrastructure has been provisioned.
