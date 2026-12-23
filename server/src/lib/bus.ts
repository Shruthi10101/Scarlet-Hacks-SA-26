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

export type BusMessage = SubjectMessage | ControlMessage

export interface Bus {
  publish(message: BusMessage): void
  subscribe(handler: (message: BusMessage) => void): () => void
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
    async close() {
      emitter.removeAllListeners()
    },
  }
}

const CHANNEL = 'signalcare_bus'
/** PostgreSQL NOTIFY payloads must stay below 8000 bytes. */
const MAX_NOTIFY_BYTES = 7900

/**
 * Multi-instance fan-out over PostgreSQL LISTEN/NOTIFY, so several API tasks
 * behind a load balancer deliver the same updates without another broker.
 * Messages are best-effort: clients resynchronise on reconnect via snapshots.
 */
export async function createPostgresBus(url: string, log: FastifyBaseLogger): Promise<Bus> {
  const local = createLocalBus()
  const listener = new pg.Client({ connectionString: url, options: '-c TimeZone=UTC' })
  const publisher = new pg.Pool({ connectionString: url, max: 2, options: '-c TimeZone=UTC' })
  await listener.connect()
  await listener.query(`LISTEN ${CHANNEL}`)
  listener.on('notification', (n) => {
    if (n.channel !== CHANNEL || !n.payload) return
    try {
      local.publish(JSON.parse(n.payload) as BusMessage)
    } catch (error) {
      log.warn({ err: error }, 'discarded malformed bus notification')
    }
  })
  listener.on('error', (error) => log.error({ err: error }, 'realtime bus listener error'))
  return {
    publish(message) {
      let payload = JSON.stringify(message)
      if (Buffer.byteLength(payload) > MAX_NOTIFY_BYTES && message.kind === 'subject')
        payload = JSON.stringify({ ...message, payload: { truncated: true } })
      publisher
        .query('SELECT pg_notify($1, $2)', [CHANNEL, payload])
        .catch((error: unknown) => log.error({ err: error }, 'realtime bus publish failed'))
    },
    subscribe: local.subscribe,
    async close() {
      await local.close()
      await listener.end().catch(() => {})
      await publisher.end().catch(() => {})
    },
  }
}
