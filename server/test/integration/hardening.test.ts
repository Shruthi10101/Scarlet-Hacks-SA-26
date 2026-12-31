// Phase 4b Priority 2 and 3 controls against real PostgreSQL: per-account
// throttling, bounded hashing, quotas, device credential lifetime and
// rotation, registration modes, email verification, password reset and
// request rate limiting.
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { PasswordHasher } from '../../src/lib/crypto.js'
import { hashToken } from '../../src/lib/crypto.js'
import { createRegistrationInvite } from '../../src/modules/auth/invites.js'
import {
  createSubject,
  createTestApp,
  monitoredSubject,
  PASSWORD,
  registerDevice,
  registerUser,
  uniqueEmail,
  type TestApp,
} from '../support/app.js'

const apps: TestApp[] = []
async function make(overrides: Record<string, string> = {}, options: Parameters<typeof createTestApp>[1] = {}) {
  const app = await createTestApp(overrides, options)
  apps.push(app)
  return app
}
afterAll(async () => {
  for (const app of apps) await app.close()
})

const login = (app: TestApp, email: string, password: string) => app.request('POST', '/v1/auth/login', { body: { email, password } })
const advance = (app: TestApp, seconds: number) => app.clock.advance(seconds * 1000)
const settle = (app: TestApp) => Promise.allSettled([...app.deps.pending])
const tokenFrom = (link: string) => decodeURIComponent(link.split('#token=')[1]!)

describe('per-account login throttling', () => {
  let app: TestApp
  beforeAll(async () => {
    app = await make({ AUTH_LOCKOUT_THRESHOLD: '3', AUTH_LOCKOUT_BASE_SECONDS: '60', AUTH_LOCKOUT_MAX_SECONDS: '240' })
  })

  it('locks after the threshold without checking the password, does not extend while locked, and lets one attempt through after expiry', async () => {
    const u = await registerUser(app)
    for (let i = 0; i < 3; i++) expect((await login(app, u.email, 'wrong password!')).status).toBe(401)
    const locked = await login(app, u.email, PASSWORD)
    expect(locked.status).toBe(429)
    expect(locked.body.error.code).toBe('login_throttled')
    expect(locked.body.error.details.retryAfterSeconds).toBe(60)
    expect(locked.headers['retry-after']).toBe('60')
    advance(app, 30)
    expect((await login(app, u.email, PASSWORD)).body.error.details.retryAfterSeconds).toBe(30)
    advance(app, 31)
    // One attempt after expiry; a wrong one starts a doubled lock at once.
    expect((await login(app, u.email, 'wrong password!')).status).toBe(401)
    const doubled = await login(app, u.email, PASSWORD)
    expect(doubled.status).toBe(429)
    expect(doubled.body.error.details.retryAfterSeconds).toBe(120)
    advance(app, 121)
    // A correct password after expiry works and clears the counter.
    expect((await login(app, u.email, PASSWORD)).status).toBe(200)
    expect((await login(app, u.email, 'wrong password!')).status).toBe(401)
    expect((await login(app, u.email, PASSWORD)).status).toBe(200)
  })

  it('parallel guesses are counted exactly: only the threshold reaches password verification', async () => {
    const u = await registerUser(app)
    const results = await Promise.all(Array.from({ length: 12 }, () => login(app, u.email, 'wrong password!')))
    expect(results.filter((r) => r.status === 401)).toHaveLength(3)
    expect(results.filter((r) => r.status === 429)).toHaveLength(9)
  })

  it('an unknown email is throttled exactly like a real one', async () => {
    const email = uniqueEmail()
    const statuses = []
    for (let i = 0; i < 4; i++) statuses.push((await login(app, email, 'wrong password!')).status)
    expect(statuses).toEqual([401, 401, 401, 429])
  })

  it('stores only hashed keys, never the email', async () => {
    const email = uniqueEmail()
    await login(app, email, 'wrong password!')
    const rows = await app.deps.db.$queryRaw<{ key: string }[]>`SELECT "key" FROM "auth_throttles"`
    expect(rows.some((r) => r.key.includes('@'))).toBe(false)
  })

  it('re-authentication for password change and account deletion is throttled per account', async () => {
    const u = await registerUser(app)
    for (let i = 0; i < 3; i++) {
      const wrong = await app.request('POST', '/v1/auth/password', { token: u.token, body: { currentPassword: 'wrong password!', newPassword: 'another long passphrase' } })
      expect(wrong.status).toBe(401)
      // Distinct from an invalid session: the client must not sign the user out.
      expect(wrong.body.error.code).toBe('invalid_password')
    }
    expect((await app.request('GET', '/v1/me', { token: u.token })).status).toBe(200)
    const locked = await app.request('DELETE', '/v1/me', { token: u.token, body: { password: PASSWORD } })
    expect(locked.status).toBe(429)
    expect(locked.body.error.code).toBe('reauth_throttled')
  })
})

