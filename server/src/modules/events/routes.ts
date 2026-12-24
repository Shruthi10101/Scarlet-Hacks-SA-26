import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { requireSubjectRole } from '../../lib/access.js'
import { audit } from '../../lib/audit.js'
import { account, authenticateAccount } from '../../lib/auth.js'
import { conflict, notFound } from '../../lib/errors.js'
import { cursorSchema, encodeCursor, errorResponses, limit, subjectParams, timeRange, uuid } from '../../lib/schemas.js'
import type { Prisma } from '../../generated/prisma/client.js'

const status = z.enum(['OPEN', 'ACKNOWLEDGED', 'RESOLVED'])
const label = z.enum(['OBSERVED', 'DISMISSED', 'UNCERTAIN'])
const reviewOut = z.object({ id: uuid, reviewerId: uuid.nullable(), label, note: z.string().nullable(), createdAt: z.date() })

export const eventOut = z.object({
  id: uuid,
  sessionId: uuid,
  subjectId: uuid,
  origin: z.enum(['REAL', 'SYNTHETIC_DEMO']),
  clientEventId: z.string(),
  eventType: z.string(),
  detector: z.object({ kind: z.enum(['RULE', 'MODEL']), id: z.string(), version: z.string() }),
  baselineVersion: z.string().nullable(),
  featureSchemaVersion: z.string().nullable(),
  predictionId: uuid.nullable(),
  startedAt: z.date(),
  endedAt: z.date(),
  observedValue: z.number().nullable(),
  referenceValue: z.number().nullable(),
  score: z.number().nullable(),
  scoreKind: z.enum(['CALIBRATED_PROBABILITY', 'UNCALIBRATED_SCORE', 'ROBUST_DEVIATION', 'NONE']),
  coverage: z.number().nullable(),
  trackingQuality: z.number().nullable(),
  summary: z.string().nullable(),
  evidence: z.unknown().nullable(),
  status,
  acknowledgedAt: z.date().nullable(),
  acknowledgedById: uuid.nullable(),
  resolvedAt: z.date().nullable(),
  resolvedById: uuid.nullable(),
  resolutionNote: z.string().nullable(),
  latestReview: reviewOut.nullable(),
  receivedAt: z.date(),
  updatedAt: z.date(),
})

const include = {
  session: { select: { subjectId: true, subject: { select: { origin: true } } } },
  reviews: { orderBy: { createdAt: 'desc' }, take: 1 },
} satisfies Prisma.BehavioralEventInclude

type EventRow = Prisma.BehavioralEventGetPayload<{ include: typeof include }>

export function presentEvent(row: EventRow) {
  const { session, reviews, detectorKind, detectorId, detectorVersion, ...rest } = row
  return {
    ...rest,
    subjectId: session.subjectId,
    origin: session.subject.origin,
    detector: { kind: detectorKind, id: detectorId, version: detectorVersion },
    latestReview: reviews[0] ?? null,
  }
}

