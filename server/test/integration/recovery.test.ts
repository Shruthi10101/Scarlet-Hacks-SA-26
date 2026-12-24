import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, type Db } from '../../src/lib/db.js'
import { createTestApp, monitoredSubject, testConfig, type TestApp } from '../support/app.js'
import { batch, behaviorEvent, windowObservation } from '../support/payloads.js'
import { buildApp } from '../../src/app/build.js'

/** A database client whose batch-result update fails a set number of times. */
function flakyDb(url: string, failures: { remaining: number }): Db {
  const base = createDb(url, 5)
  return base.$extends({
    query: {
      ingestBatch: {
        async update({ args, query }) {
          if (failures.remaining > 0) {
            failures.remaining--
            throw new Error('simulated connection loss during commit')
          }
          return query(args)
        },
      },
    },
  }) as unknown as Db
}

let app: TestApp
const failures = { remaining: 0 }
beforeAll(async () => {
  app = await createTestApp({}, { db: flakyDb(testConfig().DATABASE_URL, failures) })
})
afterAll(async () => {
  await app.close()
  await app.deps.db.$disconnect()
})

describe('error recovery', () => {
  it('a failure inside the ingest transaction persists nothing and the same batch can be retried', async () => {
    const m = await monitoredSubject(app)
    const t = new Date(app.clock.now().getTime() - 1000)
    const body = batch(m.sessionId, { observations: [windowObservation(t), windowObservation(t)], events: [behaviorEvent(t)] })
    failures.remaining = 1
    const failed = await app.request('POST', '/v1/device/ingest', { token: m.device.credential, body })
    expect(failed.status).toBe(500)
    expect(failed.body.error.code).toBe('internal_error')
    expect(JSON.stringify(failed.body)).not.toContain('simulated')
    expect(await app.deps.db.observation.count({ where: { sessionId: m.sessionId } })).toBe(0)
    expect(await app.deps.db.behavioralEvent.count({ where: { sessionId: m.sessionId } })).toBe(0)
    expect(await app.deps.db.ingestBatch.count({ where: { sessionId: m.sessionId } })).toBe(0)

    const retried = await app.request('POST', '/v1/device/ingest', { token: m.device.credential, body })
    expect(retried.status).toBe(200)
    expect(retried.body.replayed).toBe(false)
    expect(retried.body.counts.observations.accepted).toBe(2)
    expect(await app.deps.db.observation.count({ where: { sessionId: m.sessionId } })).toBe(2)
  })

  it('a device that was offline uploads its buffer after reconnecting', async () => {
    const m = await monitoredSubject(app)
    const buffered = Array.from({ length: 10 }, (_, i) => windowObservation(new Date(app.clock.now().getTime() + (i + 1) * 30_000)))
    app.clock.advance(10 * 60_000)
    const status = await app.request('GET', `/v1/subjects/${m.subjectId}/status`, { token: m.owner.token })
    expect(status.body.overall).toBe('UNAVAILABLE')
    await app.request('POST', '/v1/device/heartbeat', { token: m.device.credential, body: { tracking: 'OBSERVED' } })
    const res = await app.request('POST', '/v1/device/ingest', { token: m.device.credential, body: batch(m.sessionId, { observations: buffered.reverse() }) })
    expect(res.body.counts.observations.accepted).toBe(10)
    expect(res.body.outOfOrder).toBe(9)
  })
})

describe('dependency failures', () => {
  it('readiness reports 503 when the database is unreachable while liveness stays up', async () => {
    const broken = await buildApp({
      config: testConfig({ DATABASE_URL: 'postgresql://nobody:nothing@127.0.0.1:1/none' }),
      backgroundJobs: false,
      logger: false,
    })
    try {
      const ready = await broken.server.inject({ method: 'GET', url: '/health/ready' })
      expect(ready.statusCode).toBe(503)
      expect(JSON.parse(ready.body)).toEqual({ status: 'unavailable', database: 'unreachable', realtimeBus: 'ok' })
      expect((await broken.server.inject({ method: 'GET', url: '/health/live' })).statusCode).toBe(200)
      const api = await broken.server.inject({ method: 'POST', url: '/v1/auth/login', payload: { email: 'a@b.test', password: 'x' } })
      expect(api.statusCode).toBe(500)
      expect(JSON.parse(api.body).error.code).toBe('internal_error')
    } finally {
      await broken.close()
    }
  })

  it('refuses to start with invalid configuration', () => {
    expect(() => testConfig({ DEVICE_MISSED_HEARTBEATS: '1' })).toThrow(/DEVICE_MISSED_HEARTBEATS/)
  })
})
