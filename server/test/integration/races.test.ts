// Regression tests for the Phase 4 audit's high-severity race findings
// (A1–A5) and the failure paths around them. Each race window is opened
// deterministically with query hooks (test/support/hooks.ts) against real
// PostgreSQL; nothing here relies on timing luck.
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { BusMessage } from '../../src/lib/bus.js'
import { createPostgresBus } from '../../src/lib/bus.js'
import { createDb, type Db } from '../../src/lib/db.js'
import {
  createSubject,
  createTestApp,
  monitoredSubject,
  PASSWORD,
  registerDevice,
  registerUser,
  testConfig,
  type TestApp,
} from '../support/app.js'
import { finishedWithin, hookedDb, Hooks, silentLog } from '../support/hooks.js'
import { batch, behaviorEvent, windowObservation } from '../support/payloads.js'
import { listen, open, sleep, ticket } from '../support/ws.js'

const SESSION_PRECHECK = /FROM "monitoring_sessions" s JOIN "consent_records"/
const DEVICE_SHARE_LOCK = /FROM "devices" WHERE "id" = .* FOR SHARE/
const CONSENT_SHARE_LOCK = /FROM "consent_records" WHERE "subject_id" = .* FOR SHARE/
const SUBJECT_UPDATE_LOCK = /FROM "subjects" WHERE "id" = ANY.* FOR UPDATE/
const DELIVERY_AUTHORIZATION = /LEFT JOIN "subject_memberships" m ON/

const hooks = new Hooks()
let app: TestApp
let plain: Db
const published: BusMessage[] = []

beforeAll(async () => {
  const url = testConfig().DATABASE_URL
  // Periodic revalidation is effectively off here (600 s), so the realtime
  // tests below show what holds without it; they call revalidate() explicitly when needed.
  app = await createTestApp({ REALTIME_REVALIDATE_SECONDS: '600' }, { db: hookedDb(url, hooks) })
  plain = createDb(url, 5)
  app.deps.bus.subscribe((m) => published.push(m))
})
afterEach(() => {
  expect(hooks.armed, 'every armed hook should have fired').toBe(0)
  hooks.clear()
})
afterAll(async () => {
  await app.close()
  await app.deps.db.$disconnect()
  await plain.$disconnect()
})

const ago = (ms = 1000) => new Date(app.clock.now().getTime() - ms)

async function ingest(m: Awaited<ReturnType<typeof monitoredSubject>>, credential = m.device.credential) {
  const t = ago()
  return app.request('POST', '/v1/device/ingest', {
    token: credential,
    body: batch(m.sessionId, { observations: [windowObservation(t)], events: [behaviorEvent(t)] }),
  })
}

async function storedRows(subjectId: string) {
  const [observations, events] = await Promise.all([
    plain.observation.count({ where: { session: { subjectId } } }),
    plain.behavioralEvent.count({ where: { session: { subjectId } } }),
  ])
  return { observations, events }
}

const withdraw = (m: Awaited<ReturnType<typeof monitoredSubject>>, deleteData: boolean) =>
  app.request('POST', `/v1/subjects/${m.subjectId}/consents/${m.consentId}/withdraw`, { token: m.owner.token, body: { deleteData } })

async function coOwnedSubject() {
  const a = await registerUser(app, 'Owner A')
  const b = await registerUser(app, 'Owner B')
  const { subjectId } = await createSubject(app, a.token, { consent: false })
  // Invitations cannot grant OWNER by default: join as caregiver, then promote the known account.
  const inv = await app.request('POST', `/v1/subjects/${subjectId}/invitations`, { token: a.token, body: { role: 'CAREGIVER' } })
  const accepted = await app.request('POST', '/v1/invitations/accept', { token: b.token, body: { token: inv.body.token } })
  expect(accepted.status).toBe(200)
  const promoted = await app.request('PATCH', `/v1/subjects/${subjectId}/members/${b.accountId}`, { token: a.token, body: { role: 'OWNER' } })
  expect(promoted.status).toBe(200)
  return { a, b, subjectId }
}

