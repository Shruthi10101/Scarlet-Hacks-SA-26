import { createHash } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { audit } from '../../lib/audit.js'
import { authenticateDevice, device } from '../../lib/auth.js'
import { hashToken } from '../../lib/crypto.js'
import { AppError, conflict, isUniqueViolation, notFound, unprocessable } from '../../lib/errors.js'
import { errorResponses, uuid } from '../../lib/schemas.js'
import { baselineSchema, batchSchema, CONTRACT_VERSION, sessionStartSchema, supportedContract } from './contract.js'
import { ingestBatch } from './service.js'

const counts = z.object({ accepted: z.number().int(), duplicate: z.number().int(), rejected: z.number().int() })
const batchResult = z.object({
  batchId: z.string(),
  sessionId: uuid,
  contractVersion: z.string(),
  replayed: z.boolean(),
  receivedAt: z.string(),
  counts: z.object({ observations: counts, predictions: counts, events: counts }),
  outOfOrder: z.number().int(),
  rejected: z.array(z.object({ kind: z.string(), id: z.string(), reason: z.string() })),
  events: z.array(z.object({ eventId: z.string(), id: uuid.nullable(), status: z.enum(['accepted', 'duplicate', 'rejected']) })),
})

const sessionOut = z.object({
  id: uuid,
  subjectId: uuid,
  deviceId: uuid,
  clientSessionId: z.string(),
  sourceKind: z.enum(['CAMERA', 'FILE', 'SYNTHETIC']),
  status: z.enum(['ACTIVE', 'ENDED']),
  startedAt: z.date(),
  endedAt: z.date().nullable(),
  endReason: z.string().nullable(),
  lastObservationAt: z.date().nullable(),
})

const sourceKindToDb = { camera: 'CAMERA', file: 'FILE', synthetic: 'SYNTHETIC' } as const

