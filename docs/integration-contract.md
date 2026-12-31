# SignalCare edge → backend integration contract (v1.0)

Status: **initial contract for Phase 4.** It is based on the Phase 2 behavioral event schema and the Phase 1 temporal transition detector. The final Phase 3B model integration will happen after Codex's Phase 3B work is frozen. The contract is versioned so that work can proceed without a breaking change.

Sources of truth:

- Machine-readable definition: [`server/src/modules/ingest/contract.ts`](../server/src/modules/ingest/contract.ts) (Zod), also published as OpenAPI 3.1 in [`openapi.json`](openapi.json).
- Validation tests: [`server/test/unit/contract.test.ts`](../server/test/unit/contract.test.ts) and [`server/test/integration/ingest.test.ts`](../server/test/integration/ingest.test.ts).
- Fixtures: [`server/test/fixtures/contract/`](../server/test/fixtures/contract). Every fixture is **synthetic**. Each has a `_fixture` field that says so, and none is derived from a person or a recording.

SignalCare is not a medical device. Nothing in this contract is a diagnosis, a clinical measurement or an emergency signal. Events are prompts for a person to review.

## 1. Principles

1. **Raw footage never leaves the device.** The backend accepts only derived, numeric summaries. Request objects are *strict*: unknown fields such as landmarks, images, names or free-form identity data are rejected with `400 validation_error`. They are never silently stored. See the `invalid/raw-landmarks.json` and `invalid/free-text-identity.json` fixtures.
2. **Three separate record kinds.** Each kind has its own table and lifecycle, and none is ever folded into another:
   - **Observations**: derived measurements for a time window.
   - **Predictions**: model or rule outputs, with model identity.
   - **Behavioral events**: reviewable items that a person can acknowledge, resolve and label.
3. **Model-agnostic.** Every producer identifies itself with an id and a version, and states its feature schema version. The backend has no built-in knowledge of a particular model.
4. **Scores have an explicit kind and are never thresholded by the backend.** A heuristic deviation is not a probability. The backend stores and displays scores, and notification filtering uses only event type and quiet hours. Thresholds belong to the detector and are recorded in its version string.
5. **Consent gates everything.** Data is accepted only for a session bound to an active consent record, and only for the record kinds that consent's scopes cover.
6. **Idempotent and order-tolerant.** Devices buffer and retry. Every record carries a client-generated id, every batch carries a batch id, and out-of-order delivery is expected.

## 2. Versioning

- Every ingestion and baseline payload carries `contractVersion: "MAJOR.MINOR"`. This server accepts major `1` with minor `≤ 0`.
- **Minor versions** may add optional fields, new feature schemas or new enum values that older servers can reject safely. A device must not send a minor version newer than the server reports. The server answers `422 unsupported_contract_version` instead of dropping unknown data.
- **Major versions** may remove or redefine fields. A new major version would get a separate route or a parallel parser. v1 is not changed in place.
- Feature schemas (`featureSchemaVersion`) and detector or model versions are versioned independently of the contract.

## 3. Device lifecycle

All device endpoints require `Authorization: Bearer scd_…`. The device credential is issued once when a caregiver registers the device, and the server stores only its SHA-256 hash. Credentials expire after `DEVICE_CREDENTIAL_TTL_DAYS` (default 90). `credentialExpiresAt` is returned at registration, by heartbeats and by `GET /v1/device/me`; see §3.3 for rotation.

```
register (caregiver) ─► heartbeat ─► POST /v1/device/sessions ─► POST /v1/device/ingest … ─► POST /v1/device/sessions/:id/end
                         ▲    │
                         └────┘ every DEVICE_HEARTBEAT_SECONDS (default 15 s)
```

### 3.1 Heartbeats: `POST /v1/device/heartbeat`

```json
{ "tracking": "OBSERVED", "softwareVersion": "edge-0.4.0", "sentAt": "2026-12-01T10:05:00Z" }
```

`tracking` is one of `OBSERVED`, `UNAVAILABLE`, `PAUSED` or `IDLE`. The server records **its own** receive time, not `sentAt`. The response tells the device the server time, whether consent is active and with which scopes, and which session the server considers active. A device should stop sending data when `consent.active` is `false`.

**Availability semantics.** These are safety-relevant:

