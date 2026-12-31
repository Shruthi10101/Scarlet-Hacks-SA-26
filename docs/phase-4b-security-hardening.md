# SignalCare V2, Phase 4b: Security hardening

Branch `signalcare-v2/phase-4b-security-hardening`, based on the Phase 4 backend commit `78f33fe`. This phase fixes the findings of the Phase 4 security and release-readiness audit. Only `server/`, `docs/` and the server CI workflow change.

SignalCare is an experimental behavioral-observation system. Nothing in this phase is a claim of clinical validity, medical diagnosis, HIPAA compliance or emergency reliability. The audit's reproductions were run against `78f33fe`. Every result quoted here comes from the test suite in this branch, run against real PostgreSQL 18.

## 1. Findings and remediation status

**Fixed** means the defect is removed and a regression test reproduces the original race or condition and asserts the safe outcome. **Partial** means part of the finding is fixed and part remains, as described in the Limitations column. **Open** means nothing changed in this phase.

### Blockers for a public beta (High, and Medium items the audit marked mandatory)

| # | Finding | Status | Remediation | Tests | Remaining limitations |
|---|---|---|---|---|---|
| H1 | Ingest could commit after a consent withdrawal (A1). With `deleteData`, the result was a 500 foreign-key error. Deletion was a separate step after the withdrawal had committed. | **Fixed** | Ingest, session start and baseline upload take `FOR SHARE` on the consent row and then on the device row inside their transaction, and re-read state there. Withdrawal is one transaction: the consent `UPDATE`, ending sessions, the audit entry and the optional deletion. The `UPDATE` waits for in-flight batches, so their data is ended or deleted with them. Device revocation takes `FOR UPDATE` on the device, so it also waits for in-flight batches. Account deletion locks the account's subjects, re-reads its memberships until no unlocked one remains, then locks the consents and devices of the subjects it deletes, so it also waits for in-flight batches. | `races.test.ts`: A1 for both `deleteData` values; withdrawal waits for an in-flight batch, then deletes it; a failure during deletion rolls back the whole withdrawal and publishes nothing; session start, baseline upload and revocation each racing withdrawal or ingest; a rolled-back batch publishes nothing. Account deletion waits for an in-flight batch and then deletes the subject, its data and its device; withdrawal with deletion and account deletion serialize on the subject lock; device revocation racing account deletion never fails with a 500. | After a withdrawal with `deleteData: true`, the device's session no longer exists, so a further batch gets `404`, not `403`. See §3. |
| H2 | Write skew on the last-owner rule (A2: 15/15 runs left zero owners) and on co-owner account deletion (A3: 15/15 runs orphaned the subject). | **Fixed** | Every ownership or membership change locks the subject row (`withSubject`) and re-checks the actor's role inside the transaction. Account deletion locks all of the account's subjects in id order and recomputes sole ownership under those locks. A deferred constraint trigger, `subject_memberships_keep_owner`, rejects any transaction (raw SQL included) that leaves an existing subject without an `OWNER`. | A2 and A3, 10 concurrent trials each, always exactly one owner or a deleted subject. Also: an owner demoted while its request waits is refused (403); a removal waits for the owner's in-flight change; the trigger blocks raw `DELETE` and `UPDATE`. | None known. |
| H3 | Realtime revocation could be missed: the subscribe race (A5), no bus reconnect, a local bus by default, and `revalidate()` checked only the auth session. | **Fixed** | **Delivery-time authorization:** before each event is sent, one query re-checks every recipient's auth session (revoked, expired, idle, credential version) and membership of that subject. A recipient that lost access after the event committed does not receive it: a lost membership revokes the subscription, and a lost session closes the socket with 4401. This holds even if the revocation notice was lost, its publish failed, or it is still in flight. A notice that arrives while the check runs is honoured, because the subscription is re-read after the query. If the check cannot run, the event is not sent and its recipients are closed with **1012** (fail closed). A subscription is stored as *pending* before the membership check, so a revocation during the check discards the stale result (A5). After a socket attaches, its session is re-checked. Every `REALTIME_REVALIDATE_SECONDS` (30), open sockets re-check sessions and memberships even when no events flow. The PostgreSQL bus reconnects with backoff and a liveness probe. When the listener is lost, every socket closes with **1012**, readiness answers 503, and new tickets and upgrades answer `503 realtime_unavailable` until the listener is back. Production must set `REALTIME_BUS` explicitly. | A5; with periodic revalidation effectively off (600 s): an event committed after a membership was removed in the database without a notice is not delivered to that member (the owner still receives it); a session revoked, or a password changed, without a notice closes 4401 at the next event, which is not delivered; a revocation notice arriving during the delivery check stops that delivery; an injected failure of the check closes recipients with 1012, sends nothing, and the reconnecting client replays. Also revalidation after a lost `membership_revoked` and after a password change; a session revoked between ticket and upgrade (4401); `pg_terminate_backend` on the listener gives 1012, 503 readiness, 503 for new tickets and upgrades, then reconnect and delivery. Each of the first three new tests fails if the delivery check or the post-query re-check is removed (checked by temporarily disabling each). | The delivery check costs one database query per event that has realtime recipients, and its throughput is unmeasured. Snapshots and replays are authorized when the subscribe happens. A socket that receives no events keeps its connection until the next revalidation (at most 30 s), but receives no data it is not authorized for. |
| H4 | No per-account throttling, password reset or email verification. | **Fixed** (backend). Email delivery is **not provisioned** | Database-backed per-email login throttling (§4.1). Re-authentication throttling for password change and account deletion. Email verification and password reset use single-use, expiring tokens stored as SHA-256 hashes (§4.2). A provider-independent email transport that never claims delivery (§4.3). Registration modes `closed`, `invite` or `open`; production defaults to `invite` (§4.4). | `hardening.test.ts`: lockout cycle, parallel guesses, unknown email, re-auth throttle; verification and reset flows; expiry; single use; a password change invalidates reset links; a completed reset lifts a lockout; per-address request limits; registration modes; concurrent use of one invite. | No email relay exists. Until an operator runs one and tests it end to end, verification and self-service reset are unavailable, so keep `REGISTRATION_MODE=invite` or `closed`. An attacker who knows an email can keep that account locked out, at most `AUTH_LOCKOUT_MAX_SECONDS` (15 min) at a time. Reset still works. |
| M1 | A login that verified the old password before a password change committed kept a valid session (A4). | **Fixed** | `accounts.credential_version` and `auth_sessions.credential_version`. Password change and reset increment the account's version; the session that changed the password moves to the new version and every other session is revoked. Login re-reads the version `FOR SHARE` before creating a session and refuses on a mismatch. Authentication, realtime tickets and revalidation all compare the two versions. A password change is a compare-and-set on the hash that was verified. | A4 (now 401); a stale credential version is rejected; two concurrent changes give exactly one 204 and one 409. | None known. |
| M2 | No quotas. | **Fixed** (configurable) | Limits on subjects per account, devices per subject, members per subject and pending invitations per subject, plus an optional cap on the number of accounts. Each counts under a lock, so concurrent requests cannot overshoot, and returns `409 quota_exceeded` with `details.quota` and `details.limit`. A daily ingest record budget per device gets `429 ingest_quota_exceeded` and rolls back the whole batch. | Quota tests, including 5 concurrent subject creations against a limit of 2, and the ingest rollback test. | The device rate limit stays at 240/min, so the frontend's batching cadence is unchanged. Long-term storage is bounded by retention and the daily budget, not by a per-subject size cap. Invite mode replaces bot protection on registration. |
| M3 | Unbounded argon2 concurrency. | **Fixed** | `boundedHasher` runs at most `PASSWORD_HASH_CONCURRENCY` (4) hashes, with up to `PASSWORD_HASH_QUEUE` (32) waiting. Beyond that it answers `503 server_busy` with `Retry-After`. | Unit test (peak concurrency and queue overflow) and an integration 503 test. | Set `UV_THREADPOOL_SIZE` to at least the hash concurrency + 4 in the task definition. A per-IP ALB/WAF rule is still recommended. |
| M4 | No database TLS. | **Fixed** | Production refuses a `DATABASE_URL` without `sslmode=verify-full`, unless `ALLOW_PLAINTEXT_DATABASE=true` is set explicitly. `uselibpqcompat` is refused. The app pool, the bus and the Prisma CLI all use the same URL (§5). | `tls.test.ts`: a PostgreSQL server with a throwaway CA; verify-full with the right CA connects (`pg_stat_ssl.ssl = true`) and runs migrations; a wrong CA and a hostname mismatch are refused. Plus production config unit tests. | Not tested against Amazon RDS itself. The RDS CA bundle must be in the image or mounted (§5). |
| M5 | Unsafe production defaults: `DOCS_ENABLED`, `TRUST_PROXY_HOPS`, `REALTIME_BUS`. | **Fixed** | `DOCS_ENABLED` defaults to false in production. `TRUST_PROXY_HOPS` and `REALTIME_BUS` must be set explicitly. The console email transport is refused. HTTPS is required for the email webhook, `APP_BASE_URL` and CORS origins (http only for localhost). `open` registration requires the webhook transport and `REQUIRE_VERIFIED_EMAIL=true`. | `production-config.test.ts` (8 tests). CI checks that `/docs` answers 404 and that registration without an invite answers 403 in the production image. | None known. |
| M6 | Browser credential storage. | **Partial** (frontend) | Device credentials now expire and rotate (§3.3). Email links carry the token in the URL `#fragment`. `/v1` responses are `no-store`. | Device credential tests. | The backend cannot enforce how the single-page app stores tokens. See the frontend requirements in §3. |

