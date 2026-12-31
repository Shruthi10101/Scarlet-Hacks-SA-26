import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sweepAvailability } from '../../src/modules/devices/availability.js'
import { createTestApp, monitoredSubject, registerUser, type TestApp } from '../support/app.js'
import { batch, behaviorEvent, windowObservation } from '../support/payloads.js'
import { listen, open, sleep, ticket } from '../support/ws.js'

let app: TestApp
let base: string
beforeAll(async () => {
  app = await createTestApp({ REALTIME_MAX_CONNECTIONS_PER_ACCOUNT: '3', REALTIME_MAX_SUBSCRIPTIONS: '2' })
  base = await listen(app)
})
afterAll(async () => app.close())

const ingestEvent = (m: Awaited<ReturnType<typeof monitoredSubject>>) =>
  app.request('POST', '/v1/device/ingest', {
    token: m.device.credential,
    body: batch(m.sessionId, { observations: [windowObservation(new Date(app.clock.now().getTime() - 500))], events: [behaviorEvent(new Date(app.clock.now().getTime() - 500))] }),
  })

describe('websocket authentication', () => {
  it('rejects missing, forged, expired and reused tickets before upgrading', async () => {
    const m = await monitoredSubject(app)
    await expect(open(base, 'sct_forged_ticket_value')).rejects.toMatchObject({ status: 401 })
    const t = await ticket(app, m.owner.token)
    const client = await open(base, t)
    await client.waitFor((x) => x.type === 'hello')
    await expect(open(base, t)).rejects.toMatchObject({ status: 401 })
    client.close()
    const expired = await ticket(app, m.owner.token)
    app.clock.advance((app.deps.config.REALTIME_TICKET_SECONDS + 1) * 1000)
    await expect(open(base, expired)).rejects.toMatchObject({ status: 401 })
  })

  it('limits concurrent connections per account', async () => {
    const user = await registerUser(app)
    const clients = []
    for (let i = 0; i < 3; i++) clients.push(await open(base, await ticket(app, user.token)))
    await expect(open(base, await ticket(app, user.token))).rejects.toMatchObject({ status: 429 })
    clients[0]!.close()
    await clients[0]!.closed
    await sleep(20)
    const again = await open(base, await ticket(app, user.token))
    for (const c of [...clients.slice(1), again]) c.close()
  })
})

