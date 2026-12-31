import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { purgeExpired } from '../../src/modules/privacy/service.js'
import { createTestApp, monitoredSubject, PASSWORD, registerUser, type TestApp } from '../support/app.js'
import { batch, behaviorEvent, prediction, windowObservation } from '../support/payloads.js'

let app: TestApp
beforeAll(async () => (app = await createTestApp()))
afterAll(async () => app.close())

async function populated() {
  const m = await monitoredSubject(app)
  app.clock.advance(5 * 60_000)
  const t = (s: number) => new Date(app.clock.now().getTime() - s * 1000)
  const res = await app.request('POST', '/v1/device/ingest', {
    token: m.device.credential,
    body: batch(m.sessionId, {
      observations: [windowObservation(t(200)), windowObservation(t(10))],
      predictions: [prediction(t(10))],
      events: [behaviorEvent(t(10))],
    }),
  })
  await app.request('POST', `/v1/events/${res.body.events[0].id}/reviews`, { token: m.owner.token, body: { label: 'OBSERVED' } })
  return m
}

async function rowsFor(subjectId: string) {
  const db = app.deps.db
  const session = { session: { subjectId } }
  return {
    subjects: await db.subject.count({ where: { id: subjectId } }),
    sessions: await db.monitoringSession.count({ where: { subjectId } }),
    observations: await db.observation.count({ where: session }),
    predictions: await db.modelPrediction.count({ where: session }),
    events: await db.behavioralEvent.count({ where: session }),
    reviews: await db.eventReview.count({ where: { event: session } }),
    devices: await db.device.count({ where: { subjectId } }),
    consents: await db.consentRecord.count({ where: { subjectId } }),
    memberships: await db.subjectMembership.count({ where: { subjectId } }),
  }
}

describe('user-controlled deletion', () => {
  it('deleting a subject removes every derived record but keeps the audit trail', async () => {
    const m = await populated()
    expect((await rowsFor(m.subjectId)).observations).toBe(2)
    expect((await app.request('DELETE', `/v1/subjects/${m.subjectId}`, { token: m.owner.token })).status).toBe(204)
    expect(Object.values(await rowsFor(m.subjectId)).every((n) => n === 0)).toBe(true)
    expect(await app.deps.db.auditLog.count({ where: { subjectId: m.subjectId, action: 'subject.deleted' } })).toBe(1)
    expect((await app.request('POST', '/v1/device/heartbeat', { token: m.device.credential, body: { tracking: 'OBSERVED' } })).status).toBe(401)
  })

  it('deletes selected kinds before a cutoff', async () => {
    const m = await populated()
    const cutoff = new Date(app.clock.now().getTime() - 100_000).toISOString()
    const res = await app.request('POST', `/v1/subjects/${m.subjectId}/data-deletions`, { token: m.owner.token, body: { kinds: ['observations'], before: cutoff } })
    expect(res.body.deleted).toMatchObject({ observations: 1, events: 0 })
    const rows = await rowsFor(m.subjectId)
    expect(rows).toMatchObject({ observations: 1, predictions: 1, events: 1 })
  })

  it('withdrawing consent with deleteData removes derived data and ends monitoring', async () => {
    const m = await populated()
    const res = await app.request('POST', `/v1/subjects/${m.subjectId}/consents/${m.consentId}/withdraw`, { token: m.owner.token, body: { deleteData: true } })
    expect(res.status).toBe(200)
    expect(res.body.deleted).toMatchObject({ observations: 2, predictions: 1, events: 1, sessions: 1 })
    const rows = await rowsFor(m.subjectId)
    expect(rows).toMatchObject({ observations: 0, predictions: 0, events: 0, sessions: 0, consents: 1, devices: 1 })
    const history = await app.request('GET', `/v1/subjects/${m.subjectId}/consents`, { token: m.owner.token })
    expect(history.body.consents[0]).toMatchObject({ active: false })
  })

  it('account deletion removes solely-owned subjects and leaves shared subjects to their other owner', async () => {
    const m = await populated()
    const shared = await populated()
    const coOwner = await registerUser(app, 'Co-owner')
    // Invitations cannot grant OWNER (ALLOW_OWNER_INVITATIONS off): join as caregiver, then promote.
    const inv = await app.request('POST', `/v1/subjects/${shared.subjectId}/invitations`, { token: shared.owner.token, body: { role: 'CAREGIVER' } })
    await app.request('POST', '/v1/invitations/accept', { token: coOwner.token, body: { token: inv.body.token } })
    await app.request('PATCH', `/v1/subjects/${shared.subjectId}/members/${coOwner.accountId}`, { token: shared.owner.token, body: { role: 'OWNER' } })
    // The first owner also joins the shared subject, then deletes their account.
    const inv2 = await app.request('POST', `/v1/subjects/${shared.subjectId}/invitations`, { token: shared.owner.token, body: { role: 'CAREGIVER' } })
    await app.request('POST', '/v1/invitations/accept', { token: m.owner.token, body: { token: inv2.body.token } })

    expect((await app.request('DELETE', '/v1/me', { token: m.owner.token, body: { password: 'wrong password' } })).status).toBe(401)
    const del = await app.request('DELETE', '/v1/me', { token: m.owner.token, body: { password: PASSWORD } })
    expect(del.body).toEqual({ deletedSubjects: 1 })
    expect((await rowsFor(m.subjectId)).subjects).toBe(0)
    expect((await rowsFor(shared.subjectId)).observations).toBe(2)
    expect((await app.request('GET', '/v1/me', { token: m.owner.token })).status).toBe(401)
    expect(await app.deps.db.account.count({ where: { id: m.owner.accountId } })).toBe(0)
    // Reviews by the deleted account remain but are de-attributed.
    expect(await app.deps.db.eventReview.count({ where: { reviewerId: m.owner.accountId } })).toBe(0)
  })
})

describe('retention', () => {
  it('purges derived data older than each subject’s retention period', async () => {
    const short = await populated()
    const long = await populated()
    await app.request('PATCH', `/v1/subjects/${short.subjectId}`, { token: short.owner.token, body: { retentionDays: 1 } })
    await app.request('PATCH', `/v1/subjects/${long.subjectId}`, { token: long.owner.token, body: { retentionDays: 30 } })
    await app.request('POST', `/v1/device/sessions/${short.sessionId}/end`, { token: short.device.credential, body: {} })
    app.clock.advance(2 * 86_400_000)
    const result = await purgeExpired(app.deps)
    expect(result.observations).toBeGreaterThanOrEqual(2)
    expect(await rowsFor(short.subjectId)).toMatchObject({ observations: 0, predictions: 0, events: 0, reviews: 0, sessions: 0, subjects: 1 })
    expect(await rowsFor(long.subjectId)).toMatchObject({ observations: 2, predictions: 1, events: 1 })
  })

  it('rejects retention outside 1–365 days', async () => {
    const m = await monitoredSubject(app)
    expect((await app.request('PATCH', `/v1/subjects/${m.subjectId}`, { token: m.owner.token, body: { retentionDays: 0 } })).status).toBe(400)
    expect((await app.request('PATCH', `/v1/subjects/${m.subjectId}`, { token: m.owner.token, body: { retentionDays: 400 } })).status).toBe(400)
  })
})