| Availability      | Meaning (also returned as `meaning` in API responses) |
|-------------------|------------------------------------------------------|
| `ONLINE`          | The device is sending heartbeats. |
| `UNAVAILABLE`     | No heartbeat for `interval × DEVICE_MISSED_HEARTBEATS` (default 45 s). **Nothing is being observed. The person's state is unknown, not safe.** |
| `NEVER_CONNECTED` | The device has not connected yet. Nothing is being observed. |
| `REVOKED`         | The credential was revoked. Nothing is being observed. |

Availability is computed from heartbeat age on every read, so a delayed background sweeper cannot make a silent device look online. A background sweeper also records `ONLINE → UNAVAILABLE` transitions in `device_status_changes` and broadcasts them over realtime. A device's tracking state is shown only while the device is `ONLINE`. The subject-level status is `UNAVAILABLE`, not "no events", when every device is silent.

### 3.2 Sessions

`POST /v1/device/sessions`

```json
{ "clientSessionId": "phase2-session-uuid", "sourceKind": "camera", "startedAt": "…", "configuration": { "ruleVersion": "behavior-1" } }
```

- Requires an active consent. Without one the server returns `403 consent_required`. The check runs inside the transaction that creates the session, under a lock on the consent record, so a withdrawal that commits first is always seen.
- Idempotent on `(device, clientSessionId)`: repeating the call returns the same session with status 200. A session that has already ended returns `409 session_ended`.
- Starting a new session ends any other active session on the device with reason `SUPERSEDED`. A device has at most one active session, enforced by a partial unique index.
- `startedAt` must be within `max(CLOCK_SKEW_SECONDS, 60 s)` of server time. Otherwise the server returns `422 invalid_timestamp`.
- `configuration` is a bounded JSON object (≤ 4 KiB, depth ≤ 3) for detector settings and versions.

### 3.3 Credential lifetime and rotation (Phase 4b)

`POST /v1/device/credential` (no body) returns `{credential, credentialExpiresAt, previousCredentialValidUntil}`.

- **Rotate early.** Rotate well before `credentialExpiresAt`, for example when fewer than 7 days remain.
- **Order of storage.** Store the new credential durably before discarding the old one.
- **Grace period.** The credential used for the call stays valid until `previousCredentialValidUntil` (`DEVICE_CREDENTIAL_ROTATION_GRACE_SECONDS`, default 300 s; `null` when the grace period is 0).
- **Lost response.** If the response is lost, call again with the old credential. You get another new credential, and the grace deadline is not extended.
- **Caregiver replacement.** `POST /v1/devices/:id/credential` (caregiver) and revocation invalidate every credential of the device immediately.
- **Expired credential.** `401 credential_expired` means the credential has expired, and the device must be paired again.

`POST /v1/device/sessions/:sessionId/end` is idempotent and records end reason `DEVICE_STOPPED`. Sessions can also end with `USER_STOPPED` (a caregiver), `CONSENT_WITHDRAWN`, `DEVICE_REVOKED` or `SUPERSEDED`.

## 4. Ingestion: `POST /v1/device/ingest`

```json
{
  "contractVersion": "1.0",
  "batchId": "edge-batch-000123",
  "sessionId": "<server session uuid>",
  "sentAt": "2026-12-01T10:05:01.250Z",
  "observations": [ … ],
  "predictions":  [ … ],
  "events":       [ … ]
}
```

A batch must contain at least one record and at most `INGEST_MAX_ITEMS` records (default 1000; otherwise `422 batch_too_large`). The request body is capped at `BODY_LIMIT_BYTES` (default 1 MiB).

### 4.1 Common fields

| Field | Rules |
|-------|-------|
| `observationId` / `predictionId` / `eventId` | Client id, 1–128 chars of `[A-Za-z0-9._:/-]`, unique within the session. Used as the idempotency key. |
| `startedAt`, `endedAt` | ISO 8601 with an offset. `endedAt ≥ startedAt`, and the span is ≤ 1 hour. |
| `mediaStartMs`, `mediaEndMs` | Optional media-clock offsets (ms since session start). If both are given, `end ≥ start`. |
| `coverage` | Valid observed seconds divided by elapsed seconds, in `[0, 1]`. |
| `trackingQuality` | Mean pose visibility over valid time, in `[0, 1]`. Use `null` when nothing was observed. |

### 4.2 Observations (derived features)

```json
{
  "observationId": "obs-0001",
  "featureSchemaVersion": "signalcare.window.v1",
  "startedAt": "2026-12-01T10:03:30.000Z",
  "endedAt":   "2026-12-01T10:04:00.000Z",
  "coverage": 0.967,
  "trackingQuality": 0.871,
  "features": { "windowSeconds": 30, "activeSeconds": 11.2, "…": "…" }
}
```

