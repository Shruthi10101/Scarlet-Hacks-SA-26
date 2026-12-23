import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { requireSubjectRole } from '../../lib/access.js'
import { audit } from '../../lib/audit.js'
import { account, authenticateAccount } from '../../lib/auth.js'
import { notFound } from '../../lib/errors.js'
import { cursorSchema, encodeCursor, errorResponses, limit, subjectParams, timeRange, uuid } from '../../lib/schemas.js'
import { subjectStatus } from './status.js'

const nullableDate = z.date().nullable()
const scoreKind = z.enum(['CALIBRATED_PROBABILITY', 'UNCALIBRATED_SCORE', 'ROBUST_DEVIATION', 'NONE'])
const origin = z.enum(['REAL', 'SYNTHETIC_DEMO'])

export const statusOut = z.object({
  subjectId: uuid,
  evaluatedAt: z.date(),
  overall: z.enum(['OBSERVING', 'NOT_OBSERVING', 'UNAVAILABLE', 'NO_DEVICES', 'NO_CONSENT']),
  explanation: z.string(),
  consent: z.object({ active: z.boolean(), consentId: uuid.nullable(), scopes: z.array(z.string()), grantedAt: nullableDate }),
  latestObservationAt: nullableDate,
  devices: z.array(
    z.object({
      id: uuid,
      name: z.string(),
      availability: z.enum(['NEVER_CONNECTED', 'ONLINE', 'UNAVAILABLE', 'REVOKED']),
      meaning: z.string(),
      lastHeartbeatAt: nullableDate,
      trackingState: z.enum(['OBSERVED', 'UNAVAILABLE', 'PAUSED', 'IDLE']).nullable(),
      activeSession: z.object({ id: uuid, startedAt: z.date(), lastObservationAt: nullableDate, sourceKind: z.string() }).nullable(),
    }),
  ),
})

const sessionOut = z.object({
  id: uuid,
  deviceId: uuid,
  clientSessionId: z.string(),
  sourceKind: z.string(),
  status: z.enum(['ACTIVE', 'ENDED']),
  startedAt: z.date(),
  endedAt: nullableDate,
  endReason: z.string().nullable(),
  lastObservationAt: nullableDate,
})

const observationOut = z.object({
  id: uuid,
  sessionId: uuid,
  clientObservationId: z.string(),
  featureSchemaVersion: z.string(),
  startedAt: z.date(),
  endedAt: z.date(),
  mediaStartMs: z.number().nullable(),
  mediaEndMs: z.number().nullable(),
  coverage: z.number(),
  trackingQuality: z.number().nullable(),
  features: z.unknown(),
  receivedAt: z.date(),
})

const predictionOut = z.object({
  id: uuid,
  sessionId: uuid,
  clientPredictionId: z.string(),
  modelId: z.string(),
  modelVersion: z.string(),
  featureSchemaVersion: z.string(),
  label: z.string(),
  score: z.number().nullable(),
  scoreKind,
  startedAt: z.date(),
  endedAt: z.date(),
  coverage: z.number().nullable(),
  trackingQuality: z.number().nullable(),
  outputs: z.unknown().nullable(),
  receivedAt: z.date(),
})

const baselineOut = z.object({
  id: uuid,
  deviceId: uuid.nullable(),
  sessionId: uuid.nullable(),
  baselineVersion: z.string(),
  featureSchemaVersion: z.string(),
  ruleVersion: z.string().nullable(),
  bucketIndex: z.number().int(),
  bucketHours: z.number().int(),
  sampleCount: z.number().int(),
  requiredSamples: z.number().int(),
  mature: z.boolean(),
  statistics: z.unknown(),
  configuration: z.unknown().nullable(),
  capturedAt: z.date(),
  receivedAt: z.date(),
})

const page = <T extends z.ZodType>(item: T, key: string) =>
  z.object({ [key]: z.array(item), origin, nextCursor: z.string().nullable() })