describe('bounded password hashing', () => {
  it('answers 503 server_busy with Retry-After instead of queueing without bound', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const slow: PasswordHasher = {
      hash: async () => {
        await gate
        return 'unused'
      },
      verify: async () => {
        await gate
        return false
      },
      dummyVerify: async () => {
        await gate
      },
    }
    const app = await make({ PASSWORD_HASH_CONCURRENCY: '1', PASSWORD_HASH_QUEUE: '1', AUTH_LOCKOUT_THRESHOLD: '100' }, { hasher: slow })
    const inFlight = [login(app, uniqueEmail(), 'whatever123'), login(app, uniqueEmail(), 'whatever123')]
    await new Promise((r) => setTimeout(r, 100))
    const busy = await login(app, uniqueEmail(), 'whatever123')
    expect(busy.status).toBe(503)
    expect(busy.body.error.code).toBe('server_busy')
    expect(busy.headers['retry-after']).toBeDefined()
    release()
    expect((await Promise.all(inFlight)).map((r) => r.status)).toEqual([401, 401])
  })
})

describe('quotas', () => {
  it('limits subjects per account, also under concurrency', async () => {
    const app = await make({ QUOTA_SUBJECTS_PER_ACCOUNT: '2' })
    const u = await registerUser(app)
    const results = await Promise.all(Array.from({ length: 5 }, () => app.request('POST', '/v1/subjects', { token: u.token, body: { displayName: 'S' } })))
    expect(results.filter((r) => r.status === 201)).toHaveLength(2)
    const refused = results.find((r) => r.status === 409)!
    expect(refused.body.error).toMatchObject({ code: 'quota_exceeded', details: { quota: 'subjects_per_account', limit: 2 } })
  })

  it('limits devices per subject, members per subject and pending invitations', async () => {
    const app = await make({ QUOTA_DEVICES_PER_SUBJECT: '1', QUOTA_MEMBERS_PER_SUBJECT: '2', QUOTA_PENDING_INVITATIONS_PER_SUBJECT: '2' })
    const owner = await registerUser(app)
    const { subjectId } = await createSubject(app, owner.token)
    await registerDevice(app, owner.token, subjectId)
    const second = await app.request('POST', `/v1/subjects/${subjectId}/devices`, { token: owner.token, body: { name: 'Second', platform: 'web' } })
    expect(second.body.error).toMatchObject({ code: 'quota_exceeded', details: { quota: 'devices_per_subject' } })

    const invite = () => app.request('POST', `/v1/subjects/${subjectId}/invitations`, { token: owner.token, body: { role: 'VIEWER' } })
    const first = await invite()
    const another = await invite()
    expect((await invite()).body.error).toMatchObject({ code: 'quota_exceeded', details: { quota: 'pending_invitations_per_subject' } })
    const v1 = await registerUser(app)
    expect((await app.request('POST', '/v1/invitations/accept', { token: v1.token, body: { token: first.body.token } })).status).toBe(200)
    const v2 = await registerUser(app)
    const full = await app.request('POST', '/v1/invitations/accept', { token: v2.token, body: { token: another.body.token } })
    expect(full.body.error).toMatchObject({ code: 'quota_exceeded', details: { quota: 'members_per_subject' } })
  })

  it('caps the number of accounts on the server', async () => {
    const probe = await make()
    const existing = await probe.deps.db.account.count()
    const app = await make({ MAX_ACCOUNTS: String(existing + 1) })
    await registerUser(app)
    const refused = await app.request('POST', '/v1/auth/register', { body: { email: uniqueEmail(), password: PASSWORD, displayName: 'X' } })
    expect(refused.body.error).toMatchObject({ code: 'quota_exceeded', details: { quota: 'accounts' } })
  })
})