**Feature schema registry.** Registered schemas are validated strictly. Any other `featureSchemaVersion` is accepted as a flat map of at most 64 numbers or nulls, with keys matching `^[A-Za-z][A-Za-z0-9_]{0,63}$`. A new model can therefore send features without a server release. Registering a schema later adds strict validation.

`signalcare.window.v1` maps the Phase 2 `Summary` from `my-react-app/src/cv/behavior/windows.ts`:

| Feature | Type | Unit / meaning |
|---------|------|----------------|
| `windowSeconds` | number > 0, ≤ 3600 | Window length (30 s in Phase 2) |
| `activeSeconds`, `inactiveSeconds`, `missingSeconds` | number ≥ 0 | Seconds moving, still, and without valid tracking |
| `orientationSeconds` | `{upright, inclined, horizontal}` or `null` | Seconds spent in each torso orientation |
| `movement` | number ≥ 0 or `null` | Mean torso-normalised movement (torso lengths/s) |
| `variability` | number ≥ 0 or `null` | Movement variability (torso lengths/s) |
| `stillSeconds` | number ≥ 0 or `null` | Longest still run in the window (s) |
| `transitions` | number ≥ 0 or `null` | Posture transitions per valid minute |

A window with no valid tracking uses `coverage: 0`, `trackingQuality: null` and `null` metrics. It is stored as such, so a gap is recorded rather than read as inactivity.

### 4.3 Predictions (model or rule outputs)

```json
{
  "predictionId": "pred-0001",
  "modelId": "example-temporal-classifier",
  "modelVersion": "0.1.0",
  "featureSchemaVersion": "example.pose-sequence.v1",
  "label": "possible_fall",
  "score": 1.73,
  "scoreKind": "uncalibrated_score",
  "startedAt": "…", "endedAt": "…",
  "coverage": 0.9, "trackingQuality": 0.82,
  "outputs": { "logit_possible_fall": 1.73, "logit_other": -0.4 }
}
```

- `label` is the predicted class or output name. Its meaning is defined by the model's own documentation, not by the backend. Abstentions such as `abstain_low_tracking` with `scoreKind: "none"` are valid predictions.
- `outputs` holds up to 32 optional numeric values, such as per-class logits.
- Model ids and numbers in `model-prediction-batch.json` are placeholders. They are not Codex's Phase 3B format or results.

### 4.4 Score kinds

| `scoreKind` | `score` | Meaning |
|-------------|---------|---------|
| `calibrated_probability` | required, within `[0, 1]` | Probability after calibration on held-out data. Only use this if the model was actually calibrated. |
| `uncalibrated_score` | required, any finite number | Classifier output, logit or heuristic score. **Not a probability**, even if it happens to fall in `[0, 1]`. |
| `robust_deviation` | required, any finite number | Signed deviation from a personal baseline: `(observed − median) / scale`. This is the Phase 2 rule score. |
| `none` | must be `null` or omitted | No numeric score, for example a rule that fires or doesn't. |

Rejected examples are in `invalid/probability-out-of-range.json` and `invalid/heuristic-without-kind.json`. The backend never compares scores with a threshold. The UI should show the score kind next to any score.

### 4.5 Behavioral events (reviewable)

```json
{
  "eventId": "3f9a7c1e-2d64-4c1b-8f0e-6a5b4c3d2e1f",
  "eventType": "behavior.movement",
  "detector": { "kind": "rule", "id": "behavior", "version": "behavior-1" },
  "baselineVersion": "0c9e8d7f-…/0",
  "featureSchemaVersion": "signalcare.window.v1",
  "predictionId": "pred-0001",
  "startedAt": "…", "endedAt": "…",
  "observedValue": 0.021,
  "referenceValue": 0.236,
  "score": -4.35,
  "scoreKind": "robust_deviation",
  "coverage": 0.95,
  "summary": "Low movement across 2 consecutive 30s windows",
  "evidence": { "descentTorsoLengths": 0.82 }
}
```

- `detector.kind` is `rule` or `model`. `id` and `version` identify the exact detector, including its thresholds.
- `predictionId` is optional. When it names a prediction in the same session, from this batch or an earlier one, the event is linked to that prediction.
- `summary` (≤ 500 characters) is short machine-generated evidence text. It must not contain personal details.
- `evidence` holds up to 32 scalar fields (number, string ≤ 64 characters, boolean, or null).
- Events start as `OPEN`. Caregivers acknowledge, resolve and label them through the API. Labels are `OBSERVED`, `DISMISSED` and `UNCERTAIN`, and reviews are append-only. The device never sets review state.

