import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp, monitoredSubject, registerDevice, startSession, type TestApp } from '../support/app.js'
import { batch, behaviorEvent, prediction, windowObservation } from '../support/payloads.js'

let app: TestApp
beforeAll(async () => (app = await createTestApp()))
afterAll(async () => app.close())

const ingest = (credential: string, body: unknown) => app.request('POST', '/v1/device/ingest', { token: credential, body })
const ago = (ms: number) => new Date(app.clock.now().getTime() - ms)

/** Shifts every ISO timestamp in a fixture so it falls inside the current session. */
function rebase(value: unknown, offsetMs: number): unknown {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value)) return new Date(new Date(value).getTime() + offsetMs).toISOString()
  if (Array.isArray(value)) return value.map((v) => rebase(v, offsetMs))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, rebase(v, offsetMs)]))
  return value
}

describe('persistence of the three record kinds', () => {
  it('stores observations, predictions and events from the synthetic fixtures with links intact', async () => {
    const m = await monitoredSubject(app)
    const fixtureNow = new Date('2026-12-01T10:05:00.000Z').getTime()
    const offset = app.clock.now().getTime() + 1000 - fixtureNow
    for (const name of ['model-prediction-batch.json', 'phase2-window-batch.json']) {
      const fixture = JSON.parse(readFileSync(new URL(`../fixtures/contract/${name}`, import.meta.url), 'utf8'))
      // Fixture windows begin before this session; start the session earlier.
      await app.deps.db.monitoringSession.update({ where: { id: m.sessionId }, data: { startedAt: new Date(app.clock.now().getTime() - 10 * 60_000) } })
      await app.deps.db.consentRecord.update({ where: { id: m.consentId }, data: { grantedAt: new Date(app.clock.now().getTime() - 10 * 60_000) } })
      const payload = { ...(rebase(fixture.payload, offset) as object), sessionId: m.sessionId }
      const res = await ingest(m.device.credential, payload)
      expect(res.status, JSON.stringify(res.body)).toBe(200)
      expect(res.body.rejected).toEqual([])
    }
    const obs = await app.deps.db.observation.findMany({ where: { sessionId: m.sessionId }, orderBy: { endedAt: 'asc' } })
    expect(obs).toHaveLength(3)
    expect(obs.find((o) => o.clientObservationId === 'obs-0001')!.features).toMatchObject({ movement: 0.183, orientationSeconds: { upright: 26.4 } })
    const preds = await app.deps.db.modelPrediction.findMany({ where: { sessionId: m.sessionId } })
    expect(preds.map((p) => p.scoreKind).sort()).toEqual(['CALIBRATED_PROBABILITY', 'NONE', 'UNCALIBRATED_SCORE'])
    const linked = await app.deps.db.behavioralEvent.findFirstOrThrow({ where: { sessionId: m.sessionId, clientEventId: 'evt-model-0001' } })
    expect(linked.predictionId).toBe(preds.find((p) => p.clientPredictionId === 'pred-0001')!.id)
    expect(linked.detectorKind).toBe('MODEL')
    const fall = await app.deps.db.behavioralEvent.findFirstOrThrow({ where: { sessionId: m.sessionId, eventType: 'transition.possible_fall', detectorKind: 'RULE' } })
    expect(fall.score).toBeNull()
    expect(fall.evidence).toMatchObject({ horizontalDurationMs: 760 })

    const api = await app.request('GET', `/v1/subjects/${m.subjectId}/predictions`, { token: m.owner.token })
    expect(api.body.origin).toBe('REAL')
    expect(api.body.predictions[0]).toHaveProperty('scoreKind')
  })
})