### Lower findings

| Finding | Status | Notes |
|---|---|---|
| Invitations are bearer links not bound to an email and can grant OWNER (medium) | **Partial** | **OWNER invitations are disabled by default** (`ALLOW_OWNER_INVITATIONS=false`). Creating one answers `403 owner_invitation_disabled`. Redeeming one created earlier is refused the same way, whether through `/v1/invitations/accept` or registration. To add a co-owner, invite them as caregiver or viewer, then promote that known account with `PATCH /v1/subjects/{id}/members/{accountId}`, which locks the subject and is audited. Registration invites can be bound to one email address. Still open: CAREGIVER and VIEWER invitations remain bearer links that are not bound to an email, so anyone holding a leaked link can read that subject until the owner removes them. Owners should share invitations over a trusted channel, keep expiry short (default 72 h, max 168 h) and revoke unused ones. Tested: creation refused; a pre-existing OWNER invitation refused at accept and at registration (no account, no membership, invitation not consumed); invite then promote works. |
| Limits are per process | **Open** | IP and device rate limits and the WebSocket connection cap are still in memory per instance. Per-account login throttling and quotas are now in the database and shared across instances. |
| Device rate-limit key came from the attacker-supplied header | **Fixed** | A per-IP limit now runs before authentication on every request (health checks excepted). Device limits are keyed by the authenticated device id. Tested, including `X-Forwarded-For` spoofing with `TRUST_PROXY_HOPS=0` and 1. |
| Account enumeration through `409 email_taken` | **Partial** | In `invite` and `closed` modes, probing needs a valid invite. Password reset answers identically for unknown addresses. `409` is kept for frontend compatibility. |
| Wrong current password returns 401 | **Fixed** (compatible) | Still 401, but the code is now `invalid_password` instead of `unauthorized`, so clients can tell it apart from an invalid session. The audit suggested 403. 401 was kept so status-based handling in the Phase 5B client keeps working. |
| Data-deletion scope: the `sessions` kind cascades | **Open** | Unchanged: deleting `sessions` also removes those sessions' observations and events. |
| Unbatched retention purge | **Open** | Out of scope: no Prisma performance work in this phase. The purge also clears expired tokens, invites, throttle rows and usage counters. |
| Docker and AWS hygiene | **Partial** | Compose and CI state the production choices explicitly. CI no longer prints a session token. Still open: pinning images by digest, image scanning, separate migration and runtime database roles, a SIGTERM drain delay, log retention. |
| Isolation test sweep over every id-addressed route | **Open** | New tests cover the new routes; there is no table-driven sweep yet. |
| CAREGIVER can register, rotate and revoke devices | **Open** (product decision) | Unchanged. A caregiver-initiated credential replacement now revokes the old credential immediately. |

