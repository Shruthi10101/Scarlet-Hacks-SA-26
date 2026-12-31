import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { hashToken } from '../../src/lib/crypto.js'
import { createTestApp, PASSWORD, registerUser, uniqueEmail, type TestApp } from '../support/app.js'

let app: TestApp
beforeAll(async () => (app = await createTestApp()))
afterAll(async () => app.close())

describe('registration and login', () => {
  it('registers, returns a session and stores only hashes', async () => {
    const email = uniqueEmail()
    const res = await app.request('POST', '/v1/auth/register', { body: { email: `  ${email.toUpperCase()} `, password: PASSWORD, displayName: 'Ana' } })
    expect(res.status).toBe(201)
    expect(res.body.account.email).toBe(email)
    expect(res.body.account).not.toHaveProperty('passwordHash')
    const token = res.body.session.token as string
    expect(token).toMatch(/^scs_/)
    const stored = await app.deps.db.account.findUniqueOrThrow({ where: { email } })
    expect(stored.passwordHash).toMatch(/^\$argon2id\$/)
    expect(stored.passwordHash).not.toContain(PASSWORD)
    const session = await app.deps.db.authSession.findFirstOrThrow({ where: { accountId: stored.id } })
    expect(session.tokenHash).toBe(hashToken(token))
    expect(JSON.stringify(session)).not.toContain(token)
  })

  it('rejects duplicate emails, short passwords and invalid emails', async () => {
    const { email } = await registerUser(app)
    expect((await app.request('POST', '/v1/auth/register', { body: { email, password: PASSWORD, displayName: 'B' } })).status).toBe(409)
    const short = await app.request('POST', '/v1/auth/register', { body: { email: uniqueEmail(), password: 'short', displayName: 'B' } })
    expect(short.status).toBe(400)
    expect(short.body.error.code).toBe('validation_error')
    expect((await app.request('POST', '/v1/auth/register', { body: { email: 'not-an-email', password: PASSWORD, displayName: 'B' } })).status).toBe(400)
    expect((await app.request('POST', '/v1/auth/register', { body: { email: uniqueEmail(), password: PASSWORD, displayName: 'B', role: 'admin' } })).status).toBe(201)
  })

  it('logs in with the right password only, with identical errors for unknown accounts', async () => {
    const { email } = await registerUser(app)
    const ok = await app.request('POST', '/v1/auth/login', { body: { email, password: PASSWORD } })
    expect(ok.status).toBe(200)
    const wrong = await app.request('POST', '/v1/auth/login', { body: { email, password: 'wrong password here' } })
    const unknown = await app.request('POST', '/v1/auth/login', { body: { email: uniqueEmail(), password: PASSWORD } })
    expect(wrong.status).toBe(401)
    expect(unknown.status).toBe(401)
    expect(wrong.body.error.message).toBe(unknown.body.error.message)
  })

  it('requires a session token of the right kind', async () => {
    expect((await app.request('GET', '/v1/me')).status).toBe(401)
    expect((await app.request('GET', '/v1/me', { token: 'scs_forged' })).status).toBe(401)
    expect((await app.request('GET', '/v1/me', { headers: { authorization: 'Basic abc' } })).status).toBe(401)
    expect((await app.request('GET', '/v1/me', { token: 'scd_device_token_is_not_a_session' })).status).toBe(401)
  })
})