describe('H1: consent withdrawal and device revocation against ingestion', () => {
  it('A1: a withdrawal that commits between the ingest pre-check and its transaction stops the batch (deleteData false)', async () => {
    const m = await monitoredSubject(app)
    let withdrawal: { status: number } | undefined
    hooks.on('after', SESSION_PRECHECK, async () => {
      withdrawal = await withdraw(m, false)
    })
    const res = await ingest(m)
    expect(withdrawal?.status).toBe(200)
    expect(res.status).toBe(403)
    expect(res.body.error.code).toBe('consent_withdrawn')
    expect(await storedRows(m.subjectId)).toEqual({ observations: 0, events: 0 })
  })

  it('A1: the same race with deleteData true is refused cleanly instead of failing with a foreign-key error', async () => {
    const m = await monitoredSubject(app)
    let withdrawal: { status: number } | undefined
    hooks.on('after', SESSION_PRECHECK, async () => {
      withdrawal = await withdraw(m, true)
    })
    const res = await ingest(m)
    expect(withdrawal?.status).toBe(200)
    // The deletion removed the (now ended) session itself, so the batch finds no session.
    expect(res.status).toBe(404)
    expect(await storedRows(m.subjectId)).toEqual({ observations: 0, events: 0 })
  })

  it('a withdrawal with deletion waits for an in-flight batch, then deletes it: nothing survives', async () => {
    const m = await monitoredSubject(app)
    let pending: Promise<{ status: number; body: any }> | undefined
    let waited = false
    hooks.on('after', DEVICE_SHARE_LOCK, async () => {
      pending = withdraw(m, true)
      waited = !(await finishedWithin(pending, 300))
    })
    const res = await ingest(m)
    expect(waited, 'withdrawal must block on the batch’s consent lock').toBe(true)
    expect(res.status).toBe(200)
    const done = await pending!
    expect(done.status).toBe(200)
    expect(done.body.deleted.observations).toBe(1)
    expect(await storedRows(m.subjectId)).toEqual({ observations: 0, events: 0 })
    expect((await ingest(m)).status).toBe(404)
    const restart = await app.request('POST', '/v1/device/sessions', { token: m.device.credential, body: { clientSessionId: randomUUID(), sourceKind: 'camera' } })
    expect(restart.status).toBe(403)
  })

  it('a failure in the deletion step rolls back the whole withdrawal and publishes nothing', async () => {
    const m = await monitoredSubject(app)
    expect((await ingest(m)).status).toBe(200)
    published.length = 0
    hooks.on('before', /^behavioralEvent\.deleteMany$/, async () => {
      throw new Error('injected deletion failure')
    })
    const res = await withdraw(m, true)
    expect(res.status).toBe(500)
    const consent = await plain.consentRecord.findUniqueOrThrow({ where: { id: m.consentId } })
    expect(consent.withdrawnAt).toBeNull()
    expect((await plain.monitoringSession.findUniqueOrThrow({ where: { id: m.sessionId } })).status).toBe('ACTIVE')
    expect(await storedRows(m.subjectId)).toEqual({ observations: 1, events: 1 })
    expect(published.filter((p) => p.kind === 'subject' && p.subjectId === m.subjectId)).toEqual([])
    // Consent is still active, so the device keeps working and a retry succeeds.
    expect((await ingest(m)).status).toBe(200)
    expect((await withdraw(m, true)).status).toBe(200)
  })

  it('session start racing withdrawal: no session is opened under withdrawn consent', async () => {
    const m = await monitoredSubject(app)
    hooks.on('before', CONSENT_SHARE_LOCK, async () => {
      expect((await withdraw(m, false)).status).toBe(200)
    })
    const res = await app.request('POST', '/v1/device/sessions', {
      token: m.device.credential,
      body: { clientSessionId: randomUUID(), sourceKind: 'camera' },
    })
    expect(res.status).toBe(403)
    expect(await plain.monitoringSession.count({ where: { subjectId: m.subjectId, status: 'ACTIVE' } })).toBe(0)
  })

  it('baseline upload racing withdrawal: the snapshot is refused and not stored', async () => {
    const m = await monitoredSubject(app)
    const fixture = JSON.parse(readFileSync(new URL('../fixtures/contract/baseline-snapshot.json', import.meta.url), 'utf8')).payload
    hooks.on('before', CONSENT_SHARE_LOCK, async () => {
      expect((await withdraw(m, false)).status).toBe(200)
    })
    const res = await app.request('POST', '/v1/device/baselines', {
      token: m.device.credential,
      body: { ...fixture, snapshotId: randomUUID(), capturedAt: app.clock.now().toISOString() },
    })
    expect(res.status).toBe(403)
    expect(await plain.baselineSnapshot.count({ where: { subjectId: m.subjectId } })).toBe(0)
  })

  it('device revocation between the ingest pre-check and its transaction rejects the batch with 401', async () => {
    const m = await monitoredSubject(app)
    hooks.on('after', SESSION_PRECHECK, async () => {
      expect((await app.request('DELETE', `/v1/devices/${m.device.deviceId}`, { token: m.owner.token })).status).toBe(204)
    })
    const res = await ingest(m)
    expect(res.status).toBe(401)
    expect(await storedRows(m.subjectId)).toEqual({ observations: 0, events: 0 })
  })

  it('device revocation waits for an in-flight batch; the next batch is rejected', async () => {
    const m = await monitoredSubject(app)
    let pending: Promise<{ status: number }> | undefined
    let waited = false
    hooks.on('after', DEVICE_SHARE_LOCK, async () => {
      pending = app.request('DELETE', `/v1/devices/${m.device.deviceId}`, { token: m.owner.token })
      waited = !(await finishedWithin(pending, 300))
    })
    expect((await ingest(m)).status).toBe(200)
    expect(waited).toBe(true)
    expect((await pending!).status).toBe(204)
    expect((await ingest(m)).status).toBe(401)
  })

  it('a rolled-back batch (ingest quota) publishes nothing and stores nothing', async () => {
    const quotaApp = await createTestApp({ QUOTA_INGEST_RECORDS_PER_DEVICE_PER_DAY: '3' })
    try {
      const seen: BusMessage[] = []
      quotaApp.deps.bus.subscribe((x) => seen.push(x))
      const m = await monitoredSubject(quotaApp)
      const t = new Date(quotaApp.clock.now().getTime() - 1000)
      const ok = await quotaApp.request('POST', '/v1/device/ingest', { token: m.device.credential, body: batch(m.sessionId, { observations: [windowObservation(t)] }) })
      expect(ok.status).toBe(200)
      seen.length = 0
      const over = await quotaApp.request('POST', '/v1/device/ingest', {
        token: m.device.credential,
        body: batch(m.sessionId, { observations: [windowObservation(t), windowObservation(t)], events: [behaviorEvent(t)] }),
      })
      expect(over.status).toBe(429)
      expect(over.body.error.code).toBe('ingest_quota_exceeded')
      expect(over.body.error.details.retryAfterSeconds).toBeGreaterThan(0)
      expect(seen.filter((x) => x.kind === 'subject')).toEqual([])
      expect(await quotaApp.deps.db.observation.count({ where: { session: { subjectId: m.subjectId } } })).toBe(1)
      expect(await quotaApp.deps.db.behavioralEvent.count({ where: { session: { subjectId: m.subjectId } } })).toBe(0)
    } finally {
      await quotaApp.close()
    }
  })
})

