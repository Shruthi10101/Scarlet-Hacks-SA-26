import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { account, authenticateAccount } from '../../lib/auth.js'
import { hashToken, newToken } from '../../lib/crypto.js'
import { AppError, serviceUnavailable, unauthorized } from '../../lib/errors.js'
import { errorResponses } from '../../lib/schemas.js'
import type { RealtimeHub } from './hub.js'

export function realtimeRoutes(hub: RealtimeHub) {
  return async function routes(app: FastifyInstance) {
    const r = app.withTypeProvider<ZodTypeProvider>()
    const { db, clock, config, bus } = app.deps
    // While the notification listener is reconnecting, revocations and events
    // may be missed: refuse new realtime clients instead of serving them stale.
    const requireBus = () => {
      if (!bus.healthy()) throw serviceUnavailable('realtime_unavailable', 'Realtime updates are temporarily unavailable; retry shortly', 5)
    }

    app.register(async (scoped) => {
      scoped.addHook('onRequest', authenticateAccount)
      scoped.withTypeProvider<ZodTypeProvider>().post(
        '/v1/realtime/tickets',
        {
          config: { rateLimit: { max: config.RATE_LIMIT_REALTIME_PER_MINUTE, timeWindow: '1 minute' } },
          schema: {
            tags: ['realtime'],
            summary: 'Issue a single-use WebSocket ticket',
            description:
              'Browsers cannot set Authorization headers on WebSocket upgrades, and long-lived tokens must not appear in URLs. ' +
              `Exchange the session token for a ticket valid ${config.REALTIME_TICKET_SECONDS}s, then connect to /v1/realtime?ticket=…. ` +
              '503 realtime_unavailable (Retry-After) while the server\'s notification listener is reconnecting.',
            response: { 201: z.object({ ticket: z.string(), expiresAt: z.date() }), ...errorResponses },
          },
        },
        async (req, reply) => {
          requireBus()
          const principal = account(req)
          const ticket = newToken('sct')
          const expiresAt = new Date(clock.now().getTime() + config.REALTIME_TICKET_SECONDS * 1000)
          await db.realtimeTicket.create({
            data: { tokenHash: hashToken(ticket), accountId: principal.accountId, authSessionId: principal.authSessionId, expiresAt },
          })
          return reply.code(201).send({ ticket, expiresAt })
        },
      )
    })

    r.get(
      '/v1/realtime',
      {
        websocket: true,
        config: { rateLimit: { max: config.RATE_LIMIT_REALTIME_PER_MINUTE * 2, timeWindow: '1 minute' } },
        schema: {
          tags: ['realtime'],
          summary: 'WebSocket: subscribe to monitoring updates',
          description:
            'Protocol: see docs/integration-contract.md#realtime. Send {"type":"subscribe","subjectId":…,"topics":[…],"since":…}. ' +
            'Topics: status, devices, observations, events, reviews.',
          querystring: z.object({ ticket: z.string().min(10).max(200) }),
        },
        // Authenticate before the upgrade so failures are plain HTTP errors.
        preValidation: async (req) => {
          const ticket = (req.query as { ticket?: unknown }).ticket
          if (typeof ticket !== 'string') throw unauthorized('Ticket required')
          requireBus()
          const now = clock.now()
          const tokenHash = hashToken(ticket)
          // Atomic single use: only one request can flip usedAt.
          const claimed = await db.realtimeTicket.updateMany({
            where: { tokenHash, usedAt: null, expiresAt: { gt: now } },
            data: { usedAt: now },
          })
          if (claimed.count === 0) throw unauthorized('Ticket is invalid, expired or already used')
          const row = await db.realtimeTicket.findUniqueOrThrow({
            where: { tokenHash },
            include: {
              authSession: {
                select: { revokedAt: true, expiresAt: true, lastSeenAt: true, credentialVersion: true, account: { select: { credentialVersion: true } } },
              },
            },
          })
          const session = row.authSession
          const idleCutoff = new Date(now.getTime() - config.SESSION_IDLE_TIMEOUT_MINUTES * 60_000)
          if (
            session.revokedAt ||
            session.expiresAt <= now ||
            session.lastSeenAt <= idleCutoff ||
            session.credentialVersion !== session.account.credentialVersion
          )
            throw unauthorized('Session is invalid or has expired')
          if (hub.connectionCount(row.accountId) >= config.REALTIME_MAX_CONNECTIONS_PER_ACCOUNT)
            throw new AppError(429, 'too_many_connections', 'Too many open realtime connections for this account')
          req.account = { accountId: row.accountId, authSessionId: row.authSessionId }
        },
      },
      (socket, req) => {
        const principal = account(req)
        hub.attach(socket, principal.accountId, principal.authSessionId)
      },
    )
  }
}
