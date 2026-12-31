import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sweepAvailability } from '../../src/modules/devices/availability.js'
import type { BusMessage } from '../../src/lib/bus.js'
import { createSubject, createTestApp, monitoredSubject, registerDevice, registerUser, type TestApp } from '../support/app.js'

let app: TestApp
beforeAll(async () => (app = await createTestApp()))
afterAll(async () => app.close())

const status = (token: string, subjectId: string) => app.request('GET', `/v1/subjects/${subjectId}/status`, { token })
const staleMs = () => app.deps.config.DEVICE_HEARTBEAT_SECONDS * app.deps.config.DEVICE_MISSED_HEARTBEATS * 1000

describe('device availability', () => {
  it('reports NEVER_CONNECTED, then ONLINE after the first heartbeat', async () => {
    const owner = await registerUser(app)
    const { subjectId } = await createSubject(app, owner.token)
    const device = await registerDevice(app, owner.token, subjectId)
    let s = await status(owner.token, subjectId)
    expect(s.body.devices[0].availability).toBe('NEVER_CONNECTED')
    expect(s.body.overall).toBe('UNAVAILABLE')
    const hb = await app.request('POST', '/v1/device/heartbeat', { token: device.credential, body: { tracking: 'IDLE', softwareVersion: 'web-0.4.0' } })
    expect(hb.status).toBe(200)
    expect(hb.body).toMatchObject({ heartbeatIntervalSeconds: 15, staleAfterSeconds: 45, consent: { active: true }, activeSessionId: null })
    s = await status(owner.token, subjectId)
    expect(s.body.devices[0]).toMatchObject({ availability: 'ONLINE', trackingState: 'IDLE' })
    expect(s.body.overall).toBe('NOT_OBSERVING')
  })

  it('a silent device is reported UNAVAILABLE immediately on read, even before the sweeper runs', async () => {
    const m = await monitoredSubject(app)
    expect((await status(m.owner.token, m.subjectId)).body.overall).toBe('OBSERVING')
    app.clock.advance(staleMs() + 1000)
    const s = await status(m.owner.token, m.subjectId)
    expect(s.body.overall).toBe('UNAVAILABLE')
    expect(s.body.explanation).toMatch(/unknown, not safe/)
    expect(s.body.devices[0].trackingState).toBeNull()
    expect(s.body.devices[0].activeSession).not.toBeNull()
  })

  it('the sweeper records the transition once and publishes it; a heartbeat restores availability', async () => {
    const m = await monitoredSubject(app)
    const messages: BusMessage[] = []
    const unsubscribe = app.deps.bus.subscribe((msg) => messages.push(msg))
    app.clock.advance(staleMs() + 1000)
    const swept = await sweepAvailability(app.deps)
    expect(swept.map((s) => s.deviceId)).toContain(m.device.deviceId)
    expect((await sweepAvailability(app.deps)).map((s) => s.deviceId)).not.toContain(m.device.deviceId)
    await new Promise((r) => setTimeout(r, 10))
    expect(messages).toContainEqual(
      expect.objectContaining({ kind: 'subject', subjectId: m.subjectId, type: 'device.availability', payload: expect.objectContaining({ availability: 'UNAVAILABLE' }) }),
    )
    app.clock.advance(1000)
    await app.request('POST', '/v1/device/heartbeat', { token: m.device.credential, body: { tracking: 'OBSERVED' } })
    unsubscribe()
    const history = await app.request('GET', `/v1/devices/${m.device.deviceId}/status-history`, { token: m.owner.token })
    expect(history.body.changes.map((c: { reason: string }) => c.reason)).toEqual(['heartbeat_resumed', 'heartbeat_timeout', 'first_heartbeat'])
    expect((await status(m.owner.token, m.subjectId)).body.overall).toBe('OBSERVING')
  })

  it('concurrent sweeps on several instances record a transition once', async () => {
    const m = await monitoredSubject(app)
    app.clock.advance(staleMs() + 1000)
    const results = await Promise.all(Array.from({ length: 5 }, () => sweepAvailability(app.deps)))
    const hits = results.flat().filter((r) => r.deviceId === m.device.deviceId)
    expect(hits).toHaveLength(1)
    expect(await app.deps.db.deviceStatusChange.count({ where: { deviceId: m.device.deviceId, reason: 'heartbeat_timeout' } })).toBe(1)
  })

  it('revoking a device rejects its credential and ends its session', async () => {
    const m = await monitoredSubject(app)
    expect((await app.request('DELETE', `/v1/devices/${m.device.deviceId}`, { token: m.owner.token })).status).toBe(204)
    expect((await app.request('POST', '/v1/device/heartbeat', { token: m.device.credential, body: { tracking: 'OBSERVED' } })).status).toBe(401)
    const session = await app.deps.db.monitoringSession.findUniqueOrThrow({ where: { id: m.sessionId } })
    expect(session.endReason).toBe('DEVICE_REVOKED')
    const s = await status(m.owner.token, m.subjectId)
    expect(s.body.devices[0].availability).toBe('REVOKED')
    expect(s.body.overall).toBe('NO_DEVICES')
  })

  it('rotating a credential invalidates the old one', async () => {
    const m = await monitoredSubject(app)
    const rotated = await app.request('POST', `/v1/devices/${m.device.deviceId}/credential`, { token: m.owner.token })
    expect((await app.request('GET', '/v1/device/me', { token: m.device.credential })).status).toBe(401)
    expect((await app.request('GET', '/v1/device/me', { token: rotated.body.credential })).status).toBe(200)
  })

  it('reports NO_CONSENT when consent is withdrawn even if devices are online', async () => {
    const m = await monitoredSubject(app)
    await app.request('POST', `/v1/subjects/${m.subjectId}/consents/${m.consentId}/withdraw`, { token: m.owner.token, body: {} })
    expect((await status(m.owner.token, m.subjectId)).body.overall).toBe('NO_CONSENT')
  })
})