## 2. Lock order and transaction boundaries

The lock order is documented in [`server/src/lib/locks.ts`](../server/src/lib/locks.ts), and every multi-row write follows it:

```
subjects (id order) → accounts → consent_records → devices → monitoring_sessions → derived rows, batches, usage
```

Notifications (realtime bus messages and emails) are published only after the transaction commits. A rolled-back transaction publishes nothing. Deadlocks (`40P01`) and serialization failures (`40001`) are retried up to 3 attempts.

| Operation | Inside one transaction, in order | After commit |
|---|---|---|
| Ingest batch | Unlocked pre-check (fast failure) → consent `FOR SHARE` → device `FOR SHARE` → re-read the session → claim the batch → insert → daily usage upsert (over budget: roll back) → store the result | Publish observations and events |
| Session start, baseline upload | Active consent `FOR SHARE` → device `FOR SHARE` → scope and state checks → insert | Publish |
| Consent grant | Subject `FOR UPDATE` → owner check → insert | Publish |
| Consent withdrawal | Subject `FOR UPDATE` → owner check → consent `UPDATE` (waits for in-flight ingests) → end sessions → audit → optional data deletion | Publish `consent.withdrawn` |
| Device registration | Subject `FOR UPDATE` → caregiver check → device quota → insert | — |
| Device revocation, credential replacement | Subject `FOR SHARE` → caregiver check → device `FOR UPDATE` (waits for in-flight ingests) → update | Publish availability |
| Device-initiated rotation | Device `FOR UPDATE` → swap hashes | — |
| Member role change or removal | Subject `FOR UPDATE` → actor role check → last-owner check → update or delete. The deferred trigger re-checks at commit. | Publish `membership_revoked` |
| Invitation accept, registration with `sci_` | Role allowed (`OWNER` only with `ALLOW_OWNER_INVITATIONS`) → subject `FOR UPDATE` → membership and quota checks → conditional claim → insert membership | — |
| Registration with `sri_` | Insert account → conditional claim of the invite → if bound to this email, set `email_verified_at` and audit `account.email_verified` | Verification email only if not already verified and a transport exists |
| Subject deletion, data deletion | Subject `FOR UPDATE` → owner check → consents, then devices `FOR UPDATE` in id order → delete | Publish `subject_deleted` |
| Account deletion | All of the account's subjects `FOR UPDATE` in id order → re-read memberships and lock any newly granted subject (rare; may deadlock and is retried) → recompute sole ownership → consents, then devices `FOR UPDATE` of the subjects to delete (waits for in-flight ingests) → delete subjects → delete the account (cascades its sessions and memberships) | Publish `account_deleted`, session revocations, `subject_deleted` |
| Realtime delivery (not a transaction) | After the publishing transaction committed: one read of recipients' sessions and memberships → send only to those still authorized | — |
| Login | Read account (outside) → verify the hash → account `FOR SHARE` (compare `credential_version`) → create the session | — |
| Password change | Conditional `UPDATE accounts … WHERE password_hash = <verified>` (bumps the version) → update the current session → revoke the others → invalidate reset tokens | Publish session revocations |
| Registration with `MAX_ACCOUNTS` | Advisory lock → count → insert | Hand email to the transport |
| Throttle record | Throttle row `FOR UPDATE` (its own transaction, no other locks) | — |