export async function ingestRoutes(app: FastifyInstance) {
  app.addHook('onRequest', authenticateDevice)
  const r = app.withTypeProvider<ZodTypeProvider>()
  const { db, clock, config, bus } = app.deps
  const deviceLimit = {
    rateLimit: {
      max: config.RATE_LIMIT_DEVICE_PER_MINUTE,
      timeWindow: '1 minute',
      keyGenerator: (req: { headers: { authorization?: string }; ip: string }) => hashToken(req.headers.authorization ?? req.ip),
    },
  }

  r.post(
    '/v1/device/sessions',
    {
      config: deviceLimit,
      schema: {
        tags: ['device api'],
        summary: 'Start a monitoring session',
        description:
          'Requires active consent. Idempotent on clientSessionId: repeating the call returns the same session. ' +
          'Starting a new session ends any other active session on this device with reason SUPERSEDED.',
        body: sessionStartSchema,
        response: { 200: sessionOut, 201: sessionOut, ...errorResponses },
      },
    },
    async (req, reply) => {
      const principal = device(req)
      const now = clock.now()
      const startedAt = req.body.startedAt ?? now
      const skew = config.CLOCK_SKEW_SECONDS * 1000
      if (Math.abs(startedAt.getTime() - now.getTime()) > Math.max(skew, 60_000))
        throw unprocessable('invalid_timestamp', 'startedAt differs too much from server time')
      const existing = await db.monitoringSession.findUnique({
        where: { deviceId_clientSessionId: { deviceId: principal.deviceId, clientSessionId: req.body.clientSessionId } },
      })
      if (existing) {
        if (existing.status === 'ENDED') throw conflict('session_ended', 'This session has already ended; start a new clientSessionId')
        return reply.code(200).send(existing)
      }
      const consent = await db.consentRecord.findFirst({ where: { subjectId: principal.subjectId, withdrawnAt: null } })
      if (!consent) throw new AppError(403, 'consent_required', 'No active consent for this subject; monitoring data is not accepted')
      try {
        const { session, superseded } = await db.$transaction(async (tx) => {
          const superseded = await tx.monitoringSession.updateMany({
            where: { deviceId: principal.deviceId, status: 'ACTIVE' },
            data: { status: 'ENDED', endedAt: now, endReason: 'SUPERSEDED' },
          })
          const session = await tx.monitoringSession.create({
            data: {
              subjectId: principal.subjectId,
              deviceId: principal.deviceId,
              consentId: consent.id,
              clientSessionId: req.body.clientSessionId,
              sourceKind: sourceKindToDb[req.body.sourceKind],
              startedAt: startedAt > now ? now : startedAt,
              configuration: req.body.configuration,
            },
          })
          await audit(tx, { actorType: 'DEVICE', actorId: principal.deviceId, subjectId: principal.subjectId, action: 'session.started', targetType: 'session', targetId: session.id, requestId: req.id, metadata: { superseded: superseded.count, sourceKind: session.sourceKind } })
          return { session, superseded: superseded.count }
        })
        bus.publish({ kind: 'subject', subjectId: principal.subjectId, topic: 'status', type: 'session.started', occurredAt: now.toISOString(), payload: { sessionId: session.id, deviceId: principal.deviceId, sourceKind: session.sourceKind, superseded } })
        return reply.code(201).send(session)
      } catch (error) {
        // Concurrent start with the same clientSessionId: return the winner.
        if (isUniqueViolation(error)) {
          const winner = await db.monitoringSession.findUnique({
            where: { deviceId_clientSessionId: { deviceId: principal.deviceId, clientSessionId: req.body.clientSessionId } },
          })
          if (winner) return reply.code(200).send(winner)
        }
        throw error
      }
    },
  )

  r.post(
    '/v1/device/sessions/:sessionId/end',
    {
      config: deviceLimit,
      schema: {
        tags: ['device api'],
        summary: 'End a monitoring session',
        description: 'Idempotent. Buffered records for the session may still be uploaded afterwards.',
        params: z.object({ sessionId: uuid }),
        body: z.object({ endedAt: z.iso.datetime({ offset: true }).optional() }).strict().default({}),
        response: { 200: sessionOut, ...errorResponses },
      },
    },
    async (req) => {
      const principal = device(req)
      const now = clock.now()
      const session = await db.monitoringSession.findUnique({ where: { id: req.params.sessionId } })
      if (!session || session.deviceId !== principal.deviceId) throw notFound('Session')
      if (session.status === 'ENDED') return session
      const requested = req.body.endedAt ? new Date(req.body.endedAt) : now
      const endedAt = new Date(Math.min(now.getTime(), Math.max(requested.getTime(), session.startedAt.getTime())))
      const updated = await db.$transaction(async (tx) => {
        const result = await tx.monitoringSession.updateMany({
          where: { id: session.id, status: 'ACTIVE' },
          data: { status: 'ENDED', endedAt, endReason: 'DEVICE_STOPPED' },
        })
        if (result.count)
          await audit(tx, { actorType: 'DEVICE', actorId: principal.deviceId, subjectId: session.subjectId, action: 'session.ended', targetType: 'session', targetId: session.id, requestId: req.id, metadata: { reason: 'DEVICE_STOPPED' } })
        return tx.monitoringSession.findUniqueOrThrow({ where: { id: session.id } })
      })
      bus.publish({ kind: 'subject', subjectId: session.subjectId, topic: 'status', type: 'session.ended', occurredAt: now.toISOString(), payload: { sessionId: session.id, reason: updated.endReason } })
      return updated
    },
  )

  r.post(
    '/v1/device/ingest',
    {
      config: deviceLimit,
      schema: {
        tags: ['device api'],
        summary: 'Upload a batch of derived observations, predictions and events',
        description:
          `Contract ${CONTRACT_VERSION} (docs/integration-contract.md). Schema violations reject the whole batch (400). ` +
          'Records failing semantic checks (timestamps, consent scope) are rejected individually and are not retryable. ' +
          'Records are idempotent on their client ids; a retried batchId with an identical body returns the stored result with replayed=true.',
        body: batchSchema,
        response: { 200: batchResult, ...errorResponses },
      },
    },
    async (req) => {
      const payloadHash = createHash('sha256').update(JSON.stringify(req.body)).digest('hex')
      return ingestBatch(app.deps, device(req), req.body, payloadHash)
    },
  )

  r.post(
    '/v1/device/baselines',
    {
      config: deviceLimit,
      schema: {
        tags: ['device api'],
        summary: 'Upload a personal baseline snapshot (summary statistics only)',
        body: baselineSchema,
        response: { 200: z.object({ id: uuid, duplicate: z.boolean() }), 201: z.object({ id: uuid, duplicate: z.boolean() }), ...errorResponses },
      },
    },
    async (req, reply) => {
      const principal = device(req)
      const body = req.body
      if (!supportedContract(body.contractVersion))
        throw unprocessable('unsupported_contract_version', `This server accepts contract ${CONTRACT_VERSION}`)
      const consent = await db.consentRecord.findFirst({ where: { subjectId: principal.subjectId, withdrawnAt: null } })
      if (!consent?.scopes.includes('baseline_snapshots'))
        throw new AppError(403, 'consent_required', 'Active consent with the baseline_snapshots scope is required')
      const now = clock.now()
      const skew = config.CLOCK_SKEW_SECONDS * 1000
      if (body.capturedAt.getTime() > now.getTime() + skew || body.capturedAt.getTime() < consent.grantedAt.getTime() - skew)
        throw unprocessable('invalid_timestamp', 'capturedAt is outside the consented period or in the future')
      if (body.sessionId) {
        const session = await db.monitoringSession.findUnique({ where: { id: body.sessionId }, select: { deviceId: true } })
        if (!session || session.deviceId !== principal.deviceId) throw notFound('Session')
      }
      const existing = await db.baselineSnapshot.findUnique({
        where: { subjectId_clientSnapshotId: { subjectId: principal.subjectId, clientSnapshotId: body.snapshotId } },
        select: { id: true },
      })
      if (existing) return reply.code(200).send({ id: existing.id, duplicate: true })
      try {
        const created = await db.baselineSnapshot.create({
          data: {
            subjectId: principal.subjectId,
            deviceId: principal.deviceId,
            sessionId: body.sessionId ?? null,
            clientSnapshotId: body.snapshotId,
            baselineVersion: body.baselineVersion,
            featureSchemaVersion: body.featureSchemaVersion,
            ruleVersion: body.ruleVersion ?? null,
            bucketIndex: body.bucketIndex,
            bucketHours: body.bucketHours,
            sampleCount: body.sampleCount,
            requiredSamples: body.requiredSamples,
            mature: body.mature,
            statistics: body.statistics,
            configuration: body.configuration,
            capturedAt: body.capturedAt,
          },
        })
        bus.publish({ kind: 'subject', subjectId: principal.subjectId, topic: 'status', type: 'baseline.snapshot', occurredAt: now.toISOString(), payload: { id: created.id, baselineVersion: created.baselineVersion, sampleCount: created.sampleCount, requiredSamples: created.requiredSamples, mature: created.mature } })
        return reply.code(201).send({ id: created.id, duplicate: false })
      } catch (error) {
        if (isUniqueViolation(error)) {
          const winner = await db.baselineSnapshot.findUniqueOrThrow({
            where: { subjectId_clientSnapshotId: { subjectId: principal.subjectId, clientSnapshotId: body.snapshotId } },
          })
          return reply.code(200).send({ id: winner.id, duplicate: true })
        }
        throw error
      }
    },
  )
}
