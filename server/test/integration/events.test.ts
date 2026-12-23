import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp, monitoredSubject, type TestApp } from '../support/app.js'
import { batch, behaviorEvent } from '../support/payloads.js'

let app: TestApp
beforeAll(async () => (app = await createTestApp()))
afterAll(async () => app.close())

async function withEvents(count: number) {
  const m = await monitoredSubject(app)
  app.clock.advance(10 * 60_000)
  const events = Array.from({ length: count }, (_, i) => behaviorEvent(new Date(app.clock.now().getTime() - (i + 1) * 1000)))
  const res = await app.request('POST', '/v1/device/ingest', { token: m.device.credential, body: batch(m.sessionId, { events }) })
  return { ...m, ids: res.body.events.map((e: { id: string }) => e.id) as string[] }
}

describe('event review workflow', () => {
  it('acknowledge → review → resolve, with history and audit', async () => {
    const m = await withEvents(1)
    const id = m.ids[0]!
    const ack = await app.request('POST', `/v1/events/${id}/acknowledge`, { token: m.owner.token })
    expect(ack.body).toMatchObject({ status: 'ACKNOWLEDGED', acknowledgedById: m.owner.accountId })
    expect((await app.request('POST', `/v1/events/${id}/acknowledge`, { token: m.owner.token })).body.status).toBe('ACKNOWLEDGED')
    const review = await app.request('POST', `/v1/events/${id}/reviews`, { token: m.owner.token, body: { label: 'UNCERTAIN', note: 'Camera view was partly blocked' } })
    expect(review.status).toBe(201)
    const resolved = await app.request('POST', `/v1/events/${id}/resolve`, { token: m.owner.token, body: { label: 'DISMISSED', note: 'Sitting quietly reading' } })
    expect(resolved.body).toMatchObject({ status: 'RESOLVED', resolutionNote: 'Sitting quietly reading', latestReview: { label: 'DISMISSED' } })
    const detail = await app.request('GET', `/v1/events/${id}`, { token: m.owner.token })
    expect(detail.body.reviews.map((r: { label: string }) => r.label)).toEqual(['DISMISSED', 'UNCERTAIN'])
    expect(detail.body.scoreKind).toBe('ROBUST_DEVIATION')
    expect(detail.body.detector).toEqual({ kind: 'RULE', id: 'behavior', version: 'behavior-1' })
    // Resolved events cannot regress.
    const reack = await app.request('POST', `/v1/events/${id}/acknowledge`, { token: m.owner.token })
    expect(reack.status).toBe(409)
    const audit = await app.request('GET', `/v1/subjects/${m.subjectId}/audit`, { token: m.owner.token })
    const actions = audit.body.entries.map((e: { action: string }) => e.action)
    expect(actions).toEqual(expect.arrayContaining(['event.acknowledged', 'event.reviewed', 'event.resolved']))
    expect(JSON.stringify(audit.body)).not.toContain('Sitting quietly reading')
  })

  it('concurrent acknowledge and resolve converge on RESOLVED with a single resolution', async () => {
    const m = await withEvents(1)
    const id = m.ids[0]!
    const ops = await Promise.all([
      ...Array.from({ length: 4 }, () => app.request('POST', `/v1/events/${id}/acknowledge`, { token: m.owner.token })),
      ...Array.from({ length: 4 }, () => app.request('POST', `/v1/events/${id}/resolve`, { token: m.owner.token, body: { label: 'OBSERVED' } })),
    ])
    expect(ops.every((r) => r.status === 200 || r.status === 409)).toBe(true)
    const final = await app.deps.db.behavioralEvent.findUniqueOrThrow({ where: { id }, include: { reviews: true } })
    expect(final.status).toBe('RESOLVED')
    expect(final.reviews).toHaveLength(1)
    expect(await app.deps.db.auditLog.count({ where: { targetId: id, action: 'event.resolved' } })).toBe(1)
  })

  it('filters by status and paginates with a stable cursor', async () => {
    const m = await withEvents(7)
    await app.request('POST', `/v1/events/${m.ids[0]}/resolve`, { token: m.owner.token, body: {} })
    const open = await app.request('GET', `/v1/subjects/${m.subjectId}/events?status=OPEN&status=ACKNOWLEDGED`, { token: m.owner.token })
    expect(open.body.events).toHaveLength(6)
    const seen: string[] = []
    let cursor: string | null = null
    do {
      const page: { body: { events: { id: string }[]; nextCursor: string | null } } = await app.request(
        'GET',
        `/v1/subjects/${m.subjectId}/events?limit=3${cursor ? `&cursor=${cursor}` : ''}`,
        { token: m.owner.token },
      )
      seen.push(...page.body.events.map((e) => e.id))
      cursor = page.body.nextCursor
    } while (cursor)
    expect(seen).toHaveLength(7)
    expect(new Set(seen).size).toBe(7)
    expect((await app.request('GET', `/v1/subjects/${m.subjectId}/events?cursor=garbage`, { token: m.owner.token })).status).toBe(400)
  })

  it('validates review input', async () => {
    const m = await withEvents(1)
    expect((await app.request('POST', `/v1/events/${m.ids[0]}/reviews`, { token: m.owner.token, body: { label: 'FALL_CONFIRMED' } })).status).toBe(400)
    expect((await app.request('POST', `/v1/events/${m.ids[0]}/reviews`, { token: m.owner.token, body: { label: 'OBSERVED', note: 'x'.repeat(1001) } })).status).toBe(400)
  })
})