describe('idempotency and duplicates', () => {
  it('replays an identical batch without inserting anything', async () => {
    const m = await monitoredSubject(app)
    const body = batch(m.sessionId, { observations: [windowObservation(ago(1000))], events: [behaviorEvent(ago(1000))] })
    const first = await ingest(m.device.credential, body)
    const second = await ingest(m.device.credential, body)
    expect(first.body.replayed).toBe(false)
    expect(second.status).toBe(200)
    expect(second.body.replayed).toBe(true)
    expect(second.body.counts).toEqual(first.body.counts)
    expect(await app.deps.db.observation.count({ where: { sessionId: m.sessionId } })).toBe(1)
    expect(await app.deps.db.behavioralEvent.count({ where: { sessionId: m.sessionId } })).toBe(1)
  })

  it('rejects a reused batchId with different content', async () => {
    const m = await monitoredSubject(app)
    const id = randomUUID()
    await ingest(m.device.credential, batch(m.sessionId, { observations: [windowObservation(ago(1000))] }, id))
    const res = await ingest(m.device.credential, batch(m.sessionId, { observations: [windowObservation(ago(1000))] }, id))
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('batch_id_reused')
  })

  it('suppresses duplicate records across batches and within one batch', async () => {
    const m = await monitoredSubject(app)
    const o = windowObservation(ago(2000))
    const e = behaviorEvent(ago(2000))
    await ingest(m.device.credential, batch(m.sessionId, { observations: [o], events: [e] }))
    const res = await ingest(m.device.credential, batch(m.sessionId, { observations: [o, o, windowObservation(ago(1000))], events: [e] }))
    expect(res.body.counts.observations).toEqual({ accepted: 1, duplicate: 2, rejected: 0 })
    expect(res.body.counts.events).toEqual({ accepted: 0, duplicate: 1, rejected: 0 })
    expect(res.body.events[0]).toMatchObject({ eventId: e.eventId, status: 'duplicate' })
    expect(await app.deps.db.observation.count({ where: { sessionId: m.sessionId } })).toBe(2)
  })
})

describe('timestamps and ordering', () => {
  it('accepts out-of-order windows, counts them and lists by window time', async () => {
    const m = await monitoredSubject(app)
    app.clock.advance(5 * 60_000)
    const late = windowObservation(ago(1000))
    const early = windowObservation(ago(120_000))
    const middle = windowObservation(ago(60_000))
    const r1 = await ingest(m.device.credential, batch(m.sessionId, { observations: [late] }))
    expect(r1.body.outOfOrder).toBe(0)
    const r2 = await ingest(m.device.credential, batch(m.sessionId, { observations: [early, middle] }))
    expect(r2.body.outOfOrder).toBe(2)
    const list = await app.request('GET', `/v1/subjects/${m.subjectId}/observations`, { token: m.owner.token })
    expect(list.body.observations.map((o: { clientObservationId: string }) => o.clientObservationId)).toEqual([late.observationId, middle.observationId, early.observationId])
    const session = await app.deps.db.monitoringSession.findUniqueOrThrow({ where: { id: m.sessionId } })
    expect(session.lastObservationAt!.toISOString()).toBe(late.endedAt)
  })

  it('rejects future, stale and pre-session records individually', async () => {
    const m = await monitoredSubject(app)
    app.clock.advance(60_000)
    const ok = windowObservation(ago(1000))
    const future = windowObservation(new Date(app.clock.now().getTime() + 10 * 60_000))
    const beforeSession = windowObservation(ago(30 * 60_000))
    const res = await ingest(m.device.credential, batch(m.sessionId, { observations: [ok, future, beforeSession] }))
    expect(res.status).toBe(200)
    expect(res.body.counts.observations).toEqual({ accepted: 1, duplicate: 0, rejected: 2 })
    expect(res.body.rejected).toEqual(
      expect.arrayContaining([
        { kind: 'observations', id: future.observationId, reason: 'future_timestamp' },
        { kind: 'observations', id: beforeSession.observationId, reason: 'before_session_or_consent' },
      ]),
    )
    // Stale: older than MAX_OBSERVATION_AGE_HOURS when finally uploaded.
    const buffered = windowObservation(ago(1000))
    app.clock.advance((app.deps.config.MAX_OBSERVATION_AGE_HOURS + 1) * 3_600_000)
    const stale = await ingest(m.device.credential, batch(m.sessionId, { observations: [buffered] }))
    expect(stale.body.rejected[0].reason).toBe('stale')
  })

  it('accepts buffered records after a normal session end but not after it', async () => {
    const m = await monitoredSubject(app)
    app.clock.advance(60_000)
    const during = windowObservation(ago(1000))
    await app.request('POST', `/v1/device/sessions/${m.sessionId}/end`, { token: m.device.credential, body: {} })
    app.clock.advance(10 * 60_000)
    const after = windowObservation(ago(1000))
    const res = await ingest(m.device.credential, batch(m.sessionId, { observations: [during, after] }))
    expect(res.body.counts.observations).toEqual({ accepted: 1, duplicate: 0, rejected: 1 })
    expect(res.body.rejected[0]).toMatchObject({ id: after.observationId, reason: 'after_session_end' })
  })
})

