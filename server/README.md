# SignalCare backend

A Node.js and TypeScript modular monolith that receives **derived** monitoring observations from SignalCare edge devices, after consent. It lets caregivers review behavioral events, and it reports device availability honestly: a silent device is *unavailable*, never "safe".

SignalCare is not a medical device. This service makes no diagnostic or clinical claims, and no claim of emergency reliability or regulatory compliance. Raw video never reaches it.

- Stack: Node 24+, TypeScript (strict), Fastify 5, PostgreSQL 18, Prisma 7 (pg driver adapter), Zod 4, WebSockets (`ws`), Vitest, OpenAPI 3.1.
- Edge contract: [`../docs/integration-contract.md`](../docs/integration-contract.md)
- API reference: [`../docs/openapi.json`](../docs/openapi.json), also served at `/docs` when `DOCS_ENABLED=true`
- Phase 4 report (architecture, results, historical Phase 4 benchmarks): [`../docs/phase-4-backend.md`](../docs/phase-4-backend.md)

## Quick start (no Docker required)

```bash
cd server
npm ci
npm run db:local          # starts a persistent local PostgreSQL 18 on 127.0.0.1:54329 (embedded-postgres)
                          # creates the signalcare and signalcare_test databases, applies migrations, prints URLs
                          # leave it running; Ctrl-C stops it, and data stays in .local/postgres
cp .env.example .env      # in a second terminal; the defaults match db:local
npm run db:generate
npm run db:seed           # optional: SYNTHETIC demonstration data (prints demo logins and a device token)
npm run dev               # http://127.0.0.1:3000 (docs at /docs)
```

Check it is running:

```bash
curl -s localhost:3000/health/live     # {"status":"ok","uptimeSeconds":…}
curl -s localhost:3000/health/ready    # {"status":"ready","database":"ok","migrations":1}
```

Simulate an edge device with the token printed by the seed, or one from `POST /v1/subjects/:id/devices`:

```bash
SIGNALCARE_DEVICE_TOKEN=scd_… npx tsx scripts/simulate-device.ts   # heartbeats + synthetic 30 s windows; Ctrl-C ends the session
```

### With Docker Compose

```bash
cd server
docker compose up --build   # postgres:18 → one-shot migrate job → api on 127.0.0.1:3000
```

The Compose file uses local-only placeholder credentials. Docker was not available on the Phase 4 development machine. Instead, the `docker` job in CI builds both image targets, checks that the runtime image runs as a non-root user, and starts this Compose stack. It then waits for `/health/ready` to report the applied migration, checks that the migrate job exited 0, and registers an account inside the container.

## Commands

| Command | Purpose |
|---------|---------|
| `npm run dev` | Watch mode (tsx) |
| `npm run build` / `npm start` | Generate the Prisma client, compile to `dist/`, run with Node |
| `npm test` | Unit and integration tests against a **real** PostgreSQL (see below) |
| `npm run typecheck` / `npm run lint` | `tsc --noEmit` / ESLint |
| `npm run db:migrate` | `prisma migrate deploy` (production-safe, applies committed migrations only) |
| `npm run db:migrate:dev` | Create a new migration from schema changes (development only) |
| `npm run db:seed` | Replace the synthetic demo data. Refuses to run when `NODE_ENV=production` |
| `npm run db:local` | Local embedded PostgreSQL for machines without Docker |
| `npm run retention:purge` | Run the retention purge once (for a scheduled job) |
| `npm run openapi` | Regenerate `../docs/openapi.json` (CI fails if it is stale) |
| `npm run build && npm run bench` | Synthetic load benchmark. The figures in the Phase 4 report are historical (`78f33fe`); Phase 4b has not been benchmarked |

### Tests

`npm test` uses `TEST_DATABASE_URL` if it is set. Otherwise it starts a throwaway embedded PostgreSQL 18 cluster in a temporary directory, applies the migrations and removes it afterwards. Test files run serially against one database. Each test creates its own accounts and subjects, so tests don't share state.

## Configuration

Every variable is validated at startup with Zod. Invalid configuration exits with code 78 and a readable message. See [`.env.example`](.env.example) for the full list with comments. The most important variables:

