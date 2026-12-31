# SignalCare V2, Phase 4: Backend engineering

Phase 4 adds a production-oriented backend in [`server/`](../server). It receives consented, derived observations from edge devices, lets caregivers review behavioral events, and reports device availability honestly. It was built alongside the Phase 3B ML work and integrates with it through a versioned, model-agnostic contract: [integration-contract.md](integration-contract.md).

SignalCare is not a medical device. The backend makes no diagnostic, clinical-validation, regulatory-compliance or emergency-reliability claims. Raw footage stays on the device.

> **Phase 4b update.** The security audit's findings were addressed in [phase-4b-security-hardening.md](phase-4b-security-hardening.md). That phase adds transactional consent enforcement, serialized ownership changes, hardened realtime authorization, per-account throttling, quotas, device credential rotation, database TLS, account email flows and registration modes. The benchmarks below describe the Phase 4 code (`78f33fe`) and have not been re-run.

## 1. Architecture

A **modular monolith**: one deployable Node.js process, internally split by domain. There are no microservices, queues or Kubernetes. PostgreSQL is the only stateful dependency.

```
edge device ──HTTPS (scd_ token)──► /v1/device/*  ─┐
caregiver UI ─HTTPS (scs_ token)──► /v1/*          ─┼─► Fastify app ──► Prisma / pg ──► PostgreSQL 18
             ─WSS (sct_ ticket)───► /v1/realtime   ─┘        │                             ▲
                                                         Bus (local EventEmitter │ PG LISTEN/NOTIFY)
                                                         background jobs: availability sweep, retention purge
```

| Module (`src/modules/…`) | Responsibility |
|--------------------------|----------------|
| `auth` | Registration, login, session list and revocation, password change, profile, account deletion |
| `subjects`, `caregivers` | Monitored subjects, memberships (OWNER, CAREGIVER, VIEWER), single-use invitations |
| `consent` | Consent records with basis, scopes, attestation and withdrawal |
| `devices` | Registration, credential rotation and revocation, heartbeats, derived availability, status history |
| `ingest` | Contract v1 validation, sessions, idempotent batch ingestion, baseline snapshots |
| `monitoring` | Subject status, sessions, paginated observations, predictions and baselines |
| `events` | Event listing, acknowledge, resolve and append-only reviews |
| `notifications` | Per-account preferences: event types, quiet hours, channels |
| `privacy` | Account and subject deletion, selective data deletion, retention purge |
| `audit` | Append-only audit log readers |
| `realtime` | Authorized WebSocket hub with snapshot and replay on reconnect |
| `health` | Liveness and readiness (database reachable, migrations applied) |

Cross-cutting code in `src/lib` covers configuration validation, error envelope, token hashing, argon2id, clock abstraction, redacting logger, access checks, the realtime bus and audit.

**Design choices.**

- Fastify with Zod schemas gives one definition for validation, TypeScript types and OpenAPI.
- Prisma handles most queries. The hot ingestion path uses single-statement SQL (`INSERT … SELECT FROM jsonb_to_recordset … ON CONFLICT DO NOTHING RETURNING`), which makes duplicate detection exact under concurrency.
- Device availability is computed from heartbeat age on every read. A background sweeper only records and broadcasts transitions, so a delayed sweeper can't make a silent device look online.
- A clock abstraction (`ManualClock`) makes expiry, staleness and timestamp rules testable without sleeping.

## 2. Database schema

PostgreSQL 18, managed by versioned Prisma migrations ([`server/prisma/`](../server/prisma)). The initial migration has 18 tables, 13 enums, 34 foreign keys, 38 indexes (13 unique, 3 partial) and 20 hand-written CHECK constraints.

| Area | Tables |
|------|--------|
| Identity | `accounts`, `auth_sessions`, `realtime_tickets` |
| Access | `subjects`, `subject_memberships`, `caregiver_invitations`, `consent_records` |
| Devices | `devices`, `device_status_changes`, `monitoring_sessions` |
| Monitoring data (kept separate) | `observations`, `model_predictions`, `behavioral_events`, `event_reviews`, `baseline_snapshots` |
| Operations | `ingest_batches` (idempotency), `notification_preferences`, `audit_logs` |