describe('consent enforcement', () => {
  it('rejects record kinds outside the consented scopes', async () => {
    const m = await monitoredSubject(app, { scopes: ['derived_observations'] })
    const res = await ingest(m.device.credential, batch(m.sessionId, { observations: [windowObservation(ago(1000))], predictions: [prediction(ago(1000))], events: [behaviorEvent(ago(1000))] }))
    expect(res.body.counts.observations.accepted).toBe(1)
    expect(res.body.counts.predictions.rejected).toBe(1)
    expect(res.body.counts.events.rejected).toBe(1)
    expect(res.body.rejected.every((r: { kind: string; reason: string }) => r.kind === 'observations' || r.reason === 'scope_not_consented')).toBe(true)
  })

  it('refuses sessions without consent and all data after withdrawal', async () => {
    const m = await monitoredSubject(app)
    const withdraw = await app.request('POST', `/v1/subjects/${m.subjectId}/consents/${m.consentId}/withdraw`, { token: m.owner.token, body: {} })
    expect(withdraw.status).toBe(200)
    expect(withdraw.body.endedSessions).toBe(1)
    const res = await ingest(m.device.credential, batch(m.sessionId, { observations: [windowObservation(ago(1000))] }))
    expect(res.status).toBe(403)
    expect(res.body.error.code).toBe('consent_withdrawn')
    const start = await app.request('POST', '/v1/device/sessions', { token: m.device.credential, body: { clientSessionId: randomUUID(), sourceKind: 'camera' } })
    expect(start.status).toBe(403)
    expect(start.body.error.code).toBe('consent_required')
    const session = await app.deps.db.monitoringSession.findUniqueOrThrow({ where: { id: m.sessionId } })
    expect(session.endReason).toBe('CONSENT_WITHDRAWN')
  })
})

describe('contract violations', () => {
  it('rejects unsupported contract versions, raw landmarks and oversized batches', async () => {
    const m = await monitoredSubject(app)
    const v2 = await ingest(m.device.credential, { ...batch(m.sessionId, { observations: [windowObservation(ago(1000))] }), contractVersion: '2.0' })
    expect(v2.status).toBe(422)
    expect(v2.body.error.code).toBe('unsupported_contract_version')
    const landmarks = await ingest(m.device.credential, batch(m.sessionId, { observations: [{ ...windowObservation(ago(1000)), landmarks: [[0.1, 0.2]] }] }))
    expect(landmarks.status).toBe(400)
    expect(landmarks.body.error.code).toBe('validation_error')
    const small = await createTestApp({ INGEST_MAX_ITEMS: '3' })
    try {
      const s = await monitoredSubject(small)
      const big = await small.request('POST', '/v1/device/ingest', {
        token: s.device.credential,
        body: batch(s.sessionId, { observations: Array.from({ length: 4 }, (_, i) => windowObservation(new Date(small.clock.now().getTime() - 1000 * (i + 1)))) }),
      })
      expect(big.status).toBe(422)
      expect(big.body.error.code).toBe('batch_too_large')
    } finally {
      await small.close()
    }
    expect(await app.deps.db.observation.count({ where: { sessionId: m.sessionId } })).toBe(0)
  })
})