| Variable | Default | Notes |
|----------|---------|-------|
| `DATABASE_URL` | none (required) | PostgreSQL URL. Each connection is pinned to `TimeZone=UTC`. Production requires `sslmode=verify-full` (see *Production configuration*) |
| `HOST` / `PORT` | `127.0.0.1` / `3000` | The container image sets `HOST=0.0.0.0` |
| `CORS_ORIGINS` | empty (CORS off) | Comma-separated list of allowed origins |
| `TRUST_PROXY_HOPS` | `0` | Set to `1` behind exactly one load balancer (ALB). Must be set explicitly in production |
| `SESSION_TTL_HOURS` / `SESSION_IDLE_TIMEOUT_MINUTES` | `168` / `1440` | Absolute expiry and idle timeout for account sessions |
| `ARGON2_MEMORY_KIB` / `ARGON2_ITERATIONS` | `19456` / `2` | Production refuses settings below the OWASP argon2id minimum |
| `RATE_LIMIT_*_PER_MINUTE` | 600 global, 10 auth, 240 device, 30 realtime | The global limit applies per IP to every request before authentication (health checks excepted); device limits are keyed by the authenticated device. In memory, per instance |
| `REGISTRATION_MODE` | `invite` in production, else `open` | `closed`, `invite` or `open`; see *Accounts and email* |
| `EMAIL_TRANSPORT` | `none` | `none`, `console` (development only) or `webhook` (signed POST to a relay you run) |
| `REQUIRE_VERIFIED_EMAIL` | `false` | Creating subjects and registering devices needs a verified email (by link, or by an email-bound registration invite) |
| `ALLOW_OWNER_INVITATIONS` | `false` | Whether caregiver invitations (bearer links) may grant OWNER |
| `AUTH_LOCKOUT_*` | 5 attempts / 15 min, 60 s doubling to 900 s | Per-account login throttling, stored in PostgreSQL |
| `PASSWORD_HASH_CONCURRENCY` / `PASSWORD_HASH_QUEUE` | `4` / `32` | Bounded argon2 work; beyond the queue requests get 503 `server_busy` |
| `QUOTA_*` | 10 subjects/account, 5 devices/subject, 20 members, 20 pending invitations, 50,000 ingest records/device/day | `409 quota_exceeded`; the daily ingest budget returns `429 ingest_quota_exceeded` |
| `DEVICE_CREDENTIAL_TTL_DAYS` / `…_ROTATION_GRACE_SECONDS` | `90` / `300` | Device credentials expire; devices rotate with `POST /v1/device/credential` |
| `DEVICE_HEARTBEAT_SECONDS` / `DEVICE_MISSED_HEARTBEATS` | `15` / `3` | A device is UNAVAILABLE after 45 s of silence |
| `REALTIME_BUS` | `local` | Use `postgres` (LISTEN/NOTIFY) when running more than one API instance. Must be set explicitly in production |
| `DOCS_ENABLED` | `true`, but `false` in production | Swagger UI at `/docs` |
| `BACKGROUND_JOBS` | `true` | Availability sweeper and hourly retention purge. Safe to run on every instance |

### Production configuration

With `NODE_ENV=production` (the container image), the server refuses to start (exit code 78) unless all of the following hold:

- `DATABASE_URL` uses `sslmode=verify-full`, or `ALLOW_PLAINTEXT_DATABASE=true` is set. Plaintext is meant only for a private local network such as the Compose stack.
- `REALTIME_BUS` and `TRUST_PROXY_HOPS` are set explicitly.
- `ARGON2_MEMORY_KIB` is at least 19456.
- CORS origins, `APP_BASE_URL` and the email webhook use HTTPS (CORS may use http only for localhost).
- `EMAIL_TRANSPORT` is not `console`.
- `REGISTRATION_MODE=open` is combined with `EMAIL_TRANSPORT=webhook` and `REQUIRE_VERIFIED_EMAIL=true`.

**Database TLS (Amazon RDS).** Include the RDS CA bundle in the image or mount it, then use:

```
postgresql://USER:PASS@<instance>.<region>.rds.amazonaws.com:5432/signalcare?sslmode=verify-full&sslrootcert=/etc/ssl/rds/global-bundle.pem
```

`verify-full` checks both the certificate chain and the host name. The application pool, the realtime bus and `prisma migrate deploy` all read the same URL. `test/integration/tls.test.ts` checks all three against a server certificate from a throwaway CA.

### Accounts and email