## 3. Frontend and edge integration requirements (Phase 5B)

Compatibility: no endpoint was removed, and no response field was removed or renamed. No request field became mandatory, with one exception: in `invite` mode, registration needs `inviteToken`. Five endpoints are new. `docs/openapi.json` has been regenerated (50 paths, up from 45). Two behaviours changed by default: invitations can no longer grant `OWNER` (item 7), and realtime tickets are refused while the server's notification listener reconnects (item 13).

**Accounts (web app)**

1. **Registration**
   - Send `inviteToken` when the user has one. A caregiver invitation token (`sci_…`) works as the registration invite and joins its subject in the same step; the response then has `joined: {subjectId, role}`.
   - Handle these errors: `403 registration_closed`, `403 registration_invite_required`, `403 invite_invalid`, `403 owner_invitation_disabled` (an `sci_` token that grants OWNER), `409 email_taken`, `409 quota_exceeded`.
   - A registration invite bound to the user's email returns `account.emailVerified: true`. No verification email is sent, so do not tell the user to check their inbox.
2. **Email status.** Responses include `emailDelivery: "not_configured" | "queued"`. It describes what the server does with email, not delivery. `not_configured` means this server sends no email. `queued` means a message was handed to a relay, not that it arrived. When `account.emailVerified` is already true, nothing was sent, whatever `emailDelivery` says.
3. **Login and throttling**
   - Handle `429 login_throttled` and `429 reauth_throttled`. Both carry `details.retryAfterSeconds` and a `Retry-After` header.
   - Handle `503 server_busy` by retrying after `Retry-After`.
4. **Re-authentication.** A wrong password on `POST /v1/auth/password` or `DELETE /v1/me` returns `401 invalid_password`. **Do not sign the user out on that code.** Sign out only on `401 unauthorized`. Password change can also return `409 password_changed`.
5. **Verification and reset pages**
   - Add `/verify-email` and `/reset-password` pages. Each reads `token` from `location.hash` (never from the query string), then calls `POST /v1/auth/email-verification/confirm {token}` or `POST /v1/auth/password-reset/confirm {token, newPassword}`.
   - Clear the fragment with `history.replaceState` after reading it.
   - Add a "forgot password" form: `POST /v1/auth/password-reset {email}` always answers 202.
   - After a reset every session is revoked, so send the user to sign in.