describe('H1: account deletion against ingestion and withdrawal', () => {
  it('account deletion waits for an in-flight batch, then deletes the subject and everything in it', async () => {
    const m = await monitoredSubject(app)
    let pending: Promise<{ status: number; body: any }> | undefined
    let waited = false
    hooks.on('after', DEVICE_SHARE_LOCK, async () => {
      pending = app.request('DELETE', '/v1/me', { token: m.owner.token, body: { password: PASSWORD } })
      waited = !(await finishedWithin(pending, 500))
    })
    expect((await ingest(m)).status).toBe(200)
    expect(waited, 'deletion must block on the batch’s consent and device locks').toBe(true)
    const done = await pending!
    expect(done.status).toBe(200)
    expect(done.body.deletedSubjects).toBe(1)
    expect(await plain.subject.count({ where: { id: m.subjectId } })).toBe(0)
    expect(await storedRows(m.subjectId)).toEqual({ observations: 0, events: 0 })
    expect(await plain.device.count({ where: { id: m.device.deviceId } })).toBe(0)
    expect((await ingest(m)).status).toBe(401)
  })

  it('consent withdrawal with deletion and account deletion are serialized on the subject lock', async () => {
    const m = await monitoredSubject(app)
    expect((await ingest(m)).status).toBe(200)
    let pending: Promise<{ status: number; body: any }> | undefined
    hooks.on('after', SUBJECT_UPDATE_LOCK, async () => {
      // The withdrawal holds the subject lock; the account deletion queues behind it.
      pending = app.request('DELETE', '/v1/me', { token: m.owner.token, body: { password: PASSWORD } })
      await finishedWithin(pending, 300)
    })
    const withdrawal = await withdraw(m, true)
    expect(withdrawal.status).toBe(200)
    const deletion = await pending!
    expect(deletion.status).toBe(200)
    expect(deletion.body.deletedSubjects).toBe(1)
    expect(await plain.subject.count({ where: { id: m.subjectId } })).toBe(0)
    expect(await plain.account.count({ where: { id: m.owner.accountId } })).toBe(0)
  })

  it('device revocation and account deletion racing each other both complete without errors', async () => {
    const m = await monitoredSubject(app)
    const [revoked, deleted] = await Promise.all([
      app.request('DELETE', `/v1/devices/${m.device.deviceId}`, { token: m.owner.token }),
      app.request('DELETE', '/v1/me', { token: m.owner.token, body: { password: PASSWORD } }),
    ])
    expect(deleted.status).toBe(200)
    // Revocation either ran first (204) or found the subject already gone (404); never a 500.
    expect([204, 404, 401]).toContain(revoked.status)
    expect(await plain.subject.count({ where: { id: m.subjectId } })).toBe(0)
  })
})