Integrity rules enforced in the database, not only in code:

- At most one active consent per subject, and at most one active session per device (partial unique indexes).
- `(session, client id)` is unique for each record kind, and `(device, batchId)` is unique.
- CHECK constraints cover: intervals that are ordered, `coverage` and `trackingQuality` within [0,1], a calibrated probability within [0,1], `score IS NULL` exactly when the score kind is NONE, event status consistent with its timestamps, retention between 1 and 365 days, heartbeat interval range, non-empty consent scopes, and quiet hours set together.
- Cascading deletes from subject → sessions → observations, predictions, events and reviews implement deletion. The audit log has no foreign keys, so it survives deletion. It stores only ids and actions.
- Every connection is pinned to `TimeZone=UTC`. This works around a driver-adapter timestamp shift found during testing, and a regression test covers it.
- Seed data (`npm run db:seed`) creates only `SYNTHETIC_DEMO` subjects with `@signalcare.invalid` accounts. The API can't create synthetic subjects, and every API response carries the subject's `origin`.

## 3. API

45 HTTP paths (55 operations) plus one WebSocket endpoint, documented in [`openapi.json`](openapi.json) (OpenAPI 3.1). Swagger UI is served at `/docs`. CI fails if the committed spec is out of date.

| Group | Endpoints |
|-------|-----------|
| Health | `GET /health/live`, `GET /health/ready` |
| Auth & account | `POST /v1/auth/register`, `POST /v1/auth/login`, `POST /v1/auth/logout`, `GET /v1/auth/sessions`, `DELETE /v1/auth/sessions/:id`, `POST /v1/auth/password`, `GET`, `PATCH` and `DELETE /v1/me`, `GET /v1/me/audit` |
| Subjects | `POST`, `GET /v1/subjects`; `GET`, `PATCH` and `DELETE /v1/subjects/:id`; `POST /v1/subjects/:id/data-deletions` |
| Caregivers | `GET /v1/subjects/:id/members`; `PATCH` and `DELETE …/members/:accountId`; `POST` and `GET …/invitations`; `DELETE …/invitations/:id`; `POST /v1/invitations/accept` |
| Consent | `POST` and `GET /v1/subjects/:id/consents`; `POST …/consents/:id/withdraw` |
| Devices (caregiver) | `POST` and `GET /v1/subjects/:id/devices`; `GET /v1/devices/:id/status-history`; `POST /v1/devices/:id/credential`; `DELETE /v1/devices/:id` |
| Device API | `GET /v1/device/me`, `POST /v1/device/heartbeat`, `POST /v1/device/sessions`, `POST /v1/device/sessions/:id/end`, `POST /v1/device/ingest`, `POST /v1/device/baselines` |
| Monitoring | `GET /v1/subjects/:id/status`, `…/sessions`, `…/observations`, `…/predictions`, `…/baselines`; `GET /v1/sessions/:id`; `POST /v1/sessions/:id/end` |
| Events | `GET /v1/subjects/:id/events`, `GET /v1/events/:id`, `POST /v1/events/:id/acknowledge`, `…/resolve`, `…/reviews` |
| Notifications | `GET` and `PUT /v1/subjects/:id/notification-preferences` |
| Audit | `GET /v1/subjects/:id/audit` |
| Realtime | `POST /v1/realtime/tickets`, `GET /v1/realtime` (WebSocket) |

Conventions:

- One error envelope: `{"error": {"code", "message", "requestId", "details?"}}`.
- Keyset pagination with opaque cursors.
- Every response carries `x-request-id`. `/v1` responses also carry `cache-control: no-store`.
- Security headers come from helmet.

## 4. Authentication and authorization