describe('session lifecycle', () => {
  it('logout revokes the token', async () => {
    const { token } = await registerUser(app)
    expect((await app.request('GET', '/v1/me', { token })).status).toBe(200)
    expect((await app.request('POST', '/v1/auth/logout', { token })).status).toBe(204)
    expect((await app.request('GET', '/v1/me', { token })).status).toBe(401)
  })

  it('expires after the idle timeout and the absolute lifetime', async () => {
    const idle = await registerUser(app)
    app.clock.advance((app.deps.config.SESSION_IDLE_TIMEOUT_MINUTES + 1) * 60_000)
    expect((await app.request('GET', '/v1/me', { token: idle.token })).status).toBe(401)

    const active = await registerUser(app)
    const step = (app.deps.config.SESSION_IDLE_TIMEOUT_MINUTES - 5) * 60_000
    let elapsed = 0
    while (elapsed + step < app.deps.config.SESSION_TTL_HOURS * 3_600_000) {
      app.clock.advance(step)
      elapsed += step
      expect((await app.request('GET', '/v1/me', { token: active.token })).status).toBe(200)
    }
    app.clock.advance(step)
    expect((await app.request('GET', '/v1/me', { token: active.token })).status).toBe(401)
  })

  it('lists sessions and revokes another session', async () => {
    const { email, token } = await registerUser(app)
    const second = await app.request('POST', '/v1/auth/login', { body: { email, password: PASSWORD } })
    const list = await app.request('GET', '/v1/auth/sessions', { token })
    expect(list.body.sessions).toHaveLength(2)
    const other = list.body.sessions.find((s: { current: boolean }) => !s.current)
    expect((await app.request('DELETE', `/v1/auth/sessions/${other.id}`, { token })).status).toBe(204)
    expect((await app.request('GET', '/v1/me', { token: second.body.session.token })).status).toBe(401)
    expect((await app.request('GET', '/v1/me', { token })).status).toBe(200)
  })

  it('cannot revoke sessions of another account', async () => {
    const a = await registerUser(app)
    const b = await registerUser(app)
    const bSessions = await app.request('GET', '/v1/auth/sessions', { token: b.token })
    expect((await app.request('DELETE', `/v1/auth/sessions/${bSessions.body.sessions[0].id}`, { token: a.token })).status).toBe(404)
    expect((await app.request('GET', '/v1/me', { token: b.token })).status).toBe(200)
  })

  it('password change revokes other sessions and requires the current password', async () => {
    const { email, token } = await registerUser(app)
    const other = await app.request('POST', '/v1/auth/login', { body: { email, password: PASSWORD } })
    expect((await app.request('POST', '/v1/auth/password', { token, body: { currentPassword: 'nope', newPassword: 'another long passphrase' } })).status).toBe(401)
    expect((await app.request('POST', '/v1/auth/password', { token, body: { currentPassword: PASSWORD, newPassword: 'another long passphrase' } })).status).toBe(204)
    expect((await app.request('GET', '/v1/me', { token: other.body.session.token })).status).toBe(401)
    expect((await app.request('GET', '/v1/me', { token })).status).toBe(200)
    expect((await app.request('POST', '/v1/auth/login', { body: { email, password: 'another long passphrase' } })).status).toBe(200)
  })

  it('records security events in the audit log', async () => {
    const { email, token } = await registerUser(app)
    await app.request('POST', '/v1/auth/login', { body: { email, password: 'bad password value' } })
    const audit = await app.request('GET', '/v1/me/audit', { token })
    const actions = audit.body.entries.map((e: { action: string }) => e.action)
    expect(actions).toEqual(expect.arrayContaining(['account.registered', 'auth.login_failed']))
    expect(JSON.stringify(audit.body)).not.toContain(email)
  })
})

describe('rate limiting', () => {
  it('limits login attempts per client', async () => {
    const limited = await createTestApp({ RATE_LIMIT_AUTH_PER_MINUTE: '3' })
    try {
      const statuses: number[] = []
      for (let i = 0; i < 5; i++)
        statuses.push((await limited.request('POST', '/v1/auth/login', { body: { email: uniqueEmail(), password: 'whatever password' } })).status)
      expect(statuses.slice(0, 3)).toEqual([401, 401, 401])
      expect(statuses.slice(3)).toEqual([429, 429])
      const res = await limited.request('POST', '/v1/auth/login', { body: { email: uniqueEmail(), password: 'whatever password' } })
      expect(res.body.error.code).toBe('rate_limited')
    } finally {
      await limited.close()
    }
  })
})

describe('error responses', () => {
  it('uses a consistent envelope with request ids and no stack traces', async () => {
    const res = await app.request('GET', '/v1/does-not-exist')
    expect(res.status).toBe(404)
    expect(res.body.error).toMatchObject({ code: 'not_found' })
    expect(res.body.error.requestId).toBe(res.headers['x-request-id'])
    const bad = await app.request('POST', '/v1/auth/login', { body: '{not json', headers: { 'content-type': 'application/json' } })
    expect(bad.status).toBe(400)
    expect(JSON.stringify(bad.body)).not.toMatch(/at .*\.ts/)
  })
})