describe('device credential lifetime and rotation', () => {
  let app: TestApp
  beforeAll(async () => {
    app = await make({ DEVICE_CREDENTIAL_TTL_DAYS: '30', DEVICE_CREDENTIAL_ROTATION_GRACE_SECONDS: '300' })
  })
  const heartbeat = (credential: string) => app.request('POST', '/v1/device/heartbeat', { token: credential, body: { tracking: 'OBSERVED' } })

  it('issues expiring credentials and refuses expired ones with credential_expired', async () => {
    const owner = await registerUser(app)
    const { subjectId } = await createSubject(app, owner.token)
    const res = await app.request('POST', `/v1/subjects/${subjectId}/devices`, { token: owner.token, body: { name: 'Tablet', platform: 'web' } })
    const expiresAt = new Date(res.body.credentialExpiresAt).getTime()
    expect(expiresAt - app.clock.now().getTime()).toBe(30 * 86_400_000)
    expect(res.body.device.credentialExpiresAt).toBe(res.body.credentialExpiresAt)
    expect((await heartbeat(res.body.credential)).status).toBe(200)
    advance(app, 30 * 86_400 + 1)
    const expired = await heartbeat(res.body.credential)
    expect(expired.status).toBe(401)
    expect(expired.body.error.code).toBe('credential_expired')
  })

  it('rotation keeps the old credential for the grace period, then only the new one works', async () => {
    const owner = await registerUser(app)
    const { subjectId } = await createSubject(app, owner.token)
    const d = await registerDevice(app, owner.token, subjectId)
    const rotated = await app.request('POST', '/v1/device/credential', { token: d.credential })
    expect(rotated.status).toBe(200)
    expect(new Date(rotated.body.previousCredentialValidUntil).getTime() - app.clock.now().getTime()).toBe(300_000)
    expect((await heartbeat(d.credential)).status).toBe(200)
    expect((await heartbeat(rotated.body.credential)).status).toBe(200)
    const state = await app.request('GET', '/v1/device/me', { token: rotated.body.credential })
    expect(state.body.credentialExpiresAt).toBe(rotated.body.credentialExpiresAt)
    advance(app, 301)
    expect((await heartbeat(d.credential)).status).toBe(401)
    expect((await heartbeat(rotated.body.credential)).status).toBe(200)
    const stored = await app.deps.db.device.findUniqueOrThrow({ where: { id: d.deviceId } })
    expect(stored.tokenHash).toBe(hashToken(rotated.body.credential))
  })

  it('a lost rotation response can be retried with the previous credential without extending its grace', async () => {
    const owner = await registerUser(app)
    const { subjectId } = await createSubject(app, owner.token)
    const d = await registerDevice(app, owner.token, subjectId)
    const lost = await app.request('POST', '/v1/device/credential', { token: d.credential })
    advance(app, 100)
    const retried = await app.request('POST', '/v1/device/credential', { token: d.credential })
    expect(retried.status).toBe(200)
    expect(retried.body.previousCredentialValidUntil).toBe(lost.body.previousCredentialValidUntil)
    expect((await heartbeat(lost.body.credential)).status).toBe(401)
    expect((await heartbeat(retried.body.credential)).status).toBe(200)
    advance(app, 201)
    expect((await heartbeat(d.credential)).status).toBe(401)
  })

  it('revocation and caregiver replacement end both the current and the previous credential at once', async () => {
    const owner = await registerUser(app)
    const { subjectId } = await createSubject(app, owner.token)
    const d = await registerDevice(app, owner.token, subjectId)
    const rotated = await app.request('POST', '/v1/device/credential', { token: d.credential })
    const replaced = await app.request('POST', `/v1/devices/${d.deviceId}/credential`, { token: owner.token })
    expect(replaced.status).toBe(200)
    expect((await heartbeat(d.credential)).status).toBe(401)
    expect((await heartbeat(rotated.body.credential)).status).toBe(401)
    expect((await heartbeat(replaced.body.credential)).status).toBe(200)
    expect((await app.request('DELETE', `/v1/devices/${d.deviceId}`, { token: owner.token })).status).toBe(204)
    expect((await heartbeat(replaced.body.credential)).status).toBe(401)
  })

  it('with zero grace the old credential stops at once', async () => {
    const strict = await make({ DEVICE_CREDENTIAL_ROTATION_GRACE_SECONDS: '0' })
    const owner = await registerUser(strict)
    const { subjectId } = await createSubject(strict, owner.token)
    const d = await registerDevice(strict, owner.token, subjectId)
    const rotated = await strict.request('POST', '/v1/device/credential', { token: d.credential })
    expect(rotated.body.previousCredentialValidUntil).toBeNull()
    expect((await strict.request('POST', '/v1/device/heartbeat', { token: d.credential, body: { tracking: 'OBSERVED' } })).status).toBe(401)
  })
})

