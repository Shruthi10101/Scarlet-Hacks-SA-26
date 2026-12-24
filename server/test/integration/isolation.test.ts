import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp, monitoredSubject, registerUser, type TestApp } from '../support/app.js'
import { batch, behaviorEvent, windowObservation } from '../support/payloads.js'

let app: TestApp
let a: Awaited<ReturnType<typeof monitoredSubject>>
let b: Awaited<ReturnType<typeof monitoredSubject>>
let aEventId: string

beforeAll(async () => {
  app = await createTestApp()
  a = await monitoredSubject(app)
  b = await monitoredSubject(app)
  const now = app.clock.now()
  const res = await app.request('POST', '/v1/device/ingest', {
    token: a.device.credential,
    body: batch(a.sessionId, { observations: [windowObservation(now)], events: [behaviorEvent(now)] }),
  })
  aEventId = res.body.events[0].id
})
afterAll(async () => app.close())

describe('cross-account isolation', () => {
  it('another account sees 404 for every subject-scoped read, indistinguishable from nonexistent ids', async () => {
    const t = b.owner.token
    const s = a.subjectId
    for (const path of [`/v1/subjects/${s}`, `/v1/subjects/${s}/status`, `/v1/subjects/${s}/events`, `/v1/subjects/${s}/observations`,
      `/v1/subjects/${s}/predictions`, `/v1/subjects/${s}/baselines`, `/v1/subjects/${s}/devices`, `/v1/subjects/${s}/members`,
      `/v1/subjects/${s}/consents`, `/v1/subjects/${s}/sessions`, `/v1/subjects/${s}/audit`, `/v1/subjects/${s}/notification-preferences`,
      `/v1/events/${aEventId}`, `/v1/sessions/${a.sessionId}`, `/v1/devices/${a.device.deviceId}/status-history`]) {
      const res = await app.request('GET', path, { token: t })
      expect(res.status, path).toBe(404)
    }
    const missing = await app.request('GET', `/v1/subjects/${randomUUID()}`, { token: t })
    const foreign = await app.request('GET', `/v1/subjects/${s}`, { token: t })
    expect(foreign.body.error.message).toBe(missing.body.error.message)
  })

  it('another account cannot mutate foreign resources', async () => {
    const t = b.owner.token
    const attempts: [string, string, unknown?][] = [
      ['PATCH', `/v1/subjects/${a.subjectId}`, { displayName: 'x' }],
      ['DELETE', `/v1/subjects/${a.subjectId}`],
      ['POST', `/v1/subjects/${a.subjectId}/data-deletions`, { kinds: ['events'] }],
      ['POST', `/v1/subjects/${a.subjectId}/consents/${a.consentId}/withdraw`, {}],
      ['POST', `/v1/subjects/${a.subjectId}/devices`, { name: 'x', platform: 'web' }],
      ['POST', `/v1/subjects/${a.subjectId}/invitations`, {}],
      ['POST', `/v1/events/${aEventId}/acknowledge`],
      ['POST', `/v1/events/${aEventId}/resolve`, {}],
      ['POST', `/v1/events/${aEventId}/reviews`, { label: 'DISMISSED' }],
      ['POST', `/v1/sessions/${a.sessionId}/end`],
      ['POST', `/v1/devices/${a.device.deviceId}/credential`],
      ['DELETE', `/v1/devices/${a.device.deviceId}`],
    ]
    for (const [method, path, body] of attempts) {
      const res = await app.request(method, path, { token: t, body })
      expect(res.status, `${method} ${path}`).toBe(404)
    }
    const event = await app.request('GET', `/v1/events/${aEventId}`, { token: a.owner.token })
    expect(event.body.status).toBe('OPEN')
    expect(event.body.reviews).toHaveLength(0)
  })

  it("a device cannot write into another device's session or subject", async () => {
    const now = app.clock.now()
    const res = await app.request('POST', '/v1/device/ingest', {
      token: b.device.credential,
      body: batch(a.sessionId, { observations: [windowObservation(now)] }),
    })
    expect(res.status).toBe(404)
    expect((await app.request('POST', `/v1/device/sessions/${a.sessionId}/end`, { token: b.device.credential, body: {} })).status).toBe(404)
    const count = await app.deps.db.observation.count({ where: { sessionId: a.sessionId } })
    expect(count).toBe(1)
  })

  it('device credentials cannot call caregiver APIs and session tokens cannot call device APIs', async () => {
    expect((await app.request('GET', `/v1/subjects/${a.subjectId}`, { token: a.device.credential })).status).toBe(401)
    expect((await app.request('POST', '/v1/device/heartbeat', { token: a.owner.token, body: { tracking: 'OBSERVED' } })).status).toBe(401)
  })

  it('subject lists only include accessible subjects', async () => {
    const list = await app.request('GET', '/v1/subjects', { token: b.owner.token })
    expect(list.body.subjects.map((s: { id: string }) => s.id)).toEqual([b.subjectId])
  })
})