- **Registration modes.** `closed` refuses all registration. `invite` needs an `inviteToken`: either a registration invite or a caregiver invitation, which also joins its subject. `open` is for development, or for production with verified email.
- **Creating an invite.** Run `npm run invite:create -- --email person@example.org --days 7`, or inside the container `node dist/scripts/registration-invite.js --email person@example.org --days 7`. The token is printed once; only its hash is stored.
- **Tester enrollment without a relay.** Bind the invite with `--email` and send the token only to that address. Registering with it marks the address verified. An invite without `--email` creates an unverified account. See [§4.5 of the Phase 4b report](../docs/phase-4b-security-hardening.md#45-tester-enrollment-without-an-email-relay).
- **Owner invitations.** Off by default (`ALLOW_OWNER_INVITATIONS=false`): invitations are bearer links, so they grant at most CAREGIVER. Promote a joined member to add a co-owner.
- **Verification and reset.** These use single-use, expiring, hashed tokens. Email links put the token in the URL fragment.
- **Email transport.** The backend never claims an email was delivered. It records what the transport answered: `not_configured`, `accepted_by_relay` or `relay_failed`. The `webhook` transport POSTs HMAC-signed JSON to an HTTPS relay that you operate. The format and the verification steps are in [`docs/phase-4b-security-hardening.md`](../docs/phase-4b-security-hardening.md#43-email-transport-provider-independent).
- **Without a relay.** Keep `REGISTRATION_MODE=invite` or `closed` and set `REQUIRE_VERIFIED_EMAIL=true`. Self-service password recovery is then unavailable, and no operator recovery tool exists.

## Data retention and deletion

| Data | Retention |
|------|-----------|
| Observations, predictions, events (with reviews), baselines, ended sessions, device status history | Per subject `retentionDays` (default **30**, allowed 1–365), measured from the record's end time |
| Ingest batch idempotency records | 7 days |
| Account sessions | Removed 30 days after expiry or revocation |
| WebSocket tickets | Removed 1 hour after expiry (they are valid for 30 s) |
| Email verification and password reset tokens | Removed 1 day after expiry |
| Registration invites | Removed 30 days after expiry |
| Login throttle counters, daily ingest counters | Removed after 1 day (unlocked) and 7 days |
| Audit log | `AUDIT_RETENTION_DAYS` (default 365). Entries hold ids and actions, never credentials or feature values |

Deletion paths, all available through the API:

- `DELETE /v1/me` (requires the password) deletes the account and every subject it solely owns. Cascading deletes cover sessions, observations, predictions, events, reviews, devices and consent records. Open WebSockets are closed.
- `DELETE /v1/subjects/:id` (owner) deletes a subject and all of its data.
- `POST /v1/subjects/:id/data-deletions` (owner) deletes the selected kinds of derived data, optionally only data older than a given time.
- Withdrawing consent can delete all of the subject's derived data at the same time.

The purge runs hourly inside the API (`RETENTION_SWEEP_MINUTES`) or as a scheduled task (`npm run retention:purge`). Deleted rows remain in PostgreSQL backups until those backups expire. Set the backup retention to match.

## Deploying to AWS (plan, not provisioned)

```
Route 53 → ALB (HTTPS, ACM cert, idle timeout ≥ 120 s for WebSockets)
            └─► ECS Fargate service: api  (2+ tasks, multi-AZ, HOST=0.0.0.0, TRUST_PROXY_HOPS=1, REALTIME_BUS=postgres,
                     │                         DATABASE_URL with sslmode=verify-full + RDS CA bundle, UV_THREADPOOL_SIZE ≥ 8)
                     │   health check: GET /health/ready
                     └─► RDS for PostgreSQL 18 (Multi-AZ, encrypted, automated backups, private subnets)
ECS one-off task: migrate image target (`prisma migrate deploy`), run before each deploy
EventBridge Scheduler → ECS task: npm run retention:purge   (or keep BACKGROUND_JOBS=true)
Secrets Manager → DATABASE_URL · CloudWatch Logs (JSON logs, already redacted) · CloudWatch alarms on 5xx, latency, CPU, DB connections
```

1. Build both Dockerfile targets (`migrate`, `runtime`) in CI and push them to ECR.
2. Run the migrate task, wait for it to succeed, then roll the API service. Migrations are forward-only and must stay compatible with the previous app version during a rollout.
3. Keep `DATABASE_POOL_MAX × task count` below the RDS connection limit, or add RDS Proxy.
4. While the PostgreSQL notification listener is reconnecting, `GET /health/ready` answers 503 (`realtimeBus: "reconnecting"`), and that task's WebSockets are closed with 1012. The ALB routes clients to healthy tasks.
5. Let ECS send SIGTERM. The server drains in-flight requests and closes WebSockets with code 1001, so clients reconnect to healthy tasks.
6. Configure the ALB to accept the `x-request-id` the API returns, and use it to correlate CloudWatch log lines.

Estimated cost and sizing still have to be measured on AWS. The local benchmarks in the Phase 4 report don't transfer directly.