6. **Email verification state.** `account.emailVerified` is new. If the server sets `REQUIRE_VERIFIED_EMAIL`, creating a subject or registering a device returns `403 email_unverified`. Offer the resend action `POST /v1/auth/email-verification`, which is limited to 3 per hour. On a server without a relay it answers `202 {status: "requested", emailDelivery: "not_configured"}` and sends nothing. Show "ask the operator for an invite bound to your email" instead of "check your inbox" (§4.5).
7. **Inviting caregivers**
   - `POST /v1/subjects/{id}/invitations` with `role: "OWNER"` answers `403 owner_invitation_disabled` unless the server enables `ALLOW_OWNER_INVITATIONS`. Offer CAREGIVER and VIEWER in the invite form. To add a co-owner, invite them first, then promote them on the members screen with `PATCH /v1/subjects/{id}/members/{accountId} {role: "OWNER"}`.
   - Tell owners the link is a credential: share it privately, keep expiry short and revoke unused invitations.
8. **Quotas.** `409 quota_exceeded` has `details.quota` (`subjects_per_account`, `devices_per_subject`, `members_per_subject`, `pending_invitations_per_subject` or `accounts`) and `details.limit`.
9. **Token storage (M6)**
   - Keep the session token in memory or `sessionStorage`, never in `localStorage` or URLs.
   - Serve the app with a strict Content-Security-Policy.
   - The backend uses no cookies, so CSRF does not apply.

**Edge device client** (`useEdgeMonitor`, `edgeSession`)

10. **Credential lifetime and rotation**
    - Store `credentialExpiresAt` from pairing, heartbeat and `GET /v1/device/me`.
    - When fewer than 7 days remain, rotate:
      1. `POST /v1/device/credential` with the current credential (`Authorization: Bearer scd_…`, no body).
      2. Persist the returned `credential` and `credentialExpiresAt` durably. Only then switch requests to the new credential.
      3. If the response was lost, retry step 1 with the old credential within `DEVICE_CREDENTIAL_ROTATION_GRACE_SECONDS` (300 s). A new credential is issued and the grace period is not extended.
      4. After the grace period, only the newest credential works.
    - `401 credential_expired` means the device must be paired again by a caregiver. A plain `401 unauthorized` means the credential was revoked or replaced: stop uploading and ask for re-pairing.
11. **Withdrawal and quota responses**
    - `403 consent_withdrawn`: stop and discard the buffer.
    - `404` for a session after a withdrawal with data deletion: discard the buffer. Starting a new session then answers `403 consent_required`.
    - `429 ingest_quota_exceeded`: stop uploading until `retryAfterSeconds` (the next UTC midnight). The whole batch was rejected.
12. **Local monitoring.** Local-only experimental monitoring must stay available without an account. The backend does not gate it, so the frontend must not require sign-in for local mode, whatever `REGISTRATION_MODE` is.

**Realtime client**

13. **Tickets and close codes**
    - `POST /v1/realtime/tickets` and the upgrade can answer `503 realtime_unavailable` with `Retry-After` (5 s) while the server's notification listener reconnects. Retry with backoff and show "live updates paused" in the meantime. Do not sign the user out.
    - On close code **1012**, reconnect with backoff: get a new ticket, then resubscribe with `since` set to the last event time you saw, so missed events replay. 1012 is sent when the listener restarts and when an event's authorization check could not run.
    - `subscription.revoked` (`access_removed`) can arrive at any time: from a removal notice, from the check before an event is delivered, or from periodic revalidation. Remove that subject from the live view.
    - A subscribe that races a revocation answers `subscription_denied`.
    - Close code 4401 means the session is no longer valid: it was revoked, it expired, or the password was changed on another device. Get a new session (sign in), not only a new ticket.

### 3.1 Error codes added or newly reachable in Phase 4b

Every error body is `{"error": {"code", "message", "requestId", "details"?}}`. Branch on `code`, not on `message`.