- **Passwords.** argon2id (`@node-rs/argon2`) at the OWASP minimum (19 MiB, t=2). Production refuses weaker settings. Passwords are 12–128 characters and may not contain the email's local part. A login for an unknown account runs a dummy verify, so timing doesn't reveal whether the account exists, and returns the same 401.
- **Tokens.** Opaque random 256-bit tokens with type prefixes: `scs_` (account session), `scd_` (device), `sci_` (invitation) and `sct_` (WebSocket ticket). Only SHA-256 hashes are stored, so a database leak does not expose usable tokens. No custom cryptography is used.
- **Sessions.** Absolute expiry (7 days by default), an idle timeout (24 h), per-session revocation, logout, and revocation of all other sessions on a password change. Open WebSockets on a revoked session are closed with code 4401.
- **Authorization.** Access is resource-level, through subject membership roles VIEWER < CAREGIVER < OWNER. Non-members get **404**, so a subject's existence is not revealed. Members with too low a role get **403**. Devices are bound to one subject, and a device can only write to its own sessions. Realtime subscriptions re-check membership in the database on every subscribe and are revoked immediately when access is removed.
- **Abuse controls.**
  - Global, auth, device and realtime rate limits; device limits are keyed by credential.
  - Body size limit and strict schemas: unknown fields are rejected.
  - Bounded JSON blobs and batch-size limits.
  - WebSocket limits on payload size, message rate, subscriptions, connections per account, and buffered bytes (slow clients are disconnected).
- **Log redaction.** Authorization headers, cookies, device tokens, passwords, token values, emails, features and evidence are redacted. Query strings are scrubbed. A unit test asserts that sentinel secrets never appear in log output.
- **Consent.** Ingestion requires an active consent record whose scopes cover each record kind. Withdrawing consent ends sessions and blocks further data immediately.

## 5. Automated tests

`npm test` runs Vitest against a **real PostgreSQL 18** database: an embedded cluster locally, or a `postgres:18-alpine` service in CI. Nothing is mocked at the database layer.

Final run in this environment: **15 files, 104 tests, all passed** (18.4 s). TypeScript strict typecheck and ESLint report zero errors. `npm audit` reports 0 vulnerabilities. A schema-drift check (`prisma migrate diff` from a freshly migrated database to `schema.prisma`) reported no difference.

| Suite | Tests | Covers |
|-------|------:|--------|
| unit/contract | 17 | Valid synthetic fixtures parse. Each invalid fixture fails at its expected path: raw landmarks, identity fields, probability out of range, score without kind, reversed interval, feature schema violation. Also contract version policy and baseline rules |
| unit/config, preferences, logging, availability | 13 | Configuration errors, quiet hours across midnight, redaction, availability derivation |
| integration/auth | 12 | Hash-only storage, duplicate email, invalid input, identical errors for unknown accounts, token kinds, logout, idle and absolute expiry, session revocation (own sessions only), password change, audit of security events, login rate limit, error envelope without stack traces |
| integration/isolation | 8 | Cross-account reads and writes return 404 or 403, role boundaries, device-to-device isolation |
| integration/ingest | 16 | Persistence and links, duplicates within and across batches, exact replay, `batchId` reuse, **concurrent identical batches**, timestamp rules, scope rules, out-of-order delivery, withdrawn consent |
| integration/devices | 7 | NEVER_CONNECTED → ONLINE, a silent device shows UNAVAILABLE on read before the sweeper runs, a transition is recorded once even with concurrent sweepers on several instances, revocation, credential rotation, NO_CONSENT overrides online devices |
| integration/events | 4 | Acknowledge → review → resolve, idempotency, conflicts, audit |
| integration/privacy | 6 | Account deletion, subject deletion, selective data deletion, consent withdrawal with deletion, retention purge |
| integration/realtime | 12 | Tickets (missing, forged, expired, reused), subscription authorization, revocation on access removal and logout, limits, snapshot and replay on reconnect, and fan-out across two API instances through PostgreSQL LISTEN/NOTIFY |
| integration/database | 4 | Timezone regression, CHECK constraints, single active consent, readiness |
| integration/recovery | 4 | Failure inside the ingest transaction rolls back and the batch can be retried, unreachable database → readiness 503, invalid configuration |
| integration/smoke | 1 | End to end: register → consent → device → session → ingest → events |

