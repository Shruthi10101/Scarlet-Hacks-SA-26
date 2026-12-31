import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import pg from 'pg'
import { createTestApp, registerUser, type TestApp } from '../support/app.js'
import { createDb } from '../../src/lib/db.js'

let app: TestApp
beforeAll(async () => (app = await createTestApp()))
afterAll(async () => app.close())

describe('database integrity', () => {
  it('stores true instants even when the server default time zone is not UTC', async () => {
    // Simulate a server configured for local time: change the database default.
    const url = new URL(app.deps.config.DATABASE_URL)
    const admin = new pg.Client({ connectionString: url.toString() })
    await admin.connect()
    const dbName = url.pathname.slice(1)
    await admin.query(`ALTER DATABASE "${dbName}" SET timezone TO 'America/Chicago'`)
    try {
      const db = createDb(app.deps.config.DATABASE_URL, 1)
      const instant = new Date('2026-12-23T21:45:15.810Z')
      const rows = await db.$queryRaw<{ param: Date; literal: Date; tz: string }[]>`
        SELECT ${instant}::timestamptz AS param, '2026-12-23T21:45:15.810Z'::timestamptz AS literal, current_setting('TimeZone') AS tz`
      expect(rows[0]!.tz).toBe('UTC')
      expect(rows[0]!.param.toISOString()).toBe(instant.toISOString())
      expect(rows[0]!.literal.toISOString()).toBe(instant.toISOString())
      await db.$disconnect()
    } finally {
      await admin.query(`ALTER DATABASE "${dbName}" RESET timezone`)
      await admin.end()
    }
  })

  it('enforces CHECK constraints that mirror the contract (defence in depth)', async () => {
    const { db } = app.deps
    await expect(db.$executeRaw`UPDATE "subjects" SET "retention_days" = 0 WHERE false OR "retention_days" < 0`).resolves.toBe(0)
    const owner = await registerUser(app)
    const subject = await app.request('POST', '/v1/subjects', { token: owner.token, body: { displayName: 'X' } })
    await expect(db.$executeRaw`UPDATE "subjects" SET "retention_days" = 0 WHERE "id" = ${subject.body.id}::uuid`).rejects.toThrow()
    await expect(db.consentRecord.create({ data: { subjectId: subject.body.id, basis: 'SELF', policyVersion: 'v', scopes: [] } })).rejects.toThrow()
  })

  it('allows only one active consent per subject at the database level', async () => {
    const owner = await registerUser(app)
    const subject = await app.request('POST', '/v1/subjects', { token: owner.token, body: { displayName: 'Y' } })
    const body = { basis: 'SELF', policyVersion: 'v1', scopes: ['derived_observations'], attestation: true }
    const results = await Promise.all(Array.from({ length: 4 }, () => app.request('POST', `/v1/subjects/${subject.body.id}/consents`, { token: owner.token, body })))
    expect(results.filter((r) => r.status === 201)).toHaveLength(1)
    expect(results.filter((r) => r.status === 409).every((r) => r.body.error.code === 'consent_active')).toBe(true)
  })

  it('records migration state for readiness checks', async () => {
    const ready = await app.request('GET', '/health/ready')
    expect(ready.status).toBe(200)
    expect(ready.body).toMatchObject({ status: 'ready', database: 'ok' })
    expect(ready.body.migrations).toBeGreaterThanOrEqual(1)
    expect((await app.request('GET', '/health/live')).body.status).toBe('ok')
  })
})
