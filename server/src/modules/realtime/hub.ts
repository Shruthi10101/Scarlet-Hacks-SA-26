import { randomUUID } from 'node:crypto'
import type { FastifyBaseLogger } from 'fastify'
import type { WebSocket } from 'ws'
import { z } from 'zod'
import type { Deps } from '../../app/context.js'
import { topics, type BusMessage, type ControlMessage, type SubjectMessage, type Topic } from '../../lib/bus.js'
import { defaultPreference, shouldNotify, type Preference } from '../notifications/preferences.js'
import { subjectStatus } from '../monitoring/status.js'
import { presentEvent } from '../events/routes.js'

/** Application close codes (4000–4999 are reserved for applications). */
export const CloseCode = {
  normal: 1000,
  goingAway: 1001,
  policy: 1008,
  /** Revocation notices may have been lost (bus listener reconnected): reconnect and resubscribe. */
  serviceRestart: 1012,
  tryAgain: 1013,
  sessionInvalid: 4401,
  accountDeleted: 4403,
} as const

const REPLAY_LIMIT = 100
const RATE_WINDOW_MS = 10_000
const RATE_MAX_MESSAGES = 30

const clientMessage = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('subscribe'),
    subjectId: z.uuid(),
    topics: z.array(z.enum(topics as [Topic, ...Topic[]])).min(1).optional(),
    since: z.iso.datetime({ offset: true }).optional().describe('Replay events changed since this time (reconnect)'),
  }),
  z.object({ type: z.literal('unsubscribe'), subjectId: z.uuid() }),
  z.object({ type: z.literal('ping'), id: z.string().max(64).optional() }),
])

interface Subscription {
  topics: Set<Topic>
  preference: Preference
  /**
   * Set only after the membership check passed with no revocation in between.
   * The entry is stored *before* the check so a revocation that arrives while
   * the check runs removes it, and the stale result is then discarded (H3).
   */
  active: boolean
}

interface Connection {
  id: string
  socket: WebSocket
  accountId: string
  authSessionId: string
  subscriptions: Map<string, Subscription>
  alive: boolean
  recent: number[]
  /** Messages from one client are handled strictly in order. */
  queue: Promise<void>
}

export interface HubStats {
  connections: number
  subscriptions: number
  delivered: number
  dropped: number
}

/**
 * Authorised WebSocket fan-out.
 *
 * - Subscribe: membership is checked against the database (never cached).
 * - Delivery: before an event is sent, the recipients' auth sessions,
 *   credential versions and memberships of that subject are checked again in
 *   one query. A recipient that lost access after the event committed never
 *   receives it, even if the revocation notice was lost or is still in flight.
 *   If that check cannot run, the event is not sent and the recipients are
 *   closed with 1012 so they reconnect and replay (fail closed).
 * - Revocations also arrive as control messages on the bus (published after
 *   commit) so sockets are told promptly; periodic revalidation closes idle
 *   or revoked sessions that receive no events; a bus reconnect closes every
 *   socket with 1012.
 */
export class RealtimeHub {
  private readonly connections = new Set<Connection>()
  private readonly byAccount = new Map<string, Set<Connection>>()
  private readonly timers: NodeJS.Timeout[] = []
  private unsubscribe: (() => void) | null = null
  private validationQueue: Promise<void> = Promise.resolve()
  /** Subject messages are authorised and sent strictly in bus order. */
  private deliveryQueue: Promise<void> = Promise.resolve()
  private delivered = 0
  private dropped = 0

  constructor(
    private readonly deps: Deps,
    private readonly log: FastifyBaseLogger,
  ) {}

  start() {
    this.unsubscribe = this.deps.bus.subscribe((m) => this.onBus(m))
    const ping = setInterval(() => this.heartbeat(), this.deps.config.REALTIME_PING_SECONDS * 1000)
    const validate = setInterval(() => {
      this.revalidate().catch((error: unknown) => this.log.error({ err: error }, 'realtime revalidation failed'))
    }, this.deps.config.REALTIME_REVALIDATE_SECONDS * 1000)
    ping.unref()
    validate.unref()
    this.timers.push(ping, validate)
  }