| Status | Code | Where | Client action |
|---|---|---|---|
| 401 | `invalid_password` | `POST /v1/auth/password`, `DELETE /v1/me` | Show "wrong password". The session is still valid. |
| 401 | `credential_expired` | Device endpoints | Re-pair the device. |
| 403 | `registration_closed` | Register | Show that sign-up is closed. |
| 403 | `registration_invite_required` | Register | Ask for an invite token. |
| 403 | `invite_invalid` | Register | The invite is wrong, used, expired or bound to another email. |
| 403 | `owner_invitation_disabled` | Create invitation, accept invitation, register with `sci_` | Invite as caregiver or viewer, then promote. |
| 403 | `email_unverified` | Create subject, register device (with `REQUIRE_VERIFIED_EMAIL`) | Verify the email (§4.5 without a relay). |
| 400 | `invalid_token` | Verification and reset confirm | The link is invalid, expired or used. Offer to request a new one. |
| 400 | `weak_password` | Register, password change, reset | The password contains the email name. |
| 409 | `password_changed` | `POST /v1/auth/password` | The password changed concurrently. Sign in again. |
| 409 | `quota_exceeded` | Subjects, devices, members, invitations, accounts | Show `details.quota` and `details.limit`. |
| 429 | `login_throttled`, `reauth_throttled`, `email_request_throttled` | Login, re-auth, verification and reset requests | Wait `details.retryAfterSeconds` (also in `Retry-After`). |
| 429 | `ingest_quota_exceeded` | `POST /v1/device/ingest` | Stop uploading until `retryAfterSeconds`. The batch was rejected. |
| 429 | `rate_limited` | Any route (per IP) | Back off for `Retry-After`. |
| 503 | `server_busy` | Register, login, re-auth (password hashing queue full) | Retry after `Retry-After`. |
| 503 | `realtime_unavailable` | Realtime ticket and upgrade | Retry with backoff. Live updates are paused. |

### 3.2 Token-fragment links (verification and reset)

1. The server builds `APP_BASE_URL + EMAIL_VERIFY_PATH + "#token=" + token` (or `PASSWORD_RESET_PATH`). The token is in the fragment, so it is never sent to the web server, a CDN or the API in a URL, and does not appear in their access logs or in `Referer`.
2. The page reads `new URLSearchParams(location.hash.slice(1)).get('token')`, then immediately calls `history.replaceState(null, '', location.pathname)` so the token leaves the address bar and history.
3. It POSTs the token in the JSON body: `POST /v1/auth/email-verification/confirm {token}` or `POST /v1/auth/password-reset/confirm {token, newPassword}`.
4. On `400 invalid_token`, offer a new request. Tokens are single use (verification 24 h, reset 30 min), and a newer request invalidates the older link.
5. After a successful reset every session is revoked. Send the user to sign in.
6. Never log the token, put it in analytics, or load third-party scripts on these two pages.

## 4. Account security details

### 4.1 Throttling

- **Where.** The `auth_throttles` table, keyed by SHA-256 of a scope and an identifier, so it stores no emails. Scopes are `login` (per email), `reauth` (per account), `reset-request` (per email) and `verify-request` (per account).
- **When an attempt counts.** Before password verification, under a row lock, so parallel guesses are counted exactly. In the test, 12 parallel guesses with a threshold of 3 gave exactly 3 verifications and 9 × 429.
- **Lockout cycle**
  - After `AUTH_LOCKOUT_THRESHOLD` (5) attempts within `AUTH_LOCKOUT_WINDOW_MINUTES` (15), the next attempt is refused and starts a lock of `AUTH_LOCKOUT_BASE_SECONDS` (60).
  - Attempts while locked are refused without checking the password and do not extend the lock.
  - When a lock expires, one attempt is allowed and the next lock (doubled, capped at `AUTH_LOCKOUT_MAX_SECONDS`, 900) starts at once.
  - A correct password then succeeds and clears the counter.
- **Unknown emails** are throttled identically to real ones.
- **Email requests** (verification and reset) are limited to 3 per hour per account or address.

### 4.2 Tokens

| Token | Prefix | Lifetime | Use |
|---|---|---|---|
| Email verification | `sev_` | `EMAIL_VERIFICATION_TTL_HOURS` (24) | Single use. A new request invalidates the previous one. |
| Password reset | `spr_` | `PASSWORD_RESET_TTL_MINUTES` (30) | Single use. Invalidated by a password change or a newer request. A completed reset revokes all sessions, increments the credential version, marks the email verified and clears the login lockout. |
| Registration invite | `sri_` | `--days` (1–90) | Single use. Optionally bound to one email. Created by the operator CLI. |

All tokens are 256-bit random values from `crypto.randomBytes`, and only their SHA-256 hashes are stored. They are consumed with a conditional `UPDATE … RETURNING`, so only one request can use a token. A partial unique index allows at most one live token per account and purpose.

### 4.3 Email transport (provider-independent)

