import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'

export async function healthRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>()
  const started = Date.now()

  r.get(
    '/health/live',
    {
      config: { rateLimit: false },
      logLevel: 'warn',
      schema: { tags: ['health'], summary: 'Liveness: the process is running', response: { 200: z.object({ status: z.literal('ok'), uptimeSeconds: z.number() }) } },
    },
    async () => ({ status: 'ok' as const, uptimeSeconds: Math.round((Date.now() - started) / 1000) }),
  )

  r.get(
    '/health/ready',
    {
      config: { rateLimit: false },
      logLevel: 'warn',
      schema: {
        tags: ['health'],
        summary: 'Readiness: database reachable and migrated, realtime bus listening',
        description:
          'Answers 503 while the PostgreSQL notification listener is reconnecting: this instance may have missed ' +
          'revocation notices and has closed its WebSockets (1012), so load balancers should route elsewhere.',
        response: {
          200: z.object({
            status: z.literal('ready'),
            database: z.literal('ok'),
            migrations: z.number().int(),
            realtimeBus: z.literal('ok'),
          }),
          503: z.object({ status: z.literal('unavailable'), database: z.string(), realtimeBus: z.enum(['ok', 'reconnecting']) }),
        },
      },
    },
    async (req, reply) => {
      const realtimeBus = app.deps.bus.healthy() ? ('ok' as const) : ('reconnecting' as const)
      let migrations: number
      try {
        const rows = await app.deps.db.$queryRaw<{ applied: bigint }[]>`
          SELECT count(*)::bigint AS applied FROM "_prisma_migrations" WHERE "finished_at" IS NOT NULL AND "rolled_back_at" IS NULL`
        migrations = Number(rows[0]?.applied ?? 0)
      } catch (error) {
        req.log.error({ err: error }, 'readiness check failed')
        return reply.code(503).send({ status: 'unavailable' as const, database: 'unreachable', realtimeBus })
      }
      if (realtimeBus !== 'ok') return reply.code(503).send({ status: 'unavailable' as const, database: 'ok', realtimeBus })
      return { status: 'ready' as const, database: 'ok' as const, migrations, realtimeBus }
    },
  )
}