describe('H2: ownership and membership changes are serialized', () => {
  it('A2: two owners demoting each other concurrently always leave one owner', async () => {
    for (let i = 0; i < 10; i++) {
      const { a, b, subjectId } = await coOwnedSubject()
      const results = await Promise.all([
        app.request('PATCH', `/v1/subjects/${subjectId}/members/${b.accountId}`, { token: a.token, body: { role: 'CAREGIVER' } }),
        app.request('PATCH', `/v1/subjects/${subjectId}/members/${a.accountId}`, { token: b.token, body: { role: 'CAREGIVER' } }),
      ])
      // The loser is refused: either it is now the last owner (409) or no longer an owner at all (403).
      expect(results.map((r) => r.status).sort()).toEqual(expect.arrayContaining([200]))
      expect(results.filter((r) => r.status === 200)).toHaveLength(1)
      expect(await plain.subjectMembership.count({ where: { subjectId, role: 'OWNER' } })).toBe(1)
    }
  })

  it('A3: two co-owners deleting their accounts concurrently never orphan the subject', async () => {
    for (let i = 0; i < 10; i++) {
      const { a, b, subjectId } = await coOwnedSubject()
      const results = await Promise.all([
        app.request('DELETE', '/v1/me', { token: a.token, body: { password: PASSWORD } }),
        app.request('DELETE', '/v1/me', { token: b.token, body: { password: PASSWORD } }),
      ])
      expect(results.map((r) => r.status)).toEqual([200, 200])
      // The second deletion sees itself as the sole owner and deletes the subject.
      expect(await plain.subject.count({ where: { id: subjectId } })).toBe(0)
      expect(results.reduce((n, r) => n + r.body.deletedSubjects, 0)).toBe(1)
    }
  })

  it('an owner demoted while its request waits is refused inside the transaction', async () => {
    const { a, b, subjectId } = await coOwnedSubject()
    hooks.on('before', SUBJECT_UPDATE_LOCK, async () => {
      const demoted = await app.request('PATCH', `/v1/subjects/${subjectId}/members/${b.accountId}`, { token: a.token, body: { role: 'CAREGIVER' } })
      expect(demoted.status).toBe(200)
    })
    const res = await app.request('POST', `/v1/subjects/${subjectId}/consents`, {
      token: b.token,
      body: { basis: 'SELF', policyVersion: 'test-1', scopes: ['derived_observations'], attestation: true },
    })
    expect(res.status).toBe(403)
    expect(await plain.consentRecord.count({ where: { subjectId } })).toBe(0)
  })

  it('an owner removal waits for the owner’s in-flight change and then applies', async () => {
    const { a, b, subjectId } = await coOwnedSubject()
    let pending: Promise<{ status: number }> | undefined
    let waited = false
    hooks.on('after', SUBJECT_UPDATE_LOCK, async () => {
      pending = app.request('DELETE', `/v1/subjects/${subjectId}/members/${b.accountId}`, { token: a.token })
      waited = !(await finishedWithin(pending, 300))
    })
    const consent = await app.request('POST', `/v1/subjects/${subjectId}/consents`, {
      token: b.token,
      body: { basis: 'SELF', policyVersion: 'test-1', scopes: ['derived_observations'], attestation: true },
    })
    expect(consent.status).toBe(201)
    expect(waited).toBe(true)
    expect((await pending!).status).toBe(204)
    expect(await plain.subjectMembership.count({ where: { subjectId, accountId: b.accountId } })).toBe(0)
  })

  it('the database refuses to leave an existing subject without an owner, even from raw SQL', async () => {
    const owner = await registerUser(app)
    const { subjectId } = await createSubject(app, owner.token, { consent: false })
    await expect(plain.$executeRaw`DELETE FROM "subject_memberships" WHERE "subject_id" = ${subjectId}::uuid`).rejects.toThrow(/owner/i)
    await expect(
      plain.$executeRaw`UPDATE "subject_memberships" SET "role" = 'VIEWER' WHERE "subject_id" = ${subjectId}::uuid`,
    ).rejects.toThrow(/owner/i)
    expect(await plain.subjectMembership.count({ where: { subjectId, role: 'OWNER' } })).toBe(1)
    // Deleting the subject itself (cascade) is allowed.
    await plain.subject.delete({ where: { id: subjectId } })
    expect(await plain.subjectMembership.count({ where: { subjectId } })).toBe(0)
  })
})