#### Mapping from current edge outputs

| Edge output | `eventType` | `detector` | Score | Other fields |
|-------------|-------------|------------|-------|--------------|
| Phase 2 `BehaviorEvent` (`engine.ts`) | `behavior.<type>`: `behavior.movement`, `behavior.variability`, `behavior.stillSeconds` or `behavior.transitions` | `{kind:"rule", id:"behavior", version: ruleVersion}` (currently `behavior-1`) | `score` with `scoreKind: "robust_deviation"` | `id → eventId`, `startMs/endMs → mediaStartMs/mediaEndMs` (plus absolute times), `observed → observedValue`, `reference → referenceValue`, `coverage`, `baselineVersion`, `evidence` (string) `→ summary` |
| Phase 1 `possible_fall` (`temporalDetector.js`) | `transition.possible_fall` | `{kind:"rule", id:"temporal-transition", version:"phase1-temporal-1"}` | `scoreKind: "none"` | `evidence: {descentTorsoLengths, initialTorsoAngle, currentTorsoAngle, horizontalDurationMs}` |

Phase 2 fields that are **not** sent:

- `subjectId`: the server derives the subject from the device credential.
- `sessionId`: the server session id is used instead, and the edge session id becomes `clientSessionId`.
- `review`: review state belongs to the server.

The future Phase 3B classifier is expected to send `predictions` with its own `modelId` and `modelVersion`. If it raises reviewable items, it should send `events` with `detector.kind: "model"` and a `predictionId` link. Its score kind should reflect whether it was calibrated.

### 4.6 Timestamp policy

Each record is checked on its own. A rejected record does not fail the batch.

| Reason | Condition |
|--------|-----------|
| `before_session_or_consent` | `startedAt` < max(session start, consent granted) − `CLOCK_SKEW_SECONDS` (default 120 s) |
| `future_timestamp` | `endedAt` > server time + skew |
| `stale` | `endedAt` older than `MAX_OBSERVATION_AGE_HOURS` (default 24 h) |
| `after_session_end` | Session ended and `endedAt` > session end + skew |
| `scope_not_consented` | The active consent does not include this record kind's scope |

Out-of-order records are accepted. Buffered records can be uploaded after a normal session end if they fall inside the session. The response counts `outOfOrder` observations, and `last_observation_at` only ever moves forward.

### 4.7 Idempotency

- **Record level:** `(session, client id)` is unique per kind. A repeated id is reported as `duplicate` and not stored again. This holds within a batch, across batches and under concurrent requests (`INSERT … ON CONFLICT DO NOTHING RETURNING`).
- **Batch level:** `(device, batchId)` is unique.
  - Retrying with the **same body** returns the stored result with `replayed: true` and changes nothing.
  - Reusing a `batchId` with a **different body** returns `409 batch_id_reused`. The body is compared by SHA-256 of its JSON serialization.
  - If two identical requests race, one wins. The other receives the winner's result, or `409 batch_in_progress` if the winner has not committed yet. Clients should retry `batch_in_progress` after a short delay.
- Batch records are kept for 7 days. Retries within that window are safe.

### 4.8 Response

```json
{
  "batchId": "edge-batch-000123",
  "sessionId": "…",
  "contractVersion": "1.0",
  "replayed": false,
  "receivedAt": "2026-12-01T10:05:01.402Z",
  "counts": {
    "observations": { "accepted": 2, "duplicate": 0, "rejected": 0 },
    "predictions":  { "accepted": 0, "duplicate": 0, "rejected": 0 },
    "events":       { "accepted": 1, "duplicate": 0, "rejected": 1 }
  },
  "outOfOrder": 0,
  "rejected": [ { "kind": "events", "id": "fall-1", "reason": "future_timestamp" } ],
  "events": [
    { "eventId": "3f9a…", "id": "<server uuid>", "status": "accepted" },
    { "eventId": "fall-1", "id": null, "status": "rejected" }
  ]
}
```

A device should treat `accepted` and `duplicate` as delivered, drop `rejected` records without retrying them, and retry the whole batch with the same `batchId` on network errors and 5xx responses.

### 4.9 Batch-level errors

