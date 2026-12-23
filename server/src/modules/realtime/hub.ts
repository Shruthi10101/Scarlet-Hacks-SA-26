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
 * Authorised WebSocket fan-out. Every subscription is checked against the
 * database; revocations arrive as control messages on the bus and periodic
 * revalidation closes connections whose auth session expired.
 */
export class RealtimeHub {
  private readonly connections = new Set<Connection>()
  private readonly byAccount = new Map<string, Set<Connection>>()
  private readonly timers: NodeJS.Timeout[] = []
  private unsubscribe: (() => void) | null = null
  private delivered = 0
  private dropped = 0

  constructor(
    private readonly deps: Deps,
    private readonly log: FastifyBaseLogger,
  ) {}

  start() {
    this.unsubscribe = this.deps.bus.subscribe((m) => this.onBus(m))
    const ping = setInterval(() => this.heartbeat(), this.deps.config.REALTIME_PING_SECONDS * 1000)
    const validate = setInterval(() => void this.revalidate(), 60_000)
    ping.unref()
    validate.unref()
    this.timers.push(ping, validate)
  }

  connectionCount(accountId: string): number {
    return this.byAccount.get(accountId)?.size ?? 0
  }

  stats(): HubStats {
    let subscriptions = 0
    for (const c of this.connections) subscriptions += c.subscriptions.size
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
    // Authorisation is checked on every subscribe, never cached across requests.
    const membership = await db.subjectMembership.findUnique({
      where: { subjectId_accountId: { subjectId, accountId: conn.accountId } },
      select: { role: true },
    })
    if (!membership || !this.connections.has(conn)) {
      this.error(conn, 'subscription_denied', 'Subject not found or access denied', subjectId)
      return
    }
    const preference = await this.loadPreference(conn.accountId, subjectId)
    conn.subscriptions.set(subjectId, { topics: new Set(wanted), preference })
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
    if (message.kind === 'control') void this.onControl(message)
    else this.deliver(message)
  }

  private deliver(message: SubjectMessage) {
    const at = this.deps.clock.now()
    for (const conn of this.connections) {
      const sub = conn.subscriptions.get(message.subjectId)
      if (!sub || !sub.topics.has(message.topic)) continue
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
        for (const conn of this.byAccount.get(message.accountId) ?? [])
          if (conn.subscriptions.delete(message.subjectId))
            this.send(conn, { type: 'subscription.revoked', subjectId: message.subjectId, reason: 'access_removed' })
        break
      case 'subject_deleted':
        for (const conn of this.connections)
          if (conn.subscriptions.delete(message.subjectId))
            this.send(conn, { type: 'subscription.revoked', subjectId: message.subjectId, reason: 'subject_deleted' })
        break
      case 'preferences_updated':
        for (const conn of this.byAccount.get(message.accountId) ?? []) {
          const sub = conn.subscriptions.get(message.subjectId)
          if (sub) sub.preference = await this.loadPreference(message.accountId, message.subjectId)
        }
        break
    }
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

  /** Closes connections whose auth session expired, idled out or was revoked elsewhere. */
  async revalidate() {
    if (this.connections.size === 0) return
    const { db, clock, config } = this.deps
    const now = clock.now()
    const ids = [...new Set([...this.connections].map((c) => c.authSessionId))]
    const valid = await db.authSession.findMany({
      where: {
        id: { in: ids },
        revokedAt: null,
        expiresAt: { gt: now },
        lastSeenAt: { gt: new Date(now.getTime() - config.SESSION_IDLE_TIMEOUT_MINUTES * 60_000) },
      },
      select: { id: true },
    })
    const ok = new Set(valid.map((v) => v.id))
    // An open, responsive connection is activity: keep its session from idling out.
    if (ok.size) await db.authSession.updateMany({ where: { id: { in: [...ok] } }, data: { lastSeenAt: now } })
    for (const conn of [...this.connections])
      if (!ok.has(conn.authSessionId)) {
        conn.socket.close(CloseCode.sessionInvalid, 'session expired')
        this.detach(conn)
      }
  }
}
