import { randomUUID } from 'node:crypto'
import cors from '@fastify/cors'
import helmet from '@fastify/helmet'
import rateLimit from '@fastify/rate-limit'
import swagger from '@fastify/swagger'
import swaggerUi from '@fastify/swagger-ui'
import websocket from '@fastify/websocket'
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify'
import {
  hasZodFastifySchemaValidationErrors,
  isResponseSerializationError,
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
} from 'fastify-type-provider-zod'
import type { Config } from '../config/env.js'
import { createLocalBus, createPostgresBus, type Bus } from '../lib/bus.js'
import { systemClock, type Clock } from '../lib/clock.js'
import { boundedHasher, createPasswordHasher, type PasswordHasher } from '../lib/crypto.js'
import { createDb, type Db } from '../lib/db.js'
import { AppError } from '../lib/errors.js'
import { loggerOptions } from '../lib/logger.js'
import { createMailer, type Mailer } from '../lib/mailer.js'
import { auditRoutes } from '../modules/audit/routes.js'
import { authRoutes } from '../modules/auth/routes.js'
import { caregiverRoutes } from '../modules/caregivers/routes.js'
import { consentRoutes } from '../modules/consent/routes.js'
import { sweepAvailability } from '../modules/devices/availability.js'
import { deviceRoutes } from '../modules/devices/routes.js'
import { eventRoutes } from '../modules/events/routes.js'
import { healthRoutes } from '../modules/health/routes.js'
import { ingestRoutes } from '../modules/ingest/routes.js'
import { monitoringRoutes } from '../modules/monitoring/routes.js'
import { notificationRoutes } from '../modules/notifications/routes.js'
import { purgeExpired } from '../modules/privacy/service.js'
import { RealtimeHub } from '../modules/realtime/hub.js'
import { realtimeRoutes } from '../modules/realtime/routes.js'
import { subjectRoutes } from '../modules/subjects/routes.js'
import type { Deps } from './context.js'
import { CONTRACT_VERSION } from '../modules/ingest/contract.js'

export interface BuildOptions {
  config: Config
  db?: Db
  clock?: Clock
  bus?: Bus
  hasher?: PasswordHasher
  mailer?: Mailer
  /** Overrides config.BACKGROUND_JOBS (tests drive jobs explicitly). */
  backgroundJobs?: boolean
  logger?: boolean
}

export interface App {
  server: FastifyInstance
  deps: Deps
  hub: RealtimeHub
  close(): Promise<void>
}