CI ([`.github/workflows/server-checks.yml`](../.github/workflows/server-checks.yml)) has two jobs:

- **`server`**: install, `npm audit`, strict typecheck, lint, `prisma migrate deploy` plus the drift check, the PostgreSQL-backed test suite, build, and an OpenAPI staleness check.
- **`docker`**: builds the `migrate` and `runtime` images, checks that the runtime runs as a non-root user, and starts the Compose stack. It then waits for readiness with the migration applied, checks that the migrate job exited 0, and registers an account inside the container.

Docker was not available locally, so the `docker` job is the only place where the images and Compose are verified.

## 6. Benchmarks (historical: Phase 4, commit `78f33fe`)

> **Historical measurements.** Every figure in this section was measured on the Phase 4 code at `78f33fe`, before Phase 4b. They are kept as a baseline for comparison and are **not** measurements of Phase 4b. Phase 4b adds row locks to ingestion, session start and deletion, a database authorization query before each realtime delivery, and database-backed login throttling. Its performance has not been measured. The result files in `server/bench/results/` are the unmodified Phase 4 outputs.

Harness: [`server/bench/run.ts`](../server/bench/run.ts) (`npm run build && npm run bench`). It starts a fresh PostgreSQL, launches the built server (`node dist/main.js`, `NODE_ENV=production`, one process, pool size 20, rate limits raised to measure capacity), creates synthetic subjects, devices and sessions through the public API, and runs each scenario.

Latency percentiles are exact, computed from every response. Throughput counts only 2xx responses and is cross-checked against rows stored in the database. Results are written to [`server/bench/results/`](../server/bench/results).

**Environment.** Apple M1 (8 cores), 16 GB RAM, macOS 15.6.1 (Darwin 24.6.0), Node v25.9.0, PostgreSQL 18.7 (embedded-postgres, default settings). The load generator, API and database **shared one laptop**, alongside other running applications.

### Phase 4 results (run `benchmark-2026-12-23-full.json`)

| Scenario | Load | Throughput | Latency P50 / P95 / P99 | Errors |
|----------|------|-----------:|-------------------------|-------:|
| `GET /health/live` (no DB) | 50 connections, closed loop, 15 s | 8,757 req/s | 4.8 / 10.8 / 18.7 ms | 0 |
| `GET /v1/subjects/:id/status` (auth + membership + queries) | 50 connections, 15 s | 749 req/s | 60.8 / 97.6 / 322 ms | 0 |
| `POST /v1/device/ingest` (10 observations per batch, 200 sessions) | 50 connections, 15 s | 371 batches/s = **3,711 observations/s** | 125 / 213 / 260 ms | 0 |
| Duplicate suppression | 1,000 exact batch replays + 10,000 records re-sent under new batch ids | 572 req/s | 86 / 163 / 242 ms | 0 new rows; 10,000 of 10,000 reported duplicate |
| Concurrent sessions at device cadence: **1,000 sessions**, one batch per 5 s and one heartbeat per 15 s | 267 req/s offered (open loop), 60 s after 30 s warm-up | 16,000 of 16,000 succeeded | ingest 4.6 / 956 / 1,233 ms; heartbeat 119 / 1,072 / 1,243 ms | 0 |
| Stress: 200 sessions, heartbeat + batch every second | 400 req/s offered, 30 s | 12,000 of 12,000 succeeded | ingest 3.8 / 302 / 372 ms | 0 |
| WebSocket fan-out: 50 subscribers, 400 events at 20/s | 20,000 deliveries expected | **20,000 delivered** | commit → client 3 / 6 / 12 ms; ingest request → client 5 / 11 / 43 ms | 0 |

Resource use:

- Server RSS: about 172 MB idle and up to 339 MB under load.
- Server CPU: 86–99% of one core in the closed-loop scenarios, 59–64% in the open-loop ones.
- PostgreSQL WAL: ≤ 80 MB per scenario, with 0 checkpoints during any scenario.

### How to read these numbers

- **Run-to-run variance is large.** The same closed-loop status scenario measured about 1,170 req/s (P50 about 40 ms) in an earlier run. In a second run of the open-loop scenarios (`benchmark-2026-12-23-isolated-sessions.json`), the 1,000-session P95 was 2.2 s and the stress P95 was 646 ms, compared with 956 ms and 302 ms above. Treat any single figure as roughly ±50%.
- **The open-loop scenarios are bimodal.** Medians are a few milliseconds, but P95 approaches a second, so a single Node process is close to saturation at this load.
  - In a diagnostic run, the server's own handler time (from the `server-timing` header) was P50 181 ms and P95 363 ms, while the client saw P50 1.0 s and P95 3.4 s.
  - Most of the tail is therefore queueing in front of the handler, in the event loop and the client's 64-connection pool, rather than in SQL.
  - Server CPU was 81% of a core in that run.
- **Where the CPU goes.** A CPU profile under ingest load attributed about 31% of samples (about 37% of busy time) to the Prisma client runtime, against 5% for the `pg` driver, 5% for application code and 3% for Zod.
- **What not to conclude.** These numbers are not capacity figures for AWS. Database and load generator competed for the same 8 cores. PostgreSQL ran with default settings on a laptop SSD. Only one API process was used. Requests were synthetic and uniform.

## 7. Running locally

See [`server/README.md`](../server/README.md). In short: `npm ci`, `npm run db:local` (embedded PostgreSQL, no Docker needed), `cp .env.example .env`, `npm run db:seed`, `npm run dev`. Docker Compose was not run on the development machine because Docker was not installed. It is verified by the `docker` CI job.

## 8. AWS deployment plan

Designed for, but not provisioned:

- ECS Fargate (2+ tasks) behind an ALB with HTTPS and a WebSocket idle timeout of at least 120 s.
- RDS for PostgreSQL Multi-AZ with encryption and automated backups.
- A one-off ECS task built from the Dockerfile's `migrate` target, run before each rollout.
- Secrets Manager for `DATABASE_URL`.
- CloudWatch Logs for JSON logs, which are already redacted.
- `REALTIME_BUS=postgres` for cross-task fan-out and `TRUST_PROXY_HOPS=1`.
- An EventBridge-scheduled retention task.
- RDS Proxy if `pool × tasks` approaches the connection limit.

Details are in the README.

## 9. Limitations and next steps

- **Not deployed or load-tested on AWS.** Docker images and Compose are verified only in CI, not on a developer machine.
- **Single process near saturation (Phase 4 measurement).** On this laptop, the Phase 4 code (`78f33fe`) in a single process nears saturation at about 1,000 device sessions. Next steps: move the ingest and heartbeat hot path from Prisma to `pg` directly (the profile suggests this is the largest CPU cost), run several processes per host, and repeat the benchmark on dedicated hardware with a tuned PostgreSQL.
- **Email is not sent.** Email is stored as a notification channel only. There is no password reset or email verification flow, and no MFA. *(Phase 4b adds verification and reset over a provider-independent transport; no relay is provisioned, and there is still no MFA.)*
- **Rate limits are per process.** They become per task on ECS. A shared store (PostgreSQL or Redis) would be needed for global limits.
- **Bounded realtime replay.** Replay is capped at 100 events per subscription. Clients fetch the rest through the REST API.
- **Retention is not legal guidance.** It is configurable per subject, but the defaults are engineering defaults. Backups retain deleted data until the backups expire.
- **Phase 3B integration is pending.** It requires registering the final feature schema, choosing which model outputs become reviewable events, and an edge client that buffers and retries using the contract's idempotency keys.
- **No compliance claims.** No HIPAA or other regulatory compliance is claimed. Security controls follow common practice but have not been independently audited or penetration-tested.