  connectionCount(accountId: string): number {
    return this.byAccount.get(accountId)?.size ?? 0
  }

  stats(): HubStats {
    let subscriptions = 0
    for (const c of this.connections) for (const sub of c.subscriptions.values()) if (sub.active) subscriptions++
    return { connections: this.connections.size, subscriptions, delivered: this.delivered, dropped: this.dropped }
  }

  attach(socket: WebSocket, accountId: string, authSessionId: string) {
    const conn: Connection = { id: randomUUID(), socket, accountId, authSessionId, subscriptions: new Map(), alive: true, recent: [], queue: Promise.resolve() }
    this.connections.add(conn)
    let set = this.byAccount.get(accountId)
    if (!set) this.byAccount.set(accountId, (set = new Set()))
    set.add(conn)

    socket.on('pong', () => (conn.alive = true))
    socket.on('message', (data, isBinary) => {
      // Rate limiting happens on arrival; handling is serialised so that limits
      // and subscribe/unsubscribe ordering cannot race.
      if (this.rateLimited(conn)) {
        conn.socket.close(CloseCode.policy, 'rate limit exceeded')
        return
      }
      const raw = data.toString()
      conn.queue = conn.queue.then(() => this.onClientMessage(conn, raw, isBinary)).catch(() => {})
    })
    socket.on('close', () => this.detach(conn))
    socket.on('error', (error) => {
      this.log.debug({ err: error, connectionId: conn.id }, 'websocket error')
      this.detach(conn)
    })
    this.send(conn, {
      type: 'hello',
      connectionId: conn.id,
      serverTime: this.deps.clock.now().toISOString(),
      heartbeatSeconds: this.deps.config.REALTIME_PING_SECONDS,
      topics,
      limits: { subscriptions: this.deps.config.REALTIME_MAX_SUBSCRIPTIONS, messagesPer10s: RATE_MAX_MESSAGES },
    })
    // The ticket was checked before the upgrade; a revocation that committed in
    // between was published while this connection did not exist yet. Re-check
    // now that it is registered: anything later reaches it through the bus.
    this.validationQueue = this.validationQueue
      .then(() => this.validateSessions([conn]))
      .catch((error: unknown) => this.log.error({ err: error, connectionId: conn.id }, 'realtime session check failed'))
  }

  /** Resolves when post-attach session checks and queued deliveries have run (tests). */
  async settled(): Promise<void> {
    await this.validationQueue
    await this.deliveryQueue
  }

  async close() {
    this.unsubscribe?.()
    for (const t of this.timers) clearInterval(t)
    for (const conn of [...this.connections]) conn.socket.close(CloseCode.goingAway, 'server shutting down')
  }

  // -------------------------------------------------------------------------

  private detach(conn: Connection) {
    if (!this.connections.delete(conn)) return
    conn.subscriptions.clear()
    const set = this.byAccount.get(conn.accountId)
    set?.delete(conn)
    if (set && set.size === 0) this.byAccount.delete(conn.accountId)
  }

  /** Sends JSON, dropping slow consumers instead of buffering without bound. */
  private send(conn: Connection, message: Record<string, unknown>): boolean {
    if (conn.socket.readyState !== conn.socket.OPEN) return false
    if (conn.socket.bufferedAmount > this.deps.config.REALTIME_MAX_BUFFERED_BYTES) {
      this.dropped++
      conn.socket.close(CloseCode.tryAgain, 'client too slow')
      this.detach(conn)
      return false
    }
    conn.socket.send(JSON.stringify(message))
    return true
  }

  private error(conn: Connection, code: string, message: string, subjectId?: string) {
    this.send(conn, { type: 'error', code, message, ...(subjectId ? { subjectId } : {}) })
  }

  private rateLimited(conn: Connection): boolean {
    const now = Date.now()
    conn.recent = conn.recent.filter((t) => now - t < RATE_WINDOW_MS)
    conn.recent.push(now)
    return conn.recent.length > RATE_MAX_MESSAGES
  }

