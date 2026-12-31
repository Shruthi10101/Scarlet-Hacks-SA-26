import { EventEmitter } from 'node:events'
import pg from 'pg'
import type { FastifyBaseLogger } from 'fastify'

export type Topic = 'status' | 'devices' | 'observations' | 'events' | 'reviews'
export const topics: readonly Topic[] = ['status', 'devices', 'observations', 'events', 'reviews']

/** Domain update delivered to authorised WebSocket subscribers of a subject. */
export interface SubjectMessage {
  kind: 'subject'
  subjectId: string
  topic: Topic
  type: string
  occurredAt: string
  payload: Record<string, unknown>
}

/** Instruction for every instance to drop connections or subscriptions. */
export type ControlMessage =
  | { kind: 'control'; action: 'membership_revoked'; accountId: string; subjectId: string }
  | { kind: 'control'; action: 'subject_deleted'; subjectId: string }
  | { kind: 'control'; action: 'auth_session_revoked'; authSessionIds: string[] }
  | { kind: 'control'; action: 'account_deleted'; accountId: string }
  | { kind: 'control'; action: 'preferences_updated'; accountId: string; subjectId: string }
  /**
   * Local only: this instance may have missed messages (the PostgreSQL
   * listener was lost). Every open WebSocket must resynchronise.
   */
  | { kind: 'control'; action: 'bus_reset'; reason: string }

export type BusMessage = SubjectMessage | ControlMessage

export interface Bus {
  publish(message: BusMessage): void
  subscribe(handler: (message: BusMessage) => void): () => void
  /** False while this instance cannot receive messages from other instances. */
  healthy(): boolean
  close(): Promise<void>
}

/** Single-instance fan-out. */
export function createLocalBus(): Bus {
  const emitter = new EventEmitter()
  emitter.setMaxListeners(0)
  return {
    publish: (message) => {
      // Deliver asynchronously so publishers never run subscriber code inline.
      queueMicrotask(() => emitter.emit('message', message))
    },
    subscribe(handler) {
      emitter.on('message', handler)
      return () => emitter.off('message', handler)
    },
    healthy: () => true,
    async close() {
      emitter.removeAllListeners()
    },
  }
}

const CHANNEL = 'signalcare_bus'
/** PostgreSQL NOTIFY payloads must stay below 8000 bytes. */
const MAX_NOTIFY_BYTES = 7900

export interface PostgresBusOptions {
  /** First reconnect delay; doubles up to maxDelayMs. */
  initialDelayMs?: number
  maxDelayMs?: number
  /** Liveness probe on the listening connection. */
  probeIntervalMs?: number
  /** application_name of the listening connection (visible in pg_stat_activity). */
  applicationName?: string
}

/**
 * Multi-instance fan-out over PostgreSQL LISTEN/NOTIFY, so several API tasks
 * behind a load balancer deliver the same updates without another broker.
 *
 * Messages are best-effort. If the listening connection fails (database
 * restart, failover, network loss) this instance may have missed updates and
 * revocations, so it emits a local `bus_reset` control message, reports
 * unhealthy (readiness 503) and reconnects with exponential backoff. The
 * realtime hub closes every socket on `bus_reset`; clients reconnect and
 * resynchronise from snapshots, and authorisation is re-checked.
 */
export async function createPostgresBus(url: string, log: FastifyBaseLogger, options: PostgresBusOptions = {}): Promise<Bus> {
  const local = createLocalBus()
  const initialDelay = options.initialDelayMs ?? 500
  const maxDelay = options.maxDelayMs ?? 30_000
  const probeInterval = options.probeIntervalMs ?? 15_000
  const publisher = new pg.Pool({ connectionString: url, max: 2, options: '-c TimeZone=UTC' })
  publisher.on('error', (error) => log.warn({ err: error }, 'realtime bus publisher connection error'))

  let listener: pg.Client | null = null
  let connected = false
  let closed = false
  let delay = initialDelay
  let retryTimer: NodeJS.Timeout | null = null

  function onNotification(n: pg.Notification) {
    if (n.channel !== CHANNEL || !n.payload) return
    try {
      const message = JSON.parse(n.payload) as BusMessage
      if (message.kind === 'control' && message.action === 'bus_reset') return
      local.publish(message)
    } catch (error) {
      log.warn({ err: error }, 'discarded malformed bus notification')
    }
  }

  function lost(client: pg.Client, reason: string) {
    if (client !== listener) return
    listener = null
    client.removeAllListeners('notification')
    client.end().catch(() => {})
    if (closed) return
    if (connected) {
      connected = false
      log.error({ reason }, 'realtime bus listener lost; resetting realtime connections')
      local.publish({ kind: 'control', action: 'bus_reset', reason })
    }
    schedule()
  }

  function schedule() {
    if (closed || retryTimer) return
    retryTimer = setTimeout(() => {
      retryTimer = null
      void connect()
    }, delay)
    retryTimer.unref()
    delay = Math.min(maxDelay, delay * 2)
  }

  async function connect(): Promise<void> {
    if (closed) return
    const client = new pg.Client({
      connectionString: url,
      options: '-c TimeZone=UTC',
      keepAlive: true,
      application_name: options.applicationName ?? 'signalcare-realtime-listener',
    })
    listener = client
    client.on('error', (error) => lost(client, `error: ${error.message}`))
    client.on('end', () => lost(client, 'connection ended'))
    client.on('notification', onNotification)
    try {
      await client.connect()
      await client.query(`LISTEN ${CHANNEL}`)
      if (client !== listener) return
      const wasDown = !connected
      connected = true
      delay = initialDelay
      if (wasDown) log.info('realtime bus listening')
    } catch (error) {
      lost(client, `connect failed: ${(error as Error).message}`)
    }
  }

  const probe = setInterval(() => {
    const client = listener
    if (!client || !connected) return
    client.query('SELECT 1').catch((error: Error) => lost(client, `probe failed: ${error.message}`))
  }, probeInterval)
  probe.unref()

  await connect()
  if (!connected) {
    clearInterval(probe)
    closed = true
    if (retryTimer) clearTimeout(retryTimer)
    await publisher.end().catch(() => {})
    throw new Error('realtime bus could not connect to PostgreSQL')
  }

  return {
    publish(message) {
      if (message.kind === 'control' && message.action === 'bus_reset') return local.publish(message)
      let payload = JSON.stringify(message)
      if (Buffer.byteLength(payload) > MAX_NOTIFY_BYTES && message.kind === 'subject')
        payload = JSON.stringify({ ...message, payload: { truncated: true } })
      publisher
        .query('SELECT pg_notify($1, $2)', [CHANNEL, payload])
        .catch((error: unknown) => log.error({ err: error }, 'realtime bus publish failed'))
    },
    subscribe: local.subscribe,
    healthy: () => connected,
    async close() {
      closed = true
      clearInterval(probe)
      if (retryTimer) clearTimeout(retryTimer)
      const client = listener
      listener = null
      await local.close()
      await client?.end().catch(() => {})
      await publisher.end().catch(() => {})
    },
  }
}