- **`none`** (default). Nothing is sent and no tokens are issued; responses say `not_configured`.
- **`console`.** Development only; production refuses it. Prints the link to stdout.
- **`webhook`.** POSTs JSON `{to, template, link, expiresAt}` to `EMAIL_WEBHOOK_URL` (HTTPS in production). Redirects are not followed and the request times out after 5 s. The relay is something the operator runs, for example a small function that calls their email provider.
  - **Headers.** `x-signalcare-timestamp: <unix seconds>` and `x-signalcare-signature: sha256=<hex HMAC-SHA256(EMAIL_WEBHOOK_SECRET, "<timestamp>.<raw body>")>`.
  - **What the relay must do.** Recompute the HMAC and compare it in constant time. Reject timestamps more than 5 minutes old. Never log `link`.
  - **Status recorded.** A 2xx answer is stored as `accepted_by_relay`; anything else, or no answer, as `relay_failed`. The status goes in `account_tokens.delivery_status`.
  - **Not delivery.** Neither status confirms that the email was delivered.

Delivery runs after commit and in the background, so the relay's latency does not show in response times. For a password reset request, issuing a token for an existing account still adds one small database write; that timing difference is not masked. `APP_BASE_URL` plus `EMAIL_VERIFY_PATH` or `PASSWORD_RESET_PATH` form the link. The token goes in the `#fragment`, which browsers do not send to servers or write to access logs.

No paid messaging infrastructure is provisioned, and none is assumed.

### 4.4 Registration modes

| Mode | Behaviour | Default |
|---|---|---|
| `closed` | All registration refused (`403 registration_closed`). | — |
| `invite` | Needs `inviteToken`: an operator invite (`sri_`) or a caregiver invitation (`sci_`). | Production |
| `open` | Anyone can register. Production accepts this only with `EMAIL_TRANSPORT=webhook` and `REQUIRE_VERIFIED_EMAIL=true`. | Development and test |

To create an invite:
- `npm run invite:create -- --email person@example.org --days 7 --note pilot`
- In the container: `node dist/scripts/registration-invite.js --days 7 [--json]`

The token is printed once. Optionally, `MAX_ACCOUNTS` caps the total number of accounts.

### 4.5 Tester enrollment without an email relay

The connected beta runs with no email relay (`EMAIL_TRANSPORT=none`), so no verification or reset email can be sent. Testers are still enrolled with a verified address, without skipping verification:

1. The operator receives the tester's email address and creates an invite bound to it, valid for a short time:
   `docker compose exec api node dist/scripts/registration-invite.js --email tester@example.org --days 3`
   (or `npm run invite:create -- --email … --days 3` with the server's environment).
2. The operator sends the printed `sri_…` token **to that email address only**, from the operator's own mailbox. Do not use chat, tickets or shared documents. The token is the verification secret.
3. The tester registers with that email and `inviteToken`. The server claims the invite (single use, expiring, stored as a hash, bound to exactly that address) and sets `email_verified_at`, auditing `account.email_verified` with `method: registration_invite`. The response has `account.emailVerified: true`.

This is the same proof a verification link gives: only someone who can read that mailbox received the single-use secret, and it works for no other address. The server cannot check how the operator sent the token, so the operator is responsible for step 2.

An invite created without `--email` still works for registration, but the account stays unverified. With `REQUIRE_VERIFIED_EMAIL=true` (set in `docker-compose.yml` and recommended for the hosted beta) it cannot create subjects or register devices. It can still accept caregiver invitations and view shared subjects. The CLI warns when `--email` is omitted.

Without a relay there is no self-service password reset (`202 not_configured`, no token is stored), and no operator recovery tool exists. A tester who loses their password cannot recover that account. The operator can issue a new email-bound invite only after the old account is deleted, since an email can register once. Treat this as a blocker for anything beyond a small, supervised beta (§8).

Tested in `hardening.test.ts` ("beta enrollment without an email relay"): an email-bound invite (case-insensitive) gives a verified account that can create a subject, with no token issued and nothing emailed. An unbound invite gives an unverified account that is refused `403 email_unverified`, and the resend request reports `not_configured` and stores nothing. A bound invite used with another address is refused and stays usable for its own address. A reset request reports `not_configured` and stores nothing. With a transport, a bound invite verifies and no verification email is sent. The CI Docker job runs the same enrollment against the production image.

## 5. Database TLS

Production requires `sslmode=verify-full`, which checks both the certificate chain and the host name. For Amazon RDS:

```
DATABASE_URL=postgresql://USER:PASS@<instance>.<region>.rds.amazonaws.com:5432/signalcare?sslmode=verify-full&sslrootcert=/etc/ssl/rds/global-bundle.pem
```

- Put the RDS CA bundle (`global-bundle.pem`) in the image or mount it, at the path given in `sslrootcert`.
- The application pool, the realtime bus listener and publisher, and `prisma migrate deploy` all read the same URL. `tls.test.ts` verifies all three against a server whose certificate comes from a throwaway CA.
- Do not use `sslmode=require` or `no-verify`, and do not set `NODE_TLS_REJECT_UNAUTHORIZED=0`.
- `ALLOW_PLAINTEXT_DATABASE=true` is meant only for a database on a private local network, such as the Compose stack.

## 6. Device credentials

- **Lifetime.** Credentials expire after `DEVICE_CREDENTIAL_TTL_DAYS` (90). Existing devices got 90 days from the migration.
- **Device-initiated rotation (`POST /v1/device/credential`).** Returns a new credential with a fresh lifetime. The previous credential stays valid for the grace period (`DEVICE_CREDENTIAL_ROTATION_GRACE_SECONDS`, 300; 0 disables it). Retrying with the previous credential issues another new one and does not extend the grace period. At most two credentials are valid at once.
- **Caregiver replacement** (`POST /v1/devices/:id/credential`). Revokes both the current and the previous credential immediately. Use it after a suspected leak.
- **Revocation.** Revokes everything at once.

## 7. Verification performed

| Check | Result |
|---|---|
| `npm test` (real PostgreSQL 18, embedded) | 20 files, **191 tests passed**: the 104 existing tests plus 87 new ones (`races` 31, `hardening` 39, `tls` 4, `production-config` 8, `security-primitives` 4, `logging` +1). Two existing tests were adjusted. The readiness assertion includes the additive `realtimeBus` field. The account-deletion privacy test now adds its co-owner by invite then promote, because OWNER invitations are disabled by default. Its assertions are unchanged. |
| Stability | `races` and `hardening` repeated 3 more times: 70 of 70 each run. |
| Mutation checks | With the delivery-time authorization replaced by "always allowed", the three new between-revalidation tests fail. With the post-query re-check removed, the in-flight-notice test fails. Both were restored afterwards. |
| `npm run typecheck`, `npm run lint` | Clean |
| `npm run build` | Clean, including `dist/scripts/registration-invite.js` |
| Migration drift | `prisma migrate deploy` on a fresh database, then `prisma migrate diff --exit-code`: no drift ("empty migration") |
| `npm run openapi` | Regenerated: 50 paths, all changes additive, none removed |
| `npm audit --audit-level=high` | 0 vulnerabilities |
| CI Compose smoke script, run locally | The exact script from the workflow's Compose step, run against `dist/main.js` in production mode with the Compose environment on a scratch PostgreSQL. A `docker` shell shim ran the CLI directly. Results: readiness `migrations: 2`; `/docs` 404; registration without an invite 403; an email-bound invite used for another address 403; registration with it 201 with `emailVerified: true`, `emailDelivery: not_configured`; subject creation 201; an unbound invite gives an account refused `403 email_unverified`. |
| Docker image build and Compose stack | Run only in CI (Docker isn't installed on the development machine). See the CI result for this commit. |
| Benchmarks | Not re-run. The Phase 4 figures in `phase-4-backend.md` §6 are historical measurements of `78f33fe`, not of Phase 4b. |

## 8. Remaining blockers and honest caveats

1. **No email relay is running.** Testers can be enrolled with a verified address through email-bound invites (§4.5). Self-service password reset and verification of unbound accounts are not possible, and no operator recovery tool exists. Keep registration in `invite` or `closed` mode, set `REQUIRE_VERIFIED_EMAIL=true`, and keep the beta small and supervised until an operator-run relay is deployed and tested end to end.
2. **Not tested on AWS.** Nothing was deployed. RDS TLS, ALB proxy trust (`TRUST_PROXY_HOPS=1`), multiple instances with `REALTIME_BUS=postgres`, and failover behaviour are verified only locally.
3. **Limits are per instance.** IP and device rate limits and the WebSocket connection cap live in memory. Add ALB/WAF rate rules.
4. **CAREGIVER and VIEWER invitations are still bearer links** that are not bound to an email. OWNER invitations are refused by default. A leaked link gives read access (and, for CAREGIVER, device management) until the owner removes the member.
5. **The frontend must be updated** before the connected beta: no OWNER option in the invite form, plus the new error codes, enrollment messaging, fragment pages, realtime 503 and 1012 handling, and device credential rotation (§3). Token storage and CSP (M6) need confirmation in the Phase 5B review.
6. **Performance under Phase 4b is unmeasured.** Ingest now holds `FOR SHARE` locks, withdrawal, revocation and deletion wait for in-flight batches, and every realtime event with recipients costs one authorization query. The Phase 4 benchmark figures are historical (`78f33fe`) and are not Phase 4b measurements.
7. **No external review.** There has been no third-party penetration test or security review.