| Status | Code | Meaning / device action |
|--------|------|-------------------------|
| 400 | `validation_error` | Schema violation. `details` lists issue paths such as `observations.0.features.movement`. Fix the producer and do not retry unchanged. |
| 401 | `unauthorized` | Missing, invalid or revoked credential. A revocation that commits while a batch is in flight waits for that batch; later batches get 401. |
| 401 | `credential_expired` | The credential passed `credentialExpiresAt`. Pair the device again. |
| 403 | `consent_withdrawn` | Consent for this session was withdrawn. Stop sending and discard the buffer. This is decided inside the ingest transaction, so no batch is stored after a withdrawal commits. |
| 404 | `not_found` | The session does not exist or belongs to another device. This also applies after a withdrawal with `deleteData: true`, which deletes the session. Discard the buffer. |
| 409 | `session_closed` | The device was revoked. |
| 409 | `batch_id_reused` | The same `batchId` was sent with a different body. Generate a new id. |
| 409 | `batch_in_progress` | A concurrent identical request is still committing. Retry shortly. |
| 422 | `unsupported_contract_version`, `batch_too_large` | See §2 and §4. |
| 429 | `rate_limited` | Back off (`Retry-After`). The limit is per authenticated device (`RATE_LIMIT_DEVICE_PER_MINUTE`, default 240). A per-IP limit applies before authentication. |
| 429 | `ingest_quota_exceeded` | The device's daily record budget (`QUOTA_INGEST_RECORDS_PER_DEVICE_PER_DAY`) would be exceeded. The whole batch was rejected. Wait `details.retryAfterSeconds` (until the next UTC midnight). |

All errors share one envelope: `{"error": {"code", "message", "requestId", "details?"}}`.

## 5. Consent scopes

Consent is recorded per subject by an owner, with basis `SELF` or `AUTHORIZED_REPRESENTATIVE` and an explicit attestation. At most one consent is active per subject.

| Scope | Allows |
|-------|--------|
| `derived_observations` | Observations |
| `model_predictions` | Predictions |
| `behavioral_events` | Events |
| `baseline_snapshots` | Baseline snapshots |

When consent is withdrawn, active sessions end with `CONSENT_WITHDRAWN` and further ingestion is refused. The withdrawer can also choose to delete all derived data for the subject.

## 6. Baseline snapshots: `POST /v1/device/baselines`

Phase 2 keeps a personal baseline per time-of-day bucket. The device may share a **summary** of it: per-metric robust reference (median) and scale. It never sends the accepted raw rows.

```json
{
  "contractVersion": "1.0",
  "snapshotId": "0c9e8d7f-…/0",
  "baselineVersion": "0c9e8d7f-…/0",
  "featureSchemaVersion": "signalcare.window.v1",
  "ruleVersion": "behavior-1",
  "bucketIndex": 0, "bucketHours": 6,
  "sampleCount": 120, "requiredSamples": 120, "mature": true,
  "capturedAt": "2026-12-01T10:00:00Z",
  "statistics": { "movement": { "reference": 0.236, "scale": 0.048 } }
}
```

- `bucketHours` must divide 24 and `bucketIndex` must fit within it.
- `sampleCount ≤ requiredSamples`, and `mature` is allowed only when they are equal.
- Requires the `baseline_snapshots` scope. Idempotent on `(subject, snapshotId)`: returns 201 when created and 200 on repeat.

## 7. Realtime protocol <a id="realtime"></a>

For caregivers' clients, not devices.

1. `POST /v1/realtime/tickets` with the account bearer token returns `{ticket: "sct_…", expiresAt}`. The ticket is single-use and valid for `REALTIME_TICKET_SECONDS` (default 30 s). Tickets keep long-lived tokens out of URLs and proxy logs.
2. Connect with `GET /v1/realtime?ticket=sct_…` (WebSocket). The upgrade is refused (401) if the ticket is invalid, expired or already used, or if its session is revoked, idle or older than the account's last password change. It is also refused (429) if the account already has `REALTIME_MAX_CONNECTIONS_PER_ACCOUNT` (default 5) connections open. Both the ticket request and the upgrade answer `503 realtime_unavailable` (with `Retry-After`) while the server's notification listener is reconnecting; retry with backoff.
3. The server sends `{"type":"hello", connectionId, serverTime, heartbeatSeconds, topics, limits}`.

**Client → server messages** (JSON text, ≤ 4 KiB, ≤ 30 messages per 10 s):

```json
{ "type": "subscribe", "subjectId": "<uuid>", "topics": ["status","events"], "since": "2026-12-01T10:00:00Z" }
{ "type": "unsubscribe", "subjectId": "<uuid>" }
{ "type": "ping", "id": "optional" }
```

Topics are `status`, `devices`, `observations`, `events` and `reviews`. Omitting `topics` subscribes to all of them.