describe('concurrent ingestion', () => {
  it('stores each record exactly once when overlapping batches race', async () => {
    const m = await monitoredSubject(app)
    app.clock.advance(10 * 60_000)
    const pool = Array.from({ length: 60 }, (_, i) => windowObservation(ago(1000 + i * 1000)))
    // 20 concurrent batches of 15 records drawn with heavy overlap from 60 ids.
    const batches = Array.from({ length: 20 }, (_, b) => batch(m.sessionId, { observations: Array.from({ length: 15 }, (_, j) => pool[(b * 7 + j) % 60]) }))
    const results = await Promise.all(batches.map((body) => ingest(m.device.credential, body)))
    expect(results.every((r) => r.status === 200)).toBe(true)
    const accepted = results.reduce((n, r) => n + r.body.counts.observations.accepted, 0)
    const duplicate = results.reduce((n, r) => n + r.body.counts.observations.duplicate, 0)
    const distinct = new Set(batches.flatMap((b) => b.observations!.map((o) => (o as { observationId: string }).observationId))).size
    expect(accepted).toBe(distinct)
    expect(accepted + duplicate).toBe(20 * 15)
    expect(await app.deps.db.observation.count({ where: { sessionId: m.sessionId } })).toBe(distinct)
  })

  it('processes a concurrently retried batchId once and replays it to the others', async () => {
    const m = await monitoredSubject(app)
    const body = batch(m.sessionId, { observations: Array.from({ length: 50 }, (_, i) => windowObservation(ago(1000 + i))) })
    const results = await Promise.all(Array.from({ length: 8 }, () => ingest(m.device.credential, body)))
    expect(results.map((r) => r.status)).toEqual(Array(8).fill(200))
    expect(results.filter((r) => !r.body.replayed)).toHaveLength(1)
    expect(results.every((r) => r.body.counts.observations.accepted === 50)).toBe(true)
    expect(await app.deps.db.ingestBatch.count({ where: { sessionId: m.sessionId } })).toBe(1)
    expect(await app.deps.db.observation.count({ where: { sessionId: m.sessionId } })).toBe(50)
  })

  it('handles concurrent session starts with the same clientSessionId', async () => {
    const m = await monitoredSubject(app)
    const clientSessionId = randomUUID()
    const results = await Promise.all(
      Array.from({ length: 5 }, () => app.request('POST', '/v1/device/sessions', { token: m.device.credential, body: { clientSessionId, sourceKind: 'file' } })),
    )
    expect(new Set(results.map((r) => r.body.id)).size).toBe(1)
    expect(await app.deps.db.monitoringSession.count({ where: { deviceId: m.device.deviceId, status: 'ACTIVE' } })).toBe(1)
  })
})

describe('sessions', () => {
  it('starting a new session supersedes the previous active one', async () => {
    const m = await monitoredSubject(app)
    const next = await startSession(app, m.device.credential)
    const previous = await app.deps.db.monitoringSession.findUniqueOrThrow({ where: { id: m.sessionId } })
    expect(previous.endReason).toBe('SUPERSEDED')
    expect(next).not.toBe(m.sessionId)
    const again = await app.request('POST', '/v1/device/sessions', { token: m.device.credential, body: { clientSessionId: previous.clientSessionId, sourceKind: 'camera' } })
    expect(again.status).toBe(409)
  })

  it('a caregiver can stop a session remotely and the device learns it from its heartbeat', async () => {
    const m = await monitoredSubject(app)
    const stop = await app.request('POST', `/v1/sessions/${m.sessionId}/end`, { token: m.owner.token })
    expect(stop.body.endReason).toBe('USER_STOPPED')
    const hb = await app.request('POST', '/v1/device/heartbeat', { token: m.device.credential, body: { tracking: 'OBSERVED' } })
    expect(hb.body.activeSessionId).toBeNull()
  })

  it('baseline snapshots are idempotent and require the baseline scope', async () => {
    const m = await monitoredSubject(app)
    const second = await registerDevice(app, m.owner.token, m.subjectId)
    const fixture = JSON.parse(readFileSync(new URL('../fixtures/contract/baseline-snapshot.json', import.meta.url), 'utf8')).payload
    const body = { ...fixture, snapshotId: randomUUID(), capturedAt: app.clock.now().toISOString() }
    const first = await app.request('POST', '/v1/device/baselines', { token: m.device.credential, body })
    expect(first.status).toBe(201)
    const dup = await app.request('POST', '/v1/device/baselines', { token: second.credential, body })
    expect(dup.status).toBe(200)
    expect(dup.body).toEqual({ id: first.body.id, duplicate: true })
    const list = await app.request('GET', `/v1/subjects/${m.subjectId}/baselines`, { token: m.owner.token })
    expect(list.body.baselines[0].statistics.movement).toEqual({ reference: 0.236, scale: 0.05 })

    const limited = await monitoredSubject(app, { scopes: ['derived_observations'] })
    const denied = await app.request('POST', '/v1/device/baselines', { token: limited.device.credential, body: { ...body, snapshotId: randomUUID() } })
    expect(denied.status).toBe(403)
  })
})