  private async onClientMessage(conn: Connection, raw: string, isBinary: boolean) {
    if (!this.connections.has(conn)) return
    let parsed: z.infer<typeof clientMessage>
    try {
      if (isBinary) throw new Error('binary')
      const result = clientMessage.safeParse(JSON.parse(raw))
      if (!result.success) throw new Error('invalid')
      parsed = result.data
    } catch {
      this.error(conn, 'invalid_message', 'Expected a JSON subscribe, unsubscribe or ping message')
      return
    }
    try {
      if (parsed.type === 'ping') this.send(conn, { type: 'pong', id: parsed.id ?? null, serverTime: this.deps.clock.now().toISOString() })
      else if (parsed.type === 'unsubscribe') {
        // Also cancels a subscribe whose authorisation check is still running.
        conn.subscriptions.delete(parsed.subjectId)
        this.send(conn, { type: 'unsubscribed', subjectId: parsed.subjectId })
      } else await this.subscribe(conn, parsed.subjectId, parsed.topics ?? [...topics], parsed.since)
    } catch (error) {
      this.log.error({ err: error, connectionId: conn.id }, 'websocket message handling failed')
      this.error(conn, 'internal_error', 'Could not process message')
    }
  }

  private async subscribe(conn: Connection, subjectId: string, wanted: Topic[], since?: string) {
    const { db } = this.deps
    if (!conn.subscriptions.has(subjectId) && conn.subscriptions.size >= this.deps.config.REALTIME_MAX_SUBSCRIPTIONS) {
      this.error(conn, 'subscription_limit', 'Too many subscriptions on this connection', subjectId)
      return
    }
    const pending: Subscription = { topics: new Set(wanted), preference: defaultPreference, active: false }
    conn.subscriptions.set(subjectId, pending)
    const stillPending = () => this.connections.has(conn) && conn.subscriptions.get(subjectId) === pending
    // Authorisation is checked on every subscribe, never cached across requests.
    const membership = await db.subjectMembership.findUnique({
      where: { subjectId_accountId: { subjectId, accountId: conn.accountId } },
      select: { role: true },
    })
    const preference = membership ? await this.loadPreference(conn.accountId, subjectId) : defaultPreference
    if (!membership || !stillPending()) {
      if (conn.subscriptions.get(subjectId) === pending) conn.subscriptions.delete(subjectId)
      this.error(conn, 'subscription_denied', 'Subject not found or access denied', subjectId)
      return
    }
    pending.preference = preference
    pending.active = true
    this.send(conn, { type: 'subscribed', subjectId, topics: wanted, role: membership.role })

    // Snapshot so a (re)connecting client never relies on missed deltas.
    if (wanted.includes('status') || wanted.includes('devices'))
      this.send(conn, { type: 'snapshot', subjectId, topic: 'status', status: await subjectStatus(this.deps, subjectId) })
    if (since && (wanted.includes('events') || wanted.includes('reviews'))) {
      const rows = await db.behavioralEvent.findMany({
        where: { session: { subjectId }, updatedAt: { gte: new Date(since) } },
        include: {
          session: { select: { subjectId: true, subject: { select: { origin: true } } } },
          reviews: { orderBy: { createdAt: 'desc' }, take: 1 },
        },
        orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
        take: REPLAY_LIMIT + 1,
      })
      this.send(conn, {
        type: 'replay',
        subjectId,
        topic: 'events',
        since,
        events: rows.slice(0, REPLAY_LIMIT).map(presentEvent),
        truncated: rows.length > REPLAY_LIMIT,
      })
    }
  }

  private async loadPreference(accountId: string, subjectId: string): Promise<Preference> {
    const row = await this.deps.db.notificationPreference.findUnique({ where: { accountId_subjectId: { accountId, subjectId } } })
    return row ?? defaultPreference
  }

  private onBus(message: BusMessage) {
    // Control messages apply at once (a revocation also stops deliveries that
    // are still being authorised); subject messages queue in order.
    if (message.kind === 'control') void this.onControl(message)
    else
      this.deliveryQueue = this.deliveryQueue
        .then(() => this.deliver(message))
        .catch((error: unknown) => this.log.error({ err: error, subjectId: message.subjectId }, 'realtime delivery failed'))
  }