export async function eventRoutes(app: FastifyInstance) {
  app.addHook('onRequest', authenticateAccount)
  const r = app.withTypeProvider<ZodTypeProvider>()
  const { db, clock, bus } = app.deps
  const eventParams = z.object({ eventId: uuid })

  async function load(eventId: string) {
    const row = await db.behavioralEvent.findUnique({ where: { id: eventId }, include })
    if (!row) throw notFound('Event')
    return row
  }

  function announce(row: EventRow, type: string, actorId: string) {
    bus.publish({
      kind: 'subject',
      subjectId: row.session.subjectId,
      topic: 'reviews',
      type,
      occurredAt: clock.now().toISOString(),
      payload: { eventId: row.id, status: row.status, latestReviewLabel: row.reviews[0]?.label ?? null, actorId },
    })
  }

  r.get(
    '/v1/subjects/:subjectId/events',
    {
      schema: {
        tags: ['events'],
        summary: 'Behavioral events for review, newest first',
        description: 'Events are experimental signals, not diagnoses or confirmed incidents. Scores are shown with their kind and are not thresholded by the server.',
        params: subjectParams,
        querystring: z.object({
          limit,
          cursor: cursorSchema.optional(),
          status: z.union([status, z.array(status)]).optional(),
          eventType: z.string().max(64).optional(),
          sessionId: uuid.optional(),
          ...timeRange,
        }),
        response: { 200: z.object({ events: z.array(eventOut), nextCursor: z.string().nullable() }), ...errorResponses },
      },
    },
    async (req) => {
      const { subjectId } = req.params
      await requireSubjectRole(db, account(req).accountId, subjectId, 'VIEWER')
      const q = req.query
      const statuses = q.status === undefined ? undefined : Array.isArray(q.status) ? q.status : [q.status]
      const rows = await db.behavioralEvent.findMany({
        where: {
          session: { subjectId },
          sessionId: q.sessionId,
          status: statuses ? { in: statuses } : undefined,
          eventType: q.eventType,
          endedAt: { gte: q.from, lte: q.to },
          ...(q.cursor ? { OR: [{ endedAt: { lt: q.cursor.time } }, { endedAt: q.cursor.time, id: { lt: q.cursor.id } }] } : {}),
        },
        include,
        orderBy: [{ endedAt: 'desc' }, { id: 'desc' }],
        take: q.limit + 1,
      })
      const pageRows = rows.slice(0, q.limit)
      const last = pageRows[pageRows.length - 1]
      return {
        events: pageRows.map(presentEvent),
        nextCursor: rows.length > q.limit && last ? encodeCursor(last.endedAt, last.id) : null,
      }
    },
  )

  r.get(
    '/v1/events/:eventId',
    {
      schema: {
        tags: ['events'],
        summary: 'Event with full review history',
        params: eventParams,
        response: { 200: eventOut.extend({ reviews: z.array(reviewOut) }), ...errorResponses },
      },
    },
    async (req) => {
      const row = await load(req.params.eventId)
      await requireSubjectRole(db, account(req).accountId, row.session.subjectId, 'VIEWER')
      const reviews = await db.eventReview.findMany({ where: { eventId: row.id }, orderBy: { createdAt: 'desc' } })
      return { ...presentEvent(row), reviews }
    },
  )

  r.post(
    '/v1/events/:eventId/acknowledge',
    {
      schema: {
        tags: ['events'],
        summary: 'Acknowledge an open event (caregiver)',
        description: 'Idempotent for ACKNOWLEDGED events; 409 if already resolved.',
        params: eventParams,
        response: { 200: eventOut, ...errorResponses },
      },
    },
    async (req) => {
      const actor = account(req).accountId
      const row = await load(req.params.eventId)
      await requireSubjectRole(db, actor, row.session.subjectId, 'CAREGIVER')
      if (row.status === 'ACKNOWLEDGED') return presentEvent(row)
      const now = clock.now()
      const updated = await db.$transaction(async (tx) => {
        // Conditional update: concurrent reviewers cannot regress a resolved event.
        const result = await tx.behavioralEvent.updateMany({
          where: { id: row.id, status: 'OPEN' },
          data: { status: 'ACKNOWLEDGED', acknowledgedAt: now, acknowledgedById: actor, updatedAt: now },
        })
        if (result.count === 0) {
          const current = await tx.behavioralEvent.findUniqueOrThrow({ where: { id: row.id }, select: { status: true } })
          if (current.status === 'RESOLVED') throw conflict('event_resolved', 'Event is already resolved')
        } else
          await audit(tx, { actorType: 'ACCOUNT', actorId: actor, subjectId: row.session.subjectId, action: 'event.acknowledged', targetType: 'event', targetId: row.id, requestId: req.id })
        return tx.behavioralEvent.findUniqueOrThrow({ where: { id: row.id }, include })
      })
      announce(updated, 'event.acknowledged', actor)
      return presentEvent(updated)
    },
  )

  r.post(
    '/v1/events/:eventId/resolve',
    {
      schema: {
        tags: ['events'],
        summary: 'Resolve an event (caregiver)',
        description: 'Optionally records a review label in the same transaction. Idempotent for RESOLVED events.',
        params: eventParams,
        body: z
          .object({ note: z.string().trim().max(1000).optional(), label: label.optional() })
          .strict()
          .default({}),
        response: { 200: eventOut, ...errorResponses },
      },
    },
    async (req) => {
      const actor = account(req).accountId
      const row = await load(req.params.eventId)
      await requireSubjectRole(db, actor, row.session.subjectId, 'CAREGIVER')
      if (row.status === 'RESOLVED') return presentEvent(row)
      const now = clock.now()
      const updated = await db.$transaction(async (tx) => {
        const result = await tx.behavioralEvent.updateMany({
          where: { id: row.id, status: { in: ['OPEN', 'ACKNOWLEDGED'] } },
          data: {
            status: 'RESOLVED',
            resolvedAt: now,
            resolvedById: actor,
            resolutionNote: req.body.note ?? null,
            updatedAt: now,
          },
        })
        if (result.count > 0) {
          if (req.body.label) await tx.eventReview.create({ data: { eventId: row.id, reviewerId: actor, label: req.body.label, createdAt: now } })
          await audit(tx, { actorType: 'ACCOUNT', actorId: actor, subjectId: row.session.subjectId, action: 'event.resolved', targetType: 'event', targetId: row.id, requestId: req.id, metadata: { label: req.body.label ?? null } })
        }
        return tx.behavioralEvent.findUniqueOrThrow({ where: { id: row.id }, include })
      })
      announce(updated, 'event.resolved', actor)
      return presentEvent(updated)
    },
  )

  r.post(
    '/v1/events/:eventId/reviews',
    {
      schema: {
        tags: ['events'],
        summary: 'Add caregiver feedback (caregiver)',
        description: 'OBSERVED: the caregiver saw the described behavior. DISMISSED: not what happened. UNCERTAIN: cannot tell. Reviews are append-only.',
        params: eventParams,
        body: z.object({ label, note: z.string().trim().max(1000).optional() }).strict(),
        response: { 201: reviewOut, ...errorResponses },
      },
    },
    async (req, reply) => {
      const actor = account(req).accountId
      const row = await load(req.params.eventId)
      await requireSubjectRole(db, actor, row.session.subjectId, 'CAREGIVER')
      const review = await db.$transaction(async (tx) => {
        const created = await tx.eventReview.create({
          data: { eventId: row.id, reviewerId: actor, label: req.body.label, note: req.body.note ?? null, createdAt: clock.now() },
        })
        await tx.behavioralEvent.update({ where: { id: row.id }, data: { updatedAt: clock.now() } })
        await audit(tx, { actorType: 'ACCOUNT', actorId: actor, subjectId: row.session.subjectId, action: 'event.reviewed', targetType: 'event', targetId: row.id, requestId: req.id, metadata: { label: created.label } })
        return created
      })
      announce({ ...row, reviews: [review] }, 'event.reviewed', actor)
      return reply.code(201).send(review)
    },
  )
}