describe('registration modes', () => {
  const register = (app: TestApp, body: Record<string, unknown>) =>
    app.request('POST', '/v1/auth/register', { body: { email: uniqueEmail(), password: PASSWORD, displayName: 'New', ...body } })

  it('closed refuses every registration', async () => {
    const app = await make({ REGISTRATION_MODE: 'closed' })
    expect((await register(app, {})).body.error.code).toBe('registration_closed')
  })

  it('invite requires a valid single-use invite, optionally bound to one email', async () => {
    const app = await make({ REGISTRATION_MODE: 'invite' })
    expect((await register(app, {})).body.error.code).toBe('registration_invite_required')
    expect((await register(app, { inviteToken: 'sri_not-a-real-invite' })).body.error.code).toBe('invite_invalid')

    const invite = await createRegistrationInvite(app.deps.db, { days: 7 }, app.clock.now())
    const ok = await register(app, { inviteToken: invite.token })
    expect(ok.status).toBe(201)
    expect(ok.body.joined).toBeNull()
    const reused = await register(app, { inviteToken: invite.token })
    expect(reused.status).toBe(403)
    expect(reused.body.error.code).toBe('invite_invalid')

    const bound = await createRegistrationInvite(app.deps.db, { days: 7, email: 'Bound.Person@Example.Test' }, app.clock.now())
    expect((await register(app, { inviteToken: bound.token })).status).toBe(403)
    expect((await register(app, { inviteToken: bound.token, email: 'bound.person@example.test' })).status).toBe(201)

    const expiring = await createRegistrationInvite(app.deps.db, { days: 1 }, app.clock.now())
    advance(app, 86_401)
    expect((await register(app, { inviteToken: expiring.token })).status).toBe(403)
  })

  it('a refused registration does not consume the invite', async () => {
    const app = await make({ REGISTRATION_MODE: 'invite' })
    const existing = await registerUserWithInvite(app)
    const invite = await createRegistrationInvite(app.deps.db, { days: 7 }, app.clock.now())
    const taken = await register(app, { inviteToken: invite.token, email: existing })
    expect(taken.status).toBe(409)
    expect((await register(app, { inviteToken: invite.token })).status).toBe(201)
  })

  it('concurrent use of one invite creates exactly one account', async () => {
    const app = await make({ REGISTRATION_MODE: 'invite' })
    const invite = await createRegistrationInvite(app.deps.db, { days: 7 }, app.clock.now())
    const results = await Promise.all(Array.from({ length: 5 }, () => register(app, { inviteToken: invite.token })))
    expect(results.filter((r) => r.status === 201)).toHaveLength(1)
  })

  it('a caregiver invitation also works as the registration invite and joins its subject', async () => {
    const open = await make()
    const owner = await registerUser(open)
    const { subjectId } = await createSubject(open, owner.token, { consent: false })
    const inv = await open.request('POST', `/v1/subjects/${subjectId}/invitations`, { token: owner.token, body: { role: 'CAREGIVER' } })
    const app = await make({ REGISTRATION_MODE: 'invite' })
    const res = await register(app, { inviteToken: inv.body.token })
    expect(res.status).toBe(201)
    expect(res.body.joined).toEqual({ subjectId, role: 'CAREGIVER' })
    const list = await app.request('GET', '/v1/subjects', { token: res.body.session.token })
    expect(list.body.subjects.map((s: { id: string }) => s.id)).toContain(subjectId)
    expect((await register(app, { inviteToken: inv.body.token })).body.error.code).toBe('invite_invalid')
  })

  async function registerUserWithInvite(app: TestApp) {
    const invite = await createRegistrationInvite(app.deps.db, { days: 7 }, app.clock.now())
    const email = uniqueEmail()
    expect((await register(app, { inviteToken: invite.token, email })).status).toBe(201)
    return email
  }
})