**Server → client messages:**

| `type` | When |
|--------|------|
| `subscribed` | Membership was checked against the database (on every subscribe). Includes the account's `role`. |
| `snapshot` | Immediately after subscribing to `status` or `devices`: the full subject status, so a reconnecting client doesn't depend on missed updates. |
| `replay` | If `since` was given: events updated since then (≤ 100, with `truncated` set when more exist). Fetch the rest through `GET /v1/subjects/:id/events`. |
| Live updates | Shape: `{type, subjectId, topic, occurredAt, notify, payload}`. `notify` applies the account's notification preferences (event types and quiet hours). Types by topic:<br>• `status`: `session.started`, `session.ended`, `monitoring.tracking`, `consent.granted`, `consent.withdrawn`, `baseline.snapshot`<br>• `devices`: `device.availability` (online, unavailable or revoked, with `meaning`)<br>• `observations`: `observation.batch`, `prediction.batch`<br>• `events`: `event.created`<br>• `reviews`: `event.acknowledged`, `event.resolved`, `event.reviewed` |
| `subscription.revoked` | Access was removed or the subject was deleted. Before every event the server re-checks each recipient's session and membership, so this can also arrive in place of an event the account may no longer see. Periodic revalidation (`REALTIME_REVALIDATE_SECONDS`, default 30) sends it too when a membership has disappeared. |
| `unsubscribed` | Acknowledges `unsubscribe`. |
| `error` | `invalid_message`, `subscription_denied` (not a member, or no such subject), `subscription_limit`, `internal_error`. |
| `pong` | Reply to `ping`. |

**Close codes:**

| Code | Meaning |
|------|---------|
| 1000 | Normal close |
| 1001 | Server shutting down: reconnect with backoff |
| 1008 | Policy violation, such as the message rate limit |
| 1012 | Service restart: the server's notification listener reconnected and may have missed updates, or an event's authorization check could not run, so the event was withheld. Reconnect with backoff and resubscribe with `since` |
| 1013 | Client too slow: buffered output exceeded `REALTIME_MAX_BUFFERED_BYTES` |
| 4401 | Auth session revoked, expired or idle, or the password was changed elsewhere: log in again |
| 4403 | Account deleted |

**Authorisation never goes stale.** A subscribe that races a membership removal answers `subscription_denied`. Open connections re-check sessions, credential versions and memberships every `REALTIME_REVALIDATE_SECONDS`, so a lost notification is corrected within that interval.

**Reconnect.** Get a fresh ticket, reconnect, and resubscribe with `since` set to the last `occurredAt` the client processed. The snapshot plus replay rebuilds the client's state. The server pings every `REALTIME_PING_SECONDS` and terminates connections that miss a pong. With `REALTIME_BUS=postgres`, messages are fanned out across API instances through PostgreSQL `LISTEN/NOTIFY`.

## 8. Fixtures

| File | Purpose |
|------|---------|
| `phase2-window-batch.json` | Valid. Two `signalcare.window.v1` windows (one with no tracking), a Phase 2 behavioral event and a Phase 1 possible-fall event |
| `model-prediction-batch.json` | Valid. Placeholder model predictions for all score kinds, including an abstention, plus a linked model event |
| `baseline-snapshot.json` | Valid baseline snapshot |
| `invalid/raw-landmarks.json` | Rejected: pose landmarks are not accepted |
| `invalid/free-text-identity.json` | Rejected: unexpected identity field |
| `invalid/probability-out-of-range.json` | Rejected: `calibrated_probability` outside `[0, 1]` |
| `invalid/heuristic-without-kind.json` | Rejected: score without `scoreKind` |
| `invalid/reversed-interval.json` | Rejected: `endedAt` before `startedAt` |
| `invalid/window-schema-violation.json` | Rejected: a registered feature schema with an unknown field |

Each invalid fixture states the `expectedPath` of the validation issue, and the unit tests assert it.

## 9. Open items for Phase 3B integration

- Register the Phase 3B feature schema, if a strict schema is wanted, once its features are frozen.
- Decide which Phase 3B outputs become reviewable `events` and which stay as `predictions` only. That decision belongs with the model's documentation and evaluation, not the backend.
- Use `calibrated_probability` only if calibration is actually performed and evaluated on held-out participants. Otherwise use `uncalibrated_score`.
- Have the edge client send its own `clientSessionId`, `batchId` and per-record ids generated with UUID v4 or a similar scheme, and persist its unsent buffer across reloads.