describe('M1: a password change invalidates sessions from logins that raced it', () => {
  it('A4: a login that verified the old password before a change commits gets 401', async () => {
    const u = await registerUser(app)
    const newPassword = 'a completely different passphrase'
    let change: number | undefined
    hooks.on('after', /^account\.findUnique$/, async () => {
      change = (await app.request('POST', '/v1/auth/password', { token: u.token, body: { currentPassword: PASSWORD, newPassword } })).status
    })
    const login = await app.request('POST', '/v1/auth/login', { body: { email: u.email, password: PASSWORD } })
    expect(change).toBe(204)
    expect(login.status).toBe(401)
    expect(await plain.authSession.count({ where: { accountId: u.accountId, revokedAt: null } })).toBe(1)
    // The session that made the change keeps working; the new password works.
    expect((await app.request('GET', '/v1/me', { token: u.token })).status).toBe(200)
    expect((await app.request('POST', '/v1/auth/login', { body: { email: u.email, password: newPassword } })).status).toBe(200)
  })

  it('a session whose credential version is behind the account is rejected', async () => {
    const u = await registerUser(app)
    expect((await app.request('GET', '/v1/me', { token: u.token })).status).toBe(200)
    await plain.$executeRaw`UPDATE "accounts" SET "credential_version" = "credential_version" + 1 WHERE "id" = ${u.accountId}::uuid`
    expect((await app.request('GET', '/v1/me', { token: u.token })).status).toBe(401)
  })

  it('two concurrent password changes cannot both succeed', async () => {
    const u = await registerUser(app)
    const results = await Promise.all([
      app.request('POST', '/v1/auth/password', { token: u.token, body: { currentPassword: PASSWORD, newPassword: 'first replacement passphrase' } }),
      app.request('POST', '/v1/auth/password', { token: u.token, body: { currentPassword: PASSWORD, newPassword: 'second replacement passphrase' } }),
    ])
    expect(results.map((r) => r.status).sort()).toEqual([204, 409])
  })
})