const listQuery = z.object({ limit, cursor: cursorSchema.optional(), sessionId: uuid.optional(), ...timeRange })

/** Keyset predicate for (endedAt DESC, id DESC) ordering. */
function keyset(cursor: { time: Date; id: string } | undefined) {
  return cursor ? { OR: [{ endedAt: { lt: cursor.time } }, { endedAt: cursor.time, id: { lt: cursor.id } }] } : {}
}

function next<T extends { id: string; endedAt: Date }>(rows: T[], take: number): { rows: T[]; nextCursor: string | null } {
  if (rows.length <= take) return { rows, nextCursor: null }
  const pageRows = rows.slice(0, take)
  const last = pageRows[pageRows.length - 1]!
  return { rows: pageRows, nextCursor: encodeCursor(last.endedAt, last.id) }
}

export async function monitoringRoutes(app: FastifyInstance) {
  app.addHook('onRequest', authenticateAccount)
  const r = app.withTypeProvider<ZodTypeProvider>()
  const { db, clock, bus } = app.deps

  async function subjectOrigin(subjectId: string) {
    return (await db.subject.findUniqueOrThrow({ where: { id: subjectId }, select: { origin: true } })).origin
  }

  r.get(
    '/v1/subjects/:subjectId/status',
    {
      schema: {
        tags: ['monitoring'],
        summary: 'Current monitoring status',
        description: 'UNAVAILABLE means nothing is being observed and the person’s state is unknown. It never means safe.',
        params: subjectParams,
        response: { 200: statusOut, ...errorResponses },
      },
    },
    async (req) => {
      await requireSubjectRole(db, account(req).accountId, req.params.subjectId, 'VIEWER')
      return subjectStatus(app.deps, req.params.subjectId)
    },
  )

  r.get(
    '/v1/subjects/:subjectId/sessions',
    {
      schema: {
        tags: ['monitoring'],
        summary: 'Monitoring sessions, newest first',
        params: subjectParams,
        querystring: z.object({ limit, status: z.enum(['ACTIVE', 'ENDED']).optional() }),
        response: { 200: z.object({ sessions: z.array(sessionOut), origin }), ...errorResponses },
      },
    },
    async (req) => {
      await requireSubjectRole(db, account(req).accountId, req.params.subjectId, 'VIEWER')
      const sessions = await db.monitoringSession.findMany({
        where: { subjectId: req.params.subjectId, status: req.query.status },
        orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
        take: req.query.limit,
      })
      return { sessions, origin: await subjectOrigin(req.params.subjectId) }
    },
  )

  r.get(
    '/v1/sessions/:sessionId',
    {
      schema: {
        tags: ['monitoring'],
        summary: 'Session with record counts',
        params: z.object({ sessionId: uuid }),
        response: {
          200: sessionOut.extend({
            subjectId: uuid,
            counts: z.object({ observations: z.number().int(), predictions: z.number().int(), events: z.number().int() }),
          }),
          ...errorResponses,
        },
      },
    },
    async (req) => {
      const session = await db.monitoringSession.findUnique({
        where: { id: req.params.sessionId },
        include: { _count: { select: { observations: true, predictions: true, events: true } } },
      })
      if (!session) throw notFound('Session')
      await requireSubjectRole(db, account(req).accountId, session.subjectId, 'VIEWER')
      const { _count, ...rest } = session
      return { ...rest, counts: _count }
    },
  )

  r.post(
    '/v1/sessions/:sessionId/end',
    {
      schema: {
        tags: ['monitoring'],
        summary: 'Stop a monitoring session remotely (caregiver)',
        description: 'The device learns of it from its next heartbeat (activeSessionId becomes null).',
        params: z.object({ sessionId: uuid }),
        response: { 200: sessionOut, ...errorResponses },
      },
    },
    async (req) => {
      const actor = account(req).accountId
      const session = await db.monitoringSession.findUnique({ where: { id: req.params.sessionId } })
      if (!session) throw notFound('Session')
      await requireSubjectRole(db, actor, session.subjectId, 'CAREGIVER')
      if (session.status === 'ENDED') return session
      const now = clock.now()
      const updated = await db.$transaction(async (tx) => {
        const result = await tx.monitoringSession.updateMany({
          where: { id: session.id, status: 'ACTIVE' },
          data: { status: 'ENDED', endedAt: now, endReason: 'USER_STOPPED' },
        })
        if (result.count)
          await audit(tx, { actorType: 'ACCOUNT', actorId: actor, subjectId: session.subjectId, action: 'session.ended', targetType: 'session', targetId: session.id, requestId: req.id, metadata: { reason: 'USER_STOPPED' } })
        return tx.monitoringSession.findUniqueOrThrow({ where: { id: session.id } })
      })
      bus.publish({ kind: 'subject', subjectId: session.subjectId, topic: 'status', type: 'session.ended', occurredAt: now.toISOString(), payload: { sessionId: session.id, reason: updated.endReason } })
      return updated
    },
  )

  r.get(
    '/v1/subjects/:subjectId/observations',
    {
      schema: {
        tags: ['monitoring'],
        summary: 'Derived observations, ordered by window end (newest first)',
        description: 'Ordering uses the window time reported by the device, so late or out-of-order uploads appear in their true position.',
        params: subjectParams,
        querystring: listQuery,
        response: { 200: page(observationOut, 'observations'), ...errorResponses },
      },
    },
    async (req) => {
      const { subjectId } = req.params
      await requireSubjectRole(db, account(req).accountId, subjectId, 'VIEWER')
      const q = req.query
      const rows = await db.observation.findMany({
        where: {
          session: { subjectId },
          sessionId: q.sessionId,
          endedAt: { gte: q.from, lte: q.to },
          ...keyset(q.cursor),
        },
        orderBy: [{ endedAt: 'desc' }, { id: 'desc' }],
        take: q.limit + 1,
      })
      const { rows: observations, nextCursor } = next(rows, q.limit)
      return { observations, nextCursor, origin: await subjectOrigin(subjectId) }
    },
  )

  r.get(
    '/v1/subjects/:subjectId/predictions',
    {
      schema: {
        tags: ['monitoring'],
        summary: 'Model predictions as reported (scores are not thresholded)',
        params: subjectParams,
        querystring: listQuery.extend({ modelId: z.string().max(64).optional() }),
        response: { 200: page(predictionOut, 'predictions'), ...errorResponses },
      },
    },
    async (req) => {
      const { subjectId } = req.params
      await requireSubjectRole(db, account(req).accountId, subjectId, 'VIEWER')
      const q = req.query
      const rows = await db.modelPrediction.findMany({
        where: {
          session: { subjectId },
          sessionId: q.sessionId,
          modelId: q.modelId,
          endedAt: { gte: q.from, lte: q.to },
          ...keyset(q.cursor),
        },
        orderBy: [{ endedAt: 'desc' }, { id: 'desc' }],
        take: q.limit + 1,
      })
      const { rows: predictions, nextCursor } = next(rows, q.limit)
      return { predictions, nextCursor, origin: await subjectOrigin(subjectId) }
    },
  )

  r.get(
    '/v1/subjects/:subjectId/baselines',
    {
      schema: {
        tags: ['monitoring'],
        summary: 'Personal baseline snapshots, newest first',
        params: subjectParams,
        querystring: z.object({ limit, baselineVersion: z.string().max(96).optional() }),
        response: { 200: z.object({ baselines: z.array(baselineOut), origin }), ...errorResponses },
      },
    },
    async (req) => {
      const { subjectId } = req.params
      await requireSubjectRole(db, account(req).accountId, subjectId, 'VIEWER')
      const baselines = await db.baselineSnapshot.findMany({
        where: { subjectId, baselineVersion: req.query.baselineVersion },
        orderBy: [{ capturedAt: 'desc' }, { id: 'desc' }],
        take: req.query.limit,
      })
      return { baselines, origin: await subjectOrigin(subjectId) }
    },
  )
}