describe('role-based authorisation via invitations', () => {
  it('viewer can read but not review; caregiver can review but not manage consent', async () => {
    const viewer = await registerUser(app, 'Viewer')
    const caregiver = await registerUser(app, 'Caregiver')
    for (const [user, role] of [[viewer, 'VIEWER'], [caregiver, 'CAREGIVER']] as const) {
      const inv = await app.request('POST', `/v1/subjects/${a.subjectId}/invitations`, { token: a.owner.token, body: { role } })
      expect(inv.status).toBe(201)
      const accepted = await app.request('POST', '/v1/invitations/accept', { token: user.token, body: { token: inv.body.token } })
      expect(accepted.body).toEqual({ subjectId: a.subjectId, role })
      // Single use.
      expect((await app.request('POST', '/v1/invitations/accept', { token: user.token, body: { token: inv.body.token } })).status).toBe(404)
    }
    expect((await app.request('GET', `/v1/subjects/${a.subjectId}/events`, { token: viewer.token })).status).toBe(200)
    expect((await app.request('POST', `/v1/events/${aEventId}/acknowledge`, { token: viewer.token })).status).toBe(403)
    expect((await app.request('POST', `/v1/events/${aEventId}/acknowledge`, { token: caregiver.token })).status).toBe(200)
    expect((await app.request('POST', `/v1/subjects/${a.subjectId}/consents/${a.consentId}/withdraw`, { token: caregiver.token, body: {} })).status).toBe(403)
    expect((await app.request('GET', `/v1/subjects/${a.subjectId}/audit`, { token: caregiver.token })).status).toBe(403)
    expect((await app.request('DELETE', `/v1/subjects/${a.subjectId}`, { token: caregiver.token })).status).toBe(403)

    // Removing the caregiver revokes access immediately.
    expect((await app.request('DELETE', `/v1/subjects/${a.subjectId}/members/${caregiver.accountId}`, { token: a.owner.token })).status).toBe(204)
    expect((await app.request('GET', `/v1/subjects/${a.subjectId}`, { token: caregiver.token })).status).toBe(404)
  })

  it('expired and revoked invitations cannot be used; the last owner cannot leave', async () => {
    const user = await registerUser(app)
    const expired = await app.request('POST', `/v1/subjects/${a.subjectId}/invitations`, { token: a.owner.token, body: { expiresInHours: 1 } })
    app.clock.advance(2 * 3_600_000)
    expect((await app.request('POST', '/v1/invitations/accept', { token: user.token, body: { token: expired.body.token } })).status).toBe(404)
    const revoked = await app.request('POST', `/v1/subjects/${a.subjectId}/invitations`, { token: a.owner.token, body: {} })
    expect((await app.request('DELETE', `/v1/subjects/${a.subjectId}/invitations/${revoked.body.invitation.id}`, { token: a.owner.token })).status).toBe(204)
    expect((await app.request('POST', '/v1/invitations/accept', { token: user.token, body: { token: revoked.body.token } })).status).toBe(404)
    const leave = await app.request('DELETE', `/v1/subjects/${a.subjectId}/members/${a.owner.accountId}`, { token: a.owner.token })
    expect(leave.status).toBe(409)
    expect(leave.body.error.code).toBe('last_owner')
  })

  it('rejects malformed identifiers before touching the database', async () => {
    const res = await app.request('GET', '/v1/subjects/not-a-uuid', { token: a.owner.token })
    expect(res.status).toBe(400)
  })
})
