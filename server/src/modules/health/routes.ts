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
        summary: 'Readiness: database reachable and migrated',
        response: {
          200: z.object({ status: z.literal('ready'), database: z.literal('ok'), migrations: z.number().int() }),
          503: z.object({ status: z.literal('unavailable'), database: z.string() }),
        },
      },
    },
    async (req, reply) => {
      try {
        const rows = await app.deps.db.$queryRaw<{ applied: bigint }[]>`
          SELECT count(*)::bigint AS applied FROM "_prisma_migrations" WHERE "finished_at" IS NOT NULL AND "rolled_back_at" IS NULL`
        return { status: 'ready' as const, database: 'ok' as const, migrations: Number(rows[0]?.applied ?? 0) }
      } catch (error) {
        req.log.error({ err: error }, 'readiness check failed')
        return reply.code(503).send({ status: 'unavailable' as const, database: 'unreachable' })
      }
    },
  )
}