describe('H3: realtime authorization cannot go stale', () => {
  let base: string
  beforeAll(async () => {
    base = await listen(app)
  })

  async function viewerOf(m: Awaited<ReturnType<typeof monitoredSubject>>) {
    const c = await registerUser(app, 'Viewer')
    const inv = await app.request('POST', `/v1/subjects/${m.subjectId}/invitations`, { token: m.owner.token, body: { role: 'VIEWER' } })
    expect((await app.request('POST', '/v1/invitations/accept', { token: c.token, body: { token: inv.body.token } })).status).toBe(200)
    return c
  }

  it('A5: a membership removed while a subscribe is being authorized is not subscribed and receives nothing', async () => {
    const m = await monitoredSubject(app)
    const c = await viewerOf(m)
    const client = await open(base, await ticket(app, c.token))
    await client.waitFor((x) => x.type === 'hello')
    await app.hub.settled()
    hooks.on('after', /^notificationPreference\.findUnique$/, async () => {
      expect((await app.request('DELETE', `/v1/subjects/${m.subjectId}/members/${c.accountId}`, { token: m.owner.token })).status).toBe(204)
      await sleep(50) // the membership_revoked control message is processed now, before the subscription would be stored
    })
    client.send({ type: 'subscribe', subjectId: m.subjectId, topics: ['events'] })
    const answer = await client.waitFor((x) => x.type === 'subscribed' || x.type === 'error')
    expect(answer).toMatchObject({ type: 'error', code: 'subscription_denied' })
    expect((await ingest(m)).status).toBe(200)
    await sleep(300)
    expect(client.messages.filter((x) => x.type === 'event.created')).toEqual([])
    client.close()
  })

  it('revalidation drops a subscription whose membership disappeared without a bus message', async () => {
    const m = await monitoredSubject(app)
    const c = await viewerOf(m)
    const client = await open(base, await ticket(app, c.token))
    client.send({ type: 'subscribe', subjectId: m.subjectId, topics: ['events'] })
    await client.waitFor((x) => x.type === 'subscribed')
    // Removed directly in the database: simulates a lost membership_revoked notice.
    await plain.subjectMembership.delete({ where: { subjectId_accountId: { subjectId: m.subjectId, accountId: c.accountId } } })
    await app.hub.revalidate()
    expect(await client.waitFor((x) => x.type === 'subscription.revoked')).toMatchObject({ subjectId: m.subjectId, reason: 'access_removed' })
    expect((await ingest(m)).status).toBe(200)
    await sleep(300)
    expect(client.messages.filter((x) => x.type === 'event.created')).toEqual([])
    client.close()
  })

  it('revalidation closes a connection whose account changed its password elsewhere (4401)', async () => {
    const u = await registerUser(app)
    const client = await open(base, await ticket(app, u.token))
    await client.waitFor((x) => x.type === 'hello')
    await app.hub.settled()
    await plain.$executeRaw`UPDATE "accounts" SET "credential_version" = "credential_version" + 1 WHERE "id" = ${u.accountId}::uuid`
    await app.hub.revalidate()
    expect((await client.closed).code).toBe(4401)
  })

  it('a session revoked between the ticket check and the upgrade is closed right after attaching', async () => {
    const u = await registerUser(app)
    const value = await ticket(app, u.token)
    hooks.on('after', /^realtimeTicket\.findUniqueOrThrow$/, async () => {
      // No bus message: the revocation is only visible in the database.
      await plain.authSession.updateMany({ where: { accountId: u.accountId }, data: { revokedAt: new Date(), revokedReason: 'test' } })
    })
    const client = await open(base, value)
    expect((await client.closed).code).toBe(4401)
  })

  it('a ticket from a session behind the account credential version is refused', async () => {
    const u = await registerUser(app)
    const value = await ticket(app, u.token)
    await plain.$executeRaw`UPDATE "accounts" SET "credential_version" = "credential_version" + 1 WHERE "id" = ${u.accountId}::uuid`
    await expect(open(base, value)).rejects.toMatchObject({ status: 401 })
  })

  // The window between periodic revalidations: access is lost in the database
  // but no bus notice arrives (lost, or its publish failed). revalidate() is
  // not called, and the periodic check is 600 s away.
  async function subscribedPair() {
    const m = await monitoredSubject(app)
    const c = await viewerOf(m)
    const owner = await open(base, await ticket(app, m.owner.token))
    const viewer = await open(base, await ticket(app, c.token))
    for (const client of [owner, viewer]) {
      client.send({ type: 'subscribe', subjectId: m.subjectId, topics: ['events'] })
      await client.waitFor((x) => x.type === 'subscribed')
    }
    await app.hub.settled()
    return { m, c, owner, viewer }
  }

  it('between revalidations: an event committed after a membership was removed is not delivered to that member', async () => {
    const { m, c, owner, viewer } = await subscribedPair()
    await plain.subjectMembership.delete({ where: { subjectId_accountId: { subjectId: m.subjectId, accountId: c.accountId } } })
    expect((await ingest(m)).status).toBe(200)
    await owner.waitFor((x) => x.type === 'event.created') // the event was published and delivered to the owner
    expect(await viewer.waitFor((x) => x.type === 'subscription.revoked')).toMatchObject({ subjectId: m.subjectId, reason: 'access_removed' })
    await app.hub.settled()
    await sleep(200) // frames already sent would have arrived by now
    expect(viewer.messages.filter((x) => x.type === 'event.created')).toEqual([])
    // Later events are not even considered for the revoked subscription.
    expect((await ingest(m)).status).toBe(200)
    const deadline = Date.now() + 3000
    while (owner.messages.filter((x) => x.type === 'event.created').length < 2 && Date.now() < deadline) await sleep(20)
    expect(owner.messages.filter((x) => x.type === 'event.created')).toHaveLength(2)
    await app.hub.settled()
    await sleep(200) // frames already sent would have arrived by now
    expect(viewer.messages.filter((x) => x.type === 'event.created')).toEqual([])
    owner.close()
    viewer.close()
  })

  it('between revalidations: a session revoked or outdated without a notice is closed (4401) at the next event, which it does not receive', async () => {
    for (const lose of ['revoked', 'password_changed'] as const) {
      const { m, c, owner, viewer } = await subscribedPair()
      if (lose === 'revoked') await plain.authSession.updateMany({ where: { accountId: c.accountId }, data: { revokedAt: new Date(), revokedReason: 'test' } })
      else await plain.$executeRaw`UPDATE "accounts" SET "credential_version" = "credential_version" + 1 WHERE "id" = ${c.accountId}::uuid`
      expect((await ingest(m)).status).toBe(200)
      await owner.waitFor((x) => x.type === 'event.created')
      expect((await viewer.closed).code).toBe(4401)
      expect(viewer.messages.filter((x) => x.type === 'event.created')).toEqual([])
      owner.close()
    }
  })

  it('a revocation notice that arrives while a delivery is being authorized stops that delivery', async () => {
    const { m, c, owner, viewer } = await subscribedPair()
    hooks.on('after', DELIVERY_AUTHORIZATION, async () => {
      // The check already answered "member"; the removal commits and its notice is processed now.
      expect((await app.request('DELETE', `/v1/subjects/${m.subjectId}/members/${c.accountId}`, { token: m.owner.token })).status).toBe(204)
      await sleep(50)
    })
    expect((await ingest(m)).status).toBe(200)
    await owner.waitFor((x) => x.type === 'event.created')
    await app.hub.settled()
    await sleep(200)
    expect(viewer.messages.some((x) => x.type === 'subscription.revoked')).toBe(true)
    expect(viewer.messages.filter((x) => x.type === 'event.created')).toEqual([])
    owner.close()
    viewer.close()
  })

  it('fails closed: if the delivery authorization cannot run, nothing is sent and recipients are closed with 1012', async () => {
    const { m, owner, viewer } = await subscribedPair()
    hooks.on('before', DELIVERY_AUTHORIZATION, async () => {
      throw new Error('injected database failure')
    })
    expect((await ingest(m)).status).toBe(200)
    expect((await owner.closed).code).toBe(1012)
    expect((await viewer.closed).code).toBe(1012)
    for (const client of [owner, viewer]) expect(client.messages.filter((x) => x.type === 'event.created')).toEqual([])
    // A reconnecting client replays what it missed.
    const again = await open(base, await ticket(app, m.owner.token))
    again.send({ type: 'subscribe', subjectId: m.subjectId, topics: ['events'], since: new Date(Date.now() - 60_000).toISOString() })
    const replay = await again.waitFor((x) => x.type === 'replay')
    expect(replay.events.length).toBeGreaterThan(0)
    again.close()
  })
})

