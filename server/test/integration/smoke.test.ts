import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp, monitoredSubject, type TestApp } from '../support/app.js'
import { batch, windowObservation, behaviorEvent } from '../support/payloads.js'

let app: TestApp
beforeAll(async () => (app = await createTestApp()))
afterAll(async () => app.close())

describe('end-to-end smoke', () => {
  it('registers, consents, ingests and lists events', async () => {
    const m = await monitoredSubject(app)
    const now = app.clock.now()
    const res = await app.request('POST', '/v1/device/ingest', {
      token: m.device.credential,
      body: batch(m.sessionId, { observations: [windowObservation(now)], events: [behaviorEvent(now)] }),
    })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body.counts.observations.accepted).toBe(1)
    const events = await app.request('GET', `/v1/subjects/${m.subjectId}/events`, { token: m.owner.token })
    expect(events.status, JSON.stringify(events.body)).toBe(200)
    expect(events.body.events).toHaveLength(1)
    const status = await app.request('GET', `/v1/subjects/${m.subjectId}/status`, { token: m.owner.token })
    expect(status.body.overall).toBe('OBSERVING')
  })
})