export async function buildApp(options: BuildOptions): Promise<App> {
  const { config } = options
  const server = Fastify({
    logger: options.logger === false ? false : loggerOptions(config),
    genReqId: () => randomUUID(),
    requestIdHeader: false,
    // Trust only the configured number of proxy hops (e.g. 1 behind an ALB).
    trustProxy: (_address: string, hop: number) => hop < config.TRUST_PROXY_HOPS,
    bodyLimit: config.BODY_LIMIT_BYTES,
  })
  server.setValidatorCompiler(validatorCompiler)
  server.setSerializerCompiler(serializerCompiler)

  const ownsDb = !options.db
  const db = options.db ?? createDb(config.DATABASE_URL, config.DATABASE_POOL_MAX)
  const bus =
    options.bus ??
    (config.REALTIME_BUS === 'postgres' ? await createPostgresBus(config.DATABASE_URL, server.log) : createLocalBus())
  const deps: Deps = {
    config,
    db,
    clock: options.clock ?? systemClock,
    // Hashing is bounded so a burst of logins cannot exhaust memory or CPU (M3);
    // past the queue the caller gets 503 server_busy instead of waiting forever.
    hasher: boundedHasher(options.hasher ?? createPasswordHasher(config.ARGON2_MEMORY_KIB, config.ARGON2_ITERATIONS), {
      concurrency: config.PASSWORD_HASH_CONCURRENCY,
      queue: config.PASSWORD_HASH_QUEUE,
    }),
    bus,
    mailer: options.mailer ?? createMailer(config, server.log),
    pending: new Set(),
  }
  server.decorate('deps', deps)
  server.decorateRequest('account', undefined)
  server.decorateRequest('device', undefined)

  server.addHook('onSend', async (req, reply) => {
    reply.header('x-request-id', req.id)
    // Handler time from request start to send, for client-side latency attribution.
    reply.header('server-timing', `app;dur=${reply.elapsedTime.toFixed(1)}`)
    if (req.url.startsWith('/v1/')) reply.header('cache-control', 'no-store')
  })

  server.setErrorHandler((error: FastifyError, req, reply) => {
    const send = (status: number, code: string, message: string, details?: unknown) =>
      reply.code(status).send({ error: { code, message, requestId: req.id, ...(details === undefined ? {} : { details }) } })
    if (error instanceof AppError) {
      const retryAfter = (error.details as { retryAfterSeconds?: unknown } | undefined)?.retryAfterSeconds
      if (typeof retryAfter === 'number' && (error.statusCode === 429 || error.statusCode === 503))
        reply.header('retry-after', Math.max(1, Math.ceil(retryAfter)))
      return send(error.statusCode, error.code, error.message, error.details)
    }
    if (hasZodFastifySchemaValidationErrors(error))
      return send(400, 'validation_error', 'Request does not match the schema', {
        issues: error.validation.slice(0, 50).map((v) => ({ path: v.instancePath || '/', message: v.message })),
      })
    if (isResponseSerializationError(error)) {
      req.log.error({ err: error }, 'response failed schema validation')
      return send(500, 'internal_error', 'Internal server error')
    }
    if ((error as { code?: string }).code === 'P2025') return send(404, 'not_found', 'Resource not found')
    const status = error.statusCode ?? 500
    if (status === 429) return send(429, 'rate_limited', 'Too many requests; retry later')
    if (status >= 400 && status < 500) return send(status, error.code?.toLowerCase() ?? 'bad_request', error.message)
    req.log.error({ err: error }, 'unhandled error')
    return send(500, 'internal_error', 'Internal server error')
  })
  server.setNotFoundHandler((req, reply) =>
    reply.code(404).send({ error: { code: 'not_found', message: 'Route not found', requestId: req.id } }),
  )

  await server.register(helmet, { contentSecurityPolicy: false, crossOriginResourcePolicy: { policy: 'same-site' } })
  if (config.CORS_ORIGINS.length)
    await server.register(cors, { origin: config.CORS_ORIGINS, credentials: false, maxAge: 600 })
  await server.register(rateLimit, {
    // Route limits are opt-in (config.rateLimit) and run after authentication so
    // device limits can key on the authenticated device. The per-IP limit below
    // runs first, for every request, so unauthenticated floods are limited too.
    global: false,
    max: config.RATE_LIMIT_GLOBAL_PER_MINUTE,
    timeWindow: '1 minute',
    errorResponseBuilder: (_req, ctx) => new AppError(429, 'rate_limited', `Too many requests; retry in ${Math.ceil(ctx.ttl / 1000)}s`),
  })
  const ipLimit = server.createRateLimit({ max: config.RATE_LIMIT_GLOBAL_PER_MINUTE, timeWindow: '1 minute' })
  server.addHook('onRequest', async (req, reply) => {
    if ((req.routeOptions.config as { rateLimit?: unknown } | undefined)?.rateLimit === false) return
    const result = await ipLimit(req)
    if (result.isAllowed || !result.isExceeded) return
    reply.header('retry-after', result.ttlInSeconds)
    throw new AppError(429, 'rate_limited', `Too many requests; retry in ${result.ttlInSeconds}s`)
  })
  await server.register(websocket, { options: { maxPayload: 4096 } })

  if (config.DOCS_ENABLED) {
    await server.register(swagger, {
      openapi: {
        openapi: '3.1.0',
        info: {
          title: 'SignalCare API',
          version: '0.4.0',
          description:
            'Experimental behavioral observation backend. Receives derived observations only, after explicit consent. ' +
            `Ingestion contract ${CONTRACT_VERSION}. Not a medical device; no diagnosis or emergency reliability is claimed.`,
        },
        components: {
          securitySchemes: {
            session: { type: 'http', scheme: 'bearer', description: 'Account session token (scs_…)' },
            device: { type: 'http', scheme: 'bearer', description: 'Device credential (scd_…)' },
          },
        },
      },
      transform: jsonSchemaTransform,
    })
    await server.register(swaggerUi, { routePrefix: '/docs' })
  }

  const hub = new RealtimeHub(deps, server.log)
  await server.register(healthRoutes)
  await server.register(authRoutes)
  await server.register(subjectRoutes)
  await server.register(caregiverRoutes)
  await server.register(consentRoutes)
  await server.register(deviceRoutes)
  await server.register(ingestRoutes)
  await server.register(monitoringRoutes)
  await server.register(eventRoutes)
  await server.register(notificationRoutes)
  await server.register(auditRoutes)
  await server.register(realtimeRoutes(hub))
  await server.ready()
  hub.start()

  const timers: NodeJS.Timeout[] = []
  if (options.backgroundJobs ?? config.BACKGROUND_JOBS) {
    let sweeping = false
    timers.push(
      setInterval(() => {
        if (sweeping) return
        sweeping = true
        sweepAvailability(deps)
          .catch((error: unknown) => server.log.error({ err: error }, 'availability sweep failed'))
          .finally(() => (sweeping = false))
      }, config.AVAILABILITY_SWEEP_SECONDS * 1000),
    )
    if (config.RETENTION_SWEEP_MINUTES > 0)
      timers.push(
        setInterval(() => {
          purgeExpired(deps)
            .then((result) => server.log.info({ retention: result }, 'retention purge completed'))
            .catch((error: unknown) => server.log.error({ err: error }, 'retention purge failed'))
        }, config.RETENTION_SWEEP_MINUTES * 60_000),
      )
    for (const t of timers) t.unref()
  }

  return {
    server,
    deps,
    hub,
    async close() {
      for (const t of timers) clearInterval(t)
      await hub.close()
      await server.close()
      // Let in-flight email deliveries record their status (bounded wait).
      if (deps.pending.size)
        await Promise.race([Promise.allSettled([...deps.pending]), new Promise((r) => setTimeout(r, 6000).unref())])
      await bus.close()
      if (ownsDb) await db.$disconnect()
    },
  }
}