describe('subscriptions', () => {
  it('authorises each subscription and denies foreign subjects without revealing existence', async () => {
    const a = await monitoredSubject(app)
    const b = await monitoredSubject(app)
    const client = await open(base, await ticket(app, b.owner.token))
    client.send({ type: 'subscribe', subjectId: a.subjectId })
    const denied = await client.waitFor((x) => x.type === 'error')
    client.send({ type: 'subscribe', subjectId: randomUUID() })
    await sleep(50)
    const errors = client.messages.filter((x) => x.type === 'error')
    expect(errors).toHaveLength(2)
    expect(errors[0]).toEqual({ ...errors[1], subjectId: a.subjectId })
    expect(denied.code).toBe('subscription_denied')
    await ingestEvent(a)
    await sleep(50)
    expect(client.messages.some((x) => x.type === 'event.created')).toBe(false)
    client.close()
  })

  it('delivers a status snapshot, observations, events and review updates', async () => {
    const m = await monitoredSubject(app)
    const client = await open(base, await ticket(app, m.owner.token))
    client.send({ type: 'subscribe', subjectId: m.subjectId })
    await client.waitFor((x) => x.type === 'subscribed')
    const snapshot = await client.waitFor((x) => x.type === 'snapshot')
    expect(snapshot.status.overall).toBe('OBSERVING')
    const res = await ingestEvent(m)
    const created = await client.waitFor((x) => x.type === 'event.created')
    expect(created).toMatchObject({ subjectId: m.subjectId, topic: 'events', notify: true, payload: { id: res.body.events[0].id, scoreKind: 'robust_deviation' } })
    const obs = await client.waitFor((x) => x.type === 'observation.batch')
    expect(obs.payload.accepted).toBe(1)
    await app.request('POST', `/v1/events/${res.body.events[0].id}/acknowledge`, { token: m.owner.token })
    const review = await client.waitFor((x) => x.type === 'event.acknowledged')
    expect(review.payload).toMatchObject({ status: 'ACKNOWLEDGED' })
    client.close()
  })

  it('reports device unavailability as unknown state', async () => {
    const m = await monitoredSubject(app)
    const client = await open(base, await ticket(app, m.owner.token))
    client.send({ type: 'subscribe', subjectId: m.subjectId, topics: ['devices'] })
    await client.waitFor((x) => x.type === 'subscribed')
    app.clock.advance(app.deps.config.DEVICE_HEARTBEAT_SECONDS * app.deps.config.DEVICE_MISSED_HEARTBEATS * 1000 + 1000)
    await sweepAvailability(app.deps)
    const msg = await client.waitFor((x) => x.type === 'device.availability' && x.payload.deviceId === m.device.deviceId)
    expect(msg.payload.availability).toBe('UNAVAILABLE')
    expect(msg.payload.meaning).toMatch(/unknown, not safe/)
    expect(msg.notify).toBe(true)
    client.close()
  })

  it('respects topic filters and per-connection subscription limits', async () => {
    const m = await monitoredSubject(app)
    const s2 = await app.request('POST', '/v1/subjects', { token: m.owner.token, body: { displayName: 'Two' } })
    const s3 = await app.request('POST', '/v1/subjects', { token: m.owner.token, body: { displayName: 'Three' } })
    const client = await open(base, await ticket(app, m.owner.token))
    client.send({ type: 'subscribe', subjectId: m.subjectId, topics: ['reviews'] })
    client.send({ type: 'subscribe', subjectId: s2.body.id })
    client.send({ type: 'subscribe', subjectId: s3.body.id })
    const limit = await client.waitFor((x) => x.type === 'error')
    expect(limit.code).toBe('subscription_limit')
    await ingestEvent(m)
    await sleep(100)
    expect(client.messages.some((x) => x.type === 'event.created')).toBe(false)
    client.close()
  })

  it('revokes subscriptions when access is removed and closes sockets on logout', async () => {
    const m = await monitoredSubject(app)
    const caregiver = await registerUser(app)
    const inv = await app.request('POST', `/v1/subjects/${m.subjectId}/invitations`, { token: m.owner.token, body: { role: 'VIEWER' } })
    await app.request('POST', '/v1/invitations/accept', { token: caregiver.token, body: { token: inv.body.token } })
    const client = await open(base, await ticket(app, caregiver.token))
    client.send({ type: 'subscribe', subjectId: m.subjectId })
    await client.waitFor((x) => x.type === 'subscribed')
    await app.request('DELETE', `/v1/subjects/${m.subjectId}/members/${caregiver.accountId}`, { token: m.owner.token })
    await client.waitFor((x) => x.type === 'subscription.revoked')
    await ingestEvent(m)
    await sleep(100)
    expect(client.messages.some((x) => x.type === 'event.created')).toBe(false)
    await app.request('POST', '/v1/auth/logout', { token: caregiver.token })
    expect((await client.closed).code).toBe(4401)
  })

  it('periodic revalidation closes sockets whose session expired', async () => {
    const user = await registerUser(app)
    const client = await open(base, await ticket(app, user.token))
    await client.waitFor((x) => x.type === 'hello')
    app.clock.advance(app.deps.config.SESSION_TTL_HOURS * 3_600_000 + 1000)
    await app.hub.revalidate()
    expect((await client.closed).code).toBe(4401)
  })

  it('replays events changed since a timestamp after reconnecting', async () => {
    const m = await monitoredSubject(app)
    const before = app.clock.now().toISOString()
    app.clock.advance(1000)
    await ingestEvent(m)
    await ingestEvent(m)
    const client = await open(base, await ticket(app, m.owner.token))
    client.send({ type: 'subscribe', subjectId: m.subjectId, since: before })
    const replay = await client.waitFor((x) => x.type === 'replay')
    expect(replay.events).toHaveLength(2)
    expect(replay.truncated).toBe(false)
    client.close()
  })

  it('rejects malformed messages, closes abusive clients and cleans up on disconnect', async () => {
    const user = await registerUser(app)
    const client = await open(base, await ticket(app, user.token))
    client.socket.send('not json')
    expect((await client.waitFor((x) => x.type === 'error')).code).toBe('invalid_message')
    client.send({ type: 'ping', id: 'p1' })
    expect((await client.waitFor((x) => x.type === 'pong')).id).toBe('p1')
    for (let i = 0; i < 40; i++) client.send({ type: 'ping' })
    expect((await client.closed).code).toBe(1008)
    await sleep(20)
    expect(app.hub.connectionCount(user.accountId)).toBe(0)
  })

  it('closes connections that exceed the maximum message size', async () => {
    const user = await registerUser(app)
    const client = await open(base, await ticket(app, user.token))
    client.socket.send(JSON.stringify({ type: 'ping', id: 'x'.repeat(5000) }))
    expect((await client.closed).code).toBe(1009)
  })
})

describe('multi-instance fan-out over PostgreSQL LISTEN/NOTIFY', () => {
  it('delivers an event ingested on one instance to a subscriber on another', async () => {
    const one = await createTestApp({ REALTIME_BUS: 'postgres' })
    const two = await createTestApp({ REALTIME_BUS: 'postgres' })
    try {
      const wsBase = await listen(two)
      const m = await monitoredSubject(one)
      const client = await open(wsBase, await ticket(two, m.owner.token))
      client.send({ type: 'subscribe', subjectId: m.subjectId, topics: ['events'] })
      await client.waitFor((x) => x.type === 'subscribed')
      const res = await one.request('POST', '/v1/device/ingest', {
        token: m.device.credential,
        body: batch(m.sessionId, { events: [behaviorEvent(new Date(one.clock.now().getTime() - 500))] }),
      })
      const msg = await client.waitFor((x) => x.type === 'event.created', 5000)
      expect(msg.payload.id).toBe(res.body.events[0].id)
      // Control messages cross instances too: logout on instance one closes the socket on two.
      await one.request('POST', '/v1/auth/logout', { token: m.owner.token })
      expect((await client.closed).code).toBe(4401)
    } finally {
      await one.close()
      await two.close()
    }
  })
})