describe('email verification', () => {
  it('queues a verification link at registration; confirming it is single-use', async () => {
    const app = await make()
    const u = await registerUser(app)
    await settle(app)
    const message = app.mailer.messages.find((m) => m.to === u.email)!
    expect(message.template).toBe('verify_email')
    expect(message.link).toMatch(/\/verify-email#token=sev_/)
    expect((await app.request('GET', '/v1/me', { token: u.token })).body.emailVerified).toBe(false)
    const token = tokenFrom(message.link)
    expect((await app.request('POST', '/v1/auth/email-verification/confirm', { body: { token } })).body).toEqual({ status: 'verified' })
    expect((await app.request('GET', '/v1/me', { token: u.token })).body.emailVerified).toBe(true)
    const again = await app.request('POST', '/v1/auth/email-verification/confirm', { body: { token } })
    expect(again.status).toBe(400)
    expect(again.body.error.code).toBe('invalid_token')
    expect((await app.request('POST', '/v1/auth/email-verification', { token: u.token })).body.status).toBe('already_verified')
    const stored = await app.deps.db.accountToken.findMany({ where: { accountId: u.accountId } })
    expect(stored.every((t) => t.tokenHash.length === 64 && !t.tokenHash.startsWith('sev_'))).toBe(true)
  })

  it('a new request invalidates the previous link, and requests are limited per hour', async () => {
    const app = await make()
    const u = await registerUser(app)
    await settle(app)
    const first = tokenFrom(app.mailer.messages.find((m) => m.to === u.email)!.link)
    const res = await app.request('POST', '/v1/auth/email-verification', { token: u.token })
    expect(res.status).toBe(202)
    expect(res.body).toEqual({ status: 'requested', emailDelivery: 'queued' })
    expect((await app.request('POST', '/v1/auth/email-verification/confirm', { body: { token: first } })).status).toBe(400)
    await app.request('POST', '/v1/auth/email-verification', { token: u.token })
    await app.request('POST', '/v1/auth/email-verification', { token: u.token })
    const limited = await app.request('POST', '/v1/auth/email-verification', { token: u.token })
    expect(limited.status).toBe(429)
    expect(limited.body.error.code).toBe('email_request_throttled')
  })

  it('REQUIRE_VERIFIED_EMAIL blocks creating subjects until the address is confirmed', async () => {
    const app = await make({ REQUIRE_VERIFIED_EMAIL: 'true', EMAIL_TRANSPORT: 'console', APP_BASE_URL: 'http://localhost:5173' })
    const u = await registerUser(app)
    await settle(app)
    const blocked = await app.request('POST', '/v1/subjects', { token: u.token, body: { displayName: 'S' } })
    expect(blocked.status).toBe(403)
    expect(blocked.body.error.code).toBe('email_unverified')
    const token = tokenFrom(app.mailer.messages.find((m) => m.to === u.email)!.link)
    await app.request('POST', '/v1/auth/email-verification/confirm', { body: { token } })
    expect((await app.request('POST', '/v1/subjects', { token: u.token, body: { displayName: 'S' } })).status).toBe(201)
  })

  it('records what the transport reported, never assuming delivery', async () => {
    const app = await make()
    app.mailer.status = 'relay_failed'
    const u = await registerUser(app)
    await settle(app)
    const [row] = await app.deps.db.accountToken.findMany({ where: { accountId: u.accountId } })
    expect(row!.deliveryStatus).toBe('relay_failed')
  })

  it('with no transport configured nothing is issued and the response says so', async () => {
    const app = await make({}, { mailer: { transport: 'none', send: async () => 'not_configured' } })
    const res = await app.request('POST', '/v1/auth/register', { body: { email: uniqueEmail(), password: PASSWORD, displayName: 'N' } })
    expect(res.body.emailDelivery).toBe('not_configured')
    expect(await app.deps.db.accountToken.count({ where: { accountId: res.body.account.id } })).toBe(0)
    const reset = await app.request('POST', '/v1/auth/password-reset', { body: { email: 'nobody@example.test' } })
    expect(reset.body).toEqual({ status: 'requested', emailDelivery: 'not_configured' })
  })
})

describe('beta enrollment without an email relay', () => {
  // The hosted beta configuration: invite-only, no email transport, verified email required.
  const noRelay = { transport: 'none' as const, send: async () => 'not_configured' as const }
  const beta = () => make({ REGISTRATION_MODE: 'invite', REQUIRE_VERIFIED_EMAIL: 'true' }, { mailer: noRelay })
  const register = (app: TestApp, email: string, inviteToken?: string) =>
    app.request('POST', '/v1/auth/register', { body: { email, password: PASSWORD, displayName: 'Tester', ...(inviteToken ? { inviteToken } : {}) } })
  const createSubjectAs = (app: TestApp, token: string) => app.request('POST', '/v1/subjects', { token, body: { displayName: 'Self' } })

  it('an email-bound invite enrolls a verified tester; nothing is emailed or issued', async () => {
    const app = await beta()
    const email = uniqueEmail()
    expect((await register(app, email)).body.error.code).toBe('registration_invite_required')
    const invite = await createRegistrationInvite(app.deps.db, { days: 7, email: email.toUpperCase() }, app.clock.now())
    const res = await register(app, email, invite.token)
    expect(res.status).toBe(201)
    expect(res.body.account.emailVerified).toBe(true)
    expect(res.body.emailDelivery).toBe('not_configured')
    expect(await app.deps.db.accountToken.count({ where: { accountId: res.body.account.id } })).toBe(0)
    const audit = await app.deps.db.auditLog.findFirst({ where: { actorId: res.body.account.id, action: 'account.email_verified' } })
    expect(audit?.metadata).toEqual({ method: 'registration_invite' })
    expect((await createSubjectAs(app, res.body.session.token)).status).toBe(201)
    expect((await app.request('POST', '/v1/auth/email-verification', { token: res.body.session.token })).body.status).toBe('already_verified')
  })

  it('an unbound invite creates an unverified account that cannot create subjects, and no verification can be issued', async () => {
    const app = await beta()
    const invite = await createRegistrationInvite(app.deps.db, { days: 7 }, app.clock.now())
    const res = await register(app, uniqueEmail(), invite.token)
    expect(res.status).toBe(201)
    expect(res.body.account.emailVerified).toBe(false)
    const token = res.body.session.token
    const blocked = await createSubjectAs(app, token)
    expect(blocked.status).toBe(403)
    expect(blocked.body.error.code).toBe('email_unverified')
    const request = await app.request('POST', '/v1/auth/email-verification', { token })
    expect(request.status).toBe(202)
    expect(request.body).toEqual({ status: 'requested', emailDelivery: 'not_configured' })
    expect(await app.deps.db.accountToken.count({ where: { accountId: res.body.account.id } })).toBe(0)
    // Viewing shared subjects (via a caregiver invitation) does not need verification.
    expect((await app.request('GET', '/v1/subjects', { token })).status).toBe(200)
  })

  it('an email-bound invite cannot be used for another address and stays usable for its own', async () => {
    const app = await beta()
    const email = uniqueEmail()
    const invite = await createRegistrationInvite(app.deps.db, { days: 7, email }, app.clock.now())
    const other = uniqueEmail()
    const refused = await register(app, other, invite.token)
    expect(refused.status).toBe(403)
    expect(refused.body.error.code).toBe('invite_invalid')
    expect(await app.deps.db.account.count({ where: { email: other } })).toBe(0)
    expect((await register(app, email, invite.token)).body.account.emailVerified).toBe(true)
  })

  it('password reset reports not_configured and stores no reset token', async () => {
    const app = await beta()
    const email = uniqueEmail()
    const invite = await createRegistrationInvite(app.deps.db, { days: 7, email }, app.clock.now())
    const res = await register(app, email, invite.token)
    const reset = await app.request('POST', '/v1/auth/password-reset', { body: { email } })
    expect(reset.status).toBe(202)
    expect(reset.body).toEqual({ status: 'requested', emailDelivery: 'not_configured' })
    expect(await app.deps.db.accountToken.count({ where: { accountId: res.body.account.id } })).toBe(0)
  })

  it('with a transport, an email-bound invite still verifies and no verification email is sent', async () => {
    const app = await make({ REGISTRATION_MODE: 'invite' })
    const email = uniqueEmail()
    const invite = await createRegistrationInvite(app.deps.db, { days: 7, email }, app.clock.now())
    expect((await register(app, email, invite.token)).body.account.emailVerified).toBe(true)
    await settle(app)
    expect(app.mailer.messages.filter((m) => m.to === email)).toEqual([])
  })
})

describe('owner invitations (bearer links) are disabled by default', () => {
  it('refuses to create an OWNER invitation; caregiver-then-promote works', async () => {
    const app = await make()
    const owner = await registerUser(app)
    const { subjectId } = await createSubject(app, owner.token, { consent: false })
    const refused = await app.request('POST', `/v1/subjects/${subjectId}/invitations`, { token: owner.token, body: { role: 'OWNER' } })
    expect(refused.status).toBe(403)
    expect(refused.body.error.code).toBe('owner_invitation_disabled')
    expect(await app.deps.db.caregiverInvitation.count({ where: { subjectId } })).toBe(0)

    const other = await registerUser(app, 'Second owner')
    const inv = await app.request('POST', `/v1/subjects/${subjectId}/invitations`, { token: owner.token, body: { role: 'CAREGIVER' } })
    expect((await app.request('POST', '/v1/invitations/accept', { token: other.token, body: { token: inv.body.token } })).body.role).toBe('CAREGIVER')
    const promoted = await app.request('PATCH', `/v1/subjects/${subjectId}/members/${other.accountId}`, { token: owner.token, body: { role: 'OWNER' } })
    expect(promoted.body.role).toBe('OWNER')
  })

  it('an OWNER invitation created while allowed cannot be redeemed after the switch is turned off', async () => {
    const allowing = await make({ ALLOW_OWNER_INVITATIONS: 'true' })
    const owner = await registerUser(allowing)
    const { subjectId } = await createSubject(allowing, owner.token, { consent: false })
    const inv = await allowing.request('POST', `/v1/subjects/${subjectId}/invitations`, { token: owner.token, body: { role: 'OWNER' } })
    expect(inv.status).toBe(201)

    const app = await make({ REGISTRATION_MODE: 'invite' }) // same database, switch off
    const holder = await registerUser(allowing, 'Holder')
    const accept = await app.request('POST', '/v1/invitations/accept', { token: holder.token, body: { token: inv.body.token } })
    expect(accept.status).toBe(403)
    expect(accept.body.error.code).toBe('owner_invitation_disabled')
    const email = uniqueEmail()
    const viaRegister = await app.request('POST', '/v1/auth/register', { body: { email, password: PASSWORD, displayName: 'N', inviteToken: inv.body.token } })
    expect(viaRegister.status).toBe(403)
    expect(viaRegister.body.error.code).toBe('owner_invitation_disabled')
    expect(await app.deps.db.account.count({ where: { email } })).toBe(0)
    expect(await app.deps.db.subjectMembership.count({ where: { subjectId, role: 'OWNER' } })).toBe(1)
    expect((await app.deps.db.caregiverInvitation.findFirstOrThrow({ where: { subjectId } })).acceptedAt).toBeNull()
  })
})

describe('password reset', () => {
  it('answers the same for unknown addresses and sends only for real accounts', async () => {
    const app = await make()
    const u = await registerUser(app)
    await settle(app)
    app.mailer.messages.length = 0
    const known = await app.request('POST', '/v1/auth/password-reset', { body: { email: u.email } })
    const unknown = await app.request('POST', '/v1/auth/password-reset', { body: { email: uniqueEmail() } })
    expect(known.status).toBe(202)
    expect(unknown.status).toBe(202)
    expect(unknown.body).toEqual(known.body)
    await settle(app)
    expect(app.mailer.messages.map((m) => m.to)).toEqual([u.email])
  })

  it('sets a new password, revokes every session, verifies the email and is single-use', async () => {
    const app = await make()
    const u = await registerUser(app)
    const other = await login(app, u.email, PASSWORD)
    await app.request('POST', '/v1/auth/password-reset', { body: { email: u.email } })
    await settle(app)
    const token = tokenFrom(app.mailer.messages.find((m) => m.template === 'reset_password' && m.to === u.email)!.link)
    const newPassword = 'a brand new passphrase'
    expect((await app.request('POST', '/v1/auth/password-reset/confirm', { body: { token, newPassword } })).status).toBe(204)
    expect((await app.request('GET', '/v1/me', { token: u.token })).status).toBe(401)
    expect((await app.request('GET', '/v1/me', { token: other.body.session.token })).status).toBe(401)
    expect((await login(app, u.email, PASSWORD)).status).toBe(401)
    const fresh = await login(app, u.email, newPassword)
    expect(fresh.status).toBe(200)
    expect(fresh.body.account.emailVerified).toBe(true)
    expect((await app.request('POST', '/v1/auth/password-reset/confirm', { body: { token, newPassword: 'yet another passphrase' } })).status).toBe(400)
  })

  it('expires, and a password change invalidates outstanding reset links', async () => {
    const app = await make({ PASSWORD_RESET_TTL_MINUTES: '30' })
    const u = await registerUser(app)
    await app.request('POST', '/v1/auth/password-reset', { body: { email: u.email } })
    await settle(app)
    const token = tokenFrom(app.mailer.messages.find((m) => m.template === 'reset_password' && m.to === u.email)!.link)
    advance(app, 31 * 60)
    expect((await app.request('POST', '/v1/auth/password-reset/confirm', { body: { token, newPassword: 'a brand new passphrase' } })).status).toBe(400)

    const v = await registerUser(app)
    await app.request('POST', '/v1/auth/password-reset', { body: { email: v.email } })
    await settle(app)
    const second = tokenFrom(app.mailer.messages.find((m) => m.template === 'reset_password' && m.to === v.email)!.link)
    expect((await app.request('POST', '/v1/auth/password', { token: v.token, body: { currentPassword: PASSWORD, newPassword: 'changed in settings ok' } })).status).toBe(204)
    expect((await app.request('POST', '/v1/auth/password-reset/confirm', { body: { token: second, newPassword: 'a brand new passphrase' } })).status).toBe(400)
  })

  it('a completed reset lifts a login lockout', async () => {
    const app = await make({ AUTH_LOCKOUT_THRESHOLD: '2' })
    const u = await registerUser(app)
    for (let i = 0; i < 3; i++) await login(app, u.email, 'wrong password!')
    expect((await login(app, u.email, PASSWORD)).status).toBe(429)
    await app.request('POST', '/v1/auth/password-reset', { body: { email: u.email } })
    await settle(app)
    const token = tokenFrom(app.mailer.messages.find((m) => m.template === 'reset_password' && m.to === u.email)!.link)
    await app.request('POST', '/v1/auth/password-reset/confirm', { body: { token, newPassword: 'a brand new passphrase' } })
    expect((await login(app, u.email, 'a brand new passphrase')).status).toBe(200)
  })

  it('reset requests are limited per address', async () => {
    const app = await make()
    const email = uniqueEmail()
    const statuses = []
    for (let i = 0; i < 4; i++) statuses.push((await app.request('POST', '/v1/auth/password-reset', { body: { email } })).status)
    expect(statuses).toEqual([202, 202, 202, 429])
  })
})

describe('request rate limiting and proxy trust', () => {
  it('limits unauthenticated device floods per IP before authentication', async () => {
    const app = await make({ RATE_LIMIT_GLOBAL_PER_MINUTE: '5' })
    const statuses = []
    for (let i = 0; i < 7; i++)
      statuses.push((await app.request('POST', '/v1/device/heartbeat', { token: `scd_${randomUUID()}`, body: { tracking: 'OBSERVED' } })).status)
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429, 429])
    // Health probes are exempt so load balancers keep working.
    for (let i = 0; i < 3; i++) expect((await app.request('GET', '/health/live')).status).toBe(200)
  })

  it('keys the device limit by the authenticated device, not by a client-supplied value', async () => {
    const app = await make({ RATE_LIMIT_DEVICE_PER_MINUTE: '2' })
    const m = await monitoredSubject(app)
    const other = await registerDevice(app, m.owner.token, m.subjectId)
    const beat = (credential: string, ip: string) =>
      app.request('POST', '/v1/device/heartbeat', { token: credential, body: { tracking: 'OBSERVED' }, headers: { 'x-forwarded-for': ip } })
    // monitoredSubject already sent one heartbeat for m.device.
    expect((await beat(m.device.credential, '203.0.113.1')).status).toBe(200)
    expect((await beat(m.device.credential, '203.0.113.2')).status).toBe(429)
    expect((await beat(other.credential, '203.0.113.3')).status).toBe(200)
  })

  it('ignores X-Forwarded-For unless proxy hops are trusted', async () => {
    const direct = await make({ RATE_LIMIT_GLOBAL_PER_MINUTE: '3', TRUST_PROXY_HOPS: '0' })
    const spoofed = []
    for (let i = 0; i < 4; i++) spoofed.push((await direct.request('GET', '/v1/me', { headers: { 'x-forwarded-for': `198.51.100.${i}` } })).status)
    expect(spoofed).toEqual([401, 401, 401, 429])

    const proxied = await make({ RATE_LIMIT_GLOBAL_PER_MINUTE: '3', TRUST_PROXY_HOPS: '1' })
    const distinct = []
    for (let i = 0; i < 4; i++) distinct.push((await proxied.request('GET', '/v1/me', { headers: { 'x-forwarded-for': `198.51.100.${i}` } })).status)
    expect(distinct).toEqual([401, 401, 401, 401])
  })
})