  private wants(conn: Connection, message: SubjectMessage): Subscription | undefined {
    const sub = conn.subscriptions.get(message.subjectId)
    return this.connections.has(conn) && sub?.active && sub.topics.has(message.topic) ? sub : undefined
  }

  /**
   * Which of these auth sessions are still valid, and whether each one's
   * account is still a member of the subject. Sessions missing from the
   * result are revoked, expired, idle or predate a password change.
   */
  private async authorize(subjectId: string, conns: Connection[]): Promise<Map<string, boolean>> {
    const { db, clock, config } = this.deps
    const now = clock.now()
    const idleCutoff = new Date(now.getTime() - config.SESSION_IDLE_TIMEOUT_MINUTES * 60_000)
    const ids = [...new Set(conns.map((c) => c.authSessionId))]
    const rows = await db.$queryRaw<{ id: string; member: boolean }[]>`
      SELECT s."id", (m."account_id" IS NOT NULL) AS "member"
      FROM "auth_sessions" s
      JOIN "accounts" a ON a."id" = s."account_id"
      LEFT JOIN "subject_memberships" m ON m."account_id" = s."account_id" AND m."subject_id" = ${subjectId}::uuid
      WHERE s."id" = ANY(${ids}::uuid[]) AND s."revoked_at" IS NULL
        AND s."expires_at" > ${now}::timestamptz AND s."last_seen_at" > ${idleCutoff}::timestamptz
        AND s."credential_version" = a."credential_version"`
    return new Map(rows.map((r) => [r.id, r.member]))
  }

  private async deliver(message: SubjectMessage) {
    const recipients = [...this.connections].filter((conn) => this.wants(conn, message))
    if (recipients.length === 0) return
    let access: Map<string, boolean>
    try {
      access = await this.authorize(message.subjectId, recipients)
    } catch (error) {
      // Fail closed: without a current authorisation nothing is sent. Closing
      // makes clients reconnect and replay with `since`, so nothing is lost.
      this.log.error({ err: error, subjectId: message.subjectId, recipients: recipients.length }, 'realtime authorization check failed; closing recipients')
      for (const conn of recipients) {
        if (!this.connections.has(conn)) continue
        this.dropped++
        conn.socket.close(CloseCode.serviceRestart, 'authorization check unavailable')
        this.detach(conn)
      }
      return
    }
    const at = this.deps.clock.now()
    for (const conn of recipients) {
      // Re-read: a control message may have revoked it while the check ran.
      const sub = this.wants(conn, message)
      if (!sub) continue
      const member = access.get(conn.authSessionId)
      if (member === undefined) {
        conn.socket.close(CloseCode.sessionInvalid, 'session expired')
        this.detach(conn)
        continue
      }
      if (!member) {
        this.revoke(conn, message.subjectId, 'access_removed', sub)
        continue
      }
      const sent = this.send(conn, {
        type: message.type,
        subjectId: message.subjectId,
        topic: message.topic,
        occurredAt: message.occurredAt,
        notify: shouldNotify(sub.preference, message, at),
        payload: message.payload,
      })
      if (sent) this.delivered++
    }
  }

  private async onControl(message: ControlMessage) {
    switch (message.action) {
      case 'auth_session_revoked': {
        const ids = new Set(message.authSessionIds)
        for (const conn of [...this.connections])
          if (ids.has(conn.authSessionId)) {
            conn.socket.close(CloseCode.sessionInvalid, 'session revoked')
            this.detach(conn)
          }
        break
      }
      case 'account_deleted':
        for (const conn of [...(this.byAccount.get(message.accountId) ?? [])]) {
          conn.socket.close(CloseCode.accountDeleted, 'account deleted')
          this.detach(conn)
        }
        break
      case 'membership_revoked':
        for (const conn of this.byAccount.get(message.accountId) ?? []) this.revoke(conn, message.subjectId, 'access_removed')
        break
      case 'subject_deleted':
        for (const conn of this.connections) this.revoke(conn, message.subjectId, 'subject_deleted')
        break
      case 'bus_reset':
        // Messages published while the listener was down are lost; nothing
        // here can be trusted to be current, so every client starts over.
        this.log.warn({ reason: message.reason, connections: this.connections.size }, 'realtime bus reset; closing connections')
        for (const conn of [...this.connections]) {
          conn.socket.close(CloseCode.serviceRestart, 'realtime service restarting')
          this.detach(conn)
        }
        break
      case 'preferences_updated':
        for (const conn of this.byAccount.get(message.accountId) ?? []) {
          const sub = conn.subscriptions.get(message.subjectId)
          if (sub?.active) sub.preference = await this.loadPreference(message.accountId, message.subjectId)
        }
        break
    }
  }