describe('H3: PostgreSQL notification listener failure', () => {
  it('closes sockets with 1012, reports not ready, reconnects and delivers again', async () => {
    const url = testConfig().DATABASE_URL
    const applicationName = `signalcare-test-listener-${randomUUID().slice(0, 8)}`
    const bus = await createPostgresBus(url, silentLog, { initialDelayMs: 1500, probeIntervalMs: 200, applicationName })
    const busApp = await createTestApp({ REALTIME_BUS: 'postgres' }, { bus })
    try {
      const wsBase = await listen(busApp)
      const m = await monitoredSubject(busApp)
      const client = await open(wsBase, await ticket(busApp, m.owner.token))
      client.send({ type: 'subscribe', subjectId: m.subjectId, topics: ['events'] })
      await client.waitFor((x) => x.type === 'subscribed')
      expect((await busApp.request('GET', '/health/ready')).status).toBe(200)

      const spare = await ticket(busApp, m.owner.token)
      const killed = await plain.$queryRaw<{ ok: boolean }[]>`
        SELECT pg_terminate_backend("pid") AS ok FROM pg_stat_activity WHERE "application_name" = ${applicationName}`
      expect(killed).toHaveLength(1)
      expect((await client.closed).code).toBe(1012)
      const notReady = await busApp.request('GET', '/health/ready')
      expect(notReady.status).toBe(503)
      expect(notReady.body.realtimeBus).toBe('reconnecting')
      // No new realtime clients while revocations could be missed.
      const refused = await busApp.request('POST', '/v1/realtime/tickets', { token: m.owner.token })
      expect(refused.status).toBe(503)
      expect(refused.body.error.code).toBe('realtime_unavailable')
      expect(refused.headers['retry-after']).toBe('5')
      await expect(open(wsBase, spare)).rejects.toMatchObject({ status: 503 })

      const deadline = Date.now() + 10_000
      while (!bus.healthy() && Date.now() < deadline) await sleep(50)
      expect(bus.healthy()).toBe(true)
      expect((await busApp.request('GET', '/health/ready')).status).toBe(200)

      const again = await open(wsBase, await ticket(busApp, m.owner.token))
      again.send({ type: 'subscribe', subjectId: m.subjectId, topics: ['events'] })
      await again.waitFor((x) => x.type === 'subscribed')
      const t = new Date(busApp.clock.now().getTime() - 1000)
      const res = await busApp.request('POST', '/v1/device/ingest', { token: m.device.credential, body: batch(m.sessionId, { events: [behaviorEvent(t)] }) })
      expect(res.status).toBe(200)
      await again.waitFor((x) => x.type === 'event.created', 5000)
      again.close()
    } finally {
      await busApp.close()
    }
  })
})

describe('device credential races', () => {
  it('a device replaced by a caregiver while uploading cannot use the old credential afterwards', async () => {
    const m = await monitoredSubject(app)
    const replaced = await app.request('POST', `/v1/devices/${m.device.deviceId}/credential`, { token: m.owner.token })
    expect(replaced.status).toBe(200)
    expect((await ingest(m)).status).toBe(401)
    expect((await ingest(m, replaced.body.credential)).status).toBe(200)
    const second = await registerDevice(app, m.owner.token, m.subjectId)
    expect(second.credential).not.toBe(replaced.body.credential)
  })
})