  /** Removes a subscription (pending or active); only an active one is announced. */
  private revoke(conn: Connection, subjectId: string, reason: 'access_removed' | 'subject_deleted', expected?: Subscription) {
    const sub = conn.subscriptions.get(subjectId)
    if (!sub || (expected && sub !== expected)) return
    conn.subscriptions.delete(subjectId)
    if (sub.active) this.send(conn, { type: 'subscription.revoked', subjectId, reason })
  }

  /** Terminates connections that missed a ping; pings the rest. */
  private heartbeat() {
    for (const conn of [...this.connections]) {
      if (!conn.alive) {
        conn.socket.terminate()
        this.detach(conn)
        continue
      }
      conn.alive = false
      try {
        conn.socket.ping()
      } catch {
        this.detach(conn)
      }
    }
  }

  /**
   * Safety net for lost bus messages: closes connections whose auth session
   * expired, idled out, was revoked or predates a password change, and drops
   * subscriptions whose membership no longer exists.
   */
  async revalidate() {
    if (this.connections.size === 0) return
    await this.validateSessions([...this.connections])
    await this.validateMemberships()
  }

  private async validateSessions(conns: Connection[]) {
    const live = conns.filter((c) => this.connections.has(c))
    if (live.length === 0) return
    const { db, clock, config } = this.deps
    const now = clock.now()
    const idleCutoff = new Date(now.getTime() - config.SESSION_IDLE_TIMEOUT_MINUTES * 60_000)
    const ids = [...new Set(live.map((c) => c.authSessionId))]
    const valid = await db.$queryRaw<{ id: string }[]>`
      SELECT s."id" FROM "auth_sessions" s JOIN "accounts" a ON a."id" = s."account_id"
      WHERE s."id" = ANY(${ids}::uuid[]) AND s."revoked_at" IS NULL
        AND s."expires_at" > ${now}::timestamptz AND s."last_seen_at" > ${idleCutoff}::timestamptz
        AND s."credential_version" = a."credential_version"`
    const ok = new Set(valid.map((v) => v.id))
    // An open, responsive connection is activity: keep its session from idling out.
    if (ok.size) await db.authSession.updateMany({ where: { id: { in: [...ok] } }, data: { lastSeenAt: now } })
    for (const conn of live)
      if (!ok.has(conn.authSessionId) && this.connections.has(conn)) {
        conn.socket.close(CloseCode.sessionInvalid, 'session expired')
        this.detach(conn)
      }
  }

  private async validateMemberships() {
    const checked: { conn: Connection; subjectId: string; sub: Subscription }[] = []
    for (const conn of this.connections)
      for (const [subjectId, sub] of conn.subscriptions) if (sub.active) checked.push({ conn, subjectId, sub })
    if (checked.length === 0) return
    const accountIds = [...new Set(checked.map((c) => c.conn.accountId))]
    const subjectIds = [...new Set(checked.map((c) => c.subjectId))]
    const rows = await this.deps.db.subjectMembership.findMany({
      where: { accountId: { in: accountIds }, subjectId: { in: subjectIds } },
      select: { accountId: true, subjectId: true },
    })
    const present = new Set(rows.map((r) => `${r.accountId}:${r.subjectId}`))
    // Only the subscription object that was checked is removed, never a newer one.
    for (const { conn, subjectId, sub } of checked)
      if (!present.has(`${conn.accountId}:${subjectId}`)) this.revoke(conn, subjectId, 'access_removed', sub)
  }
}
