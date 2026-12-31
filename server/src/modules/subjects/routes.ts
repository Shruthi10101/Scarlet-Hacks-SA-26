import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { requireSubjectRole, requireVerifiedEmail } from '../../lib/access.js'
import { audit } from '../../lib/audit.js'
import { account, authenticateAccount } from '../../lib/auth.js'
import { notFound, quotaExceeded } from '../../lib/errors.js'
import { retryTransaction, withSubject } from '../../lib/locks.js'
import { errorResponses, subjectParams, uuid } from '../../lib/schemas.js'
import { dataKinds, deleteSubject, deleteSubjectData } from '../privacy/service.js'

export const timezone = z
  .string()
  .max(64)
  .refine((tz) => {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz })
      return true
    } catch {
      return false
    }
  }, 'Unknown IANA time zone')

const roleEnum = z.enum(['OWNER', 'CAREGIVER', 'VIEWER'])

export const subjectOut = z.object({
  id: uuid,
  displayName: z.string(),
  timezone: z.string(),
  retentionDays: z.number().int(),
  origin: z.enum(['REAL', 'SYNTHETIC_DEMO']).describe('SYNTHETIC_DEMO marks seeded demonstration data'),
  role: roleEnum,
  activeConsent: z
    .object({ id: uuid, basis: z.string(), policyVersion: z.string(), scopes: z.array(z.string()), grantedAt: z.date() })
    .nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
})

const subjectInclude = (accountId: string) =>
  ({
    memberships: { where: { accountId }, select: { role: true } },
    consents: { where: { withdrawnAt: null }, take: 1 },
  }) as const

type SubjectRow = {
  id: string
  displayName: string
  timezone: string
  retentionDays: number
  origin: 'REAL' | 'SYNTHETIC_DEMO'
  createdAt: Date
  updatedAt: Date
  memberships: { role: 'OWNER' | 'CAREGIVER' | 'VIEWER' }[]
  consents: { id: string; basis: string; policyVersion: string; scopes: string[]; grantedAt: Date }[]
}

function present(row: SubjectRow) {
  const { memberships, consents, ...rest } = row
  return { ...rest, role: memberships[0]?.role ?? 'VIEWER', activeConsent: consents[0] ?? null }
}

export async function subjectRoutes(app: FastifyInstance) {
  app.addHook('onRequest', authenticateAccount)
  const r = app.withTypeProvider<ZodTypeProvider>()
  const { db } = app.deps

  r.post(
    '/v1/subjects',
    {
      schema: {
        tags: ['subjects'],
        summary: 'Create a monitored subject profile',
        description: 'Use an alias as displayName. The creator becomes OWNER. No observations are accepted until consent is recorded.',
        body: z.object({
          displayName: z.string().trim().min(1).max(80),
          timezone: timezone.default('UTC'),
          retentionDays: z.number().int().min(1).max(365).default(30),
        }),
        response: { 201: subjectOut, ...errorResponses },
      },
    },
    async (req, reply) => {
      const { accountId } = account(req)
      const { config } = app.deps
      await requireVerifiedEmail(db, config.REQUIRE_VERIFIED_EMAIL, accountId)
      const created = await retryTransaction(() => db.$transaction(async (tx) => {
        // Lock the account row so concurrent creations cannot exceed the quota.
        const locked = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "accounts" WHERE "id" = ${accountId}::uuid FOR NO KEY UPDATE`
        if (!locked[0]) throw notFound('Account')
        const owned = await tx.subjectMembership.count({ where: { accountId, role: 'OWNER' } })
        if (owned >= config.QUOTA_SUBJECTS_PER_ACCOUNT)
          throw quotaExceeded('subjects_per_account', config.QUOTA_SUBJECTS_PER_ACCOUNT, 'You have reached the maximum number of subjects')
        const subject = await tx.subject.create({
          data: { ...req.body, origin: 'REAL', createdById: accountId, memberships: { create: { accountId, role: 'OWNER' } } },
          include: subjectInclude(accountId),
        })
        await audit(tx, { actorType: 'ACCOUNT', actorId: accountId, subjectId: subject.id, action: 'subject.created', targetType: 'subject', targetId: subject.id, requestId: req.id })
        return subject
      }))
      return reply.code(201).send(present(created))
    },
  )

  r.get(
    '/v1/subjects',
    {
      schema: {
        tags: ['subjects'],
        summary: 'List subjects you can access',
        response: { 200: z.object({ subjects: z.array(subjectOut) }), ...errorResponses },
      },
    },
    async (req) => {
      const { accountId } = account(req)
      const rows = await db.subject.findMany({
        where: { memberships: { some: { accountId } } },
        include: subjectInclude(accountId),
        orderBy: { createdAt: 'asc' },
      })
      return { subjects: rows.map(present) }
    },
  )

  r.get(
    '/v1/subjects/:subjectId',
    { schema: { tags: ['subjects'], summary: 'Get a subject', params: subjectParams, response: { 200: subjectOut, ...errorResponses } } },
    async (req) => {
      const { accountId } = account(req)
      await requireSubjectRole(db, accountId, req.params.subjectId, 'VIEWER')
      return present(await db.subject.findUniqueOrThrow({ where: { id: req.params.subjectId }, include: subjectInclude(accountId) }))
    },
  )

  r.patch(
    '/v1/subjects/:subjectId',
    {
      schema: {
        tags: ['subjects'],
        summary: 'Update subject profile or retention (owner)',
        params: subjectParams,
        body: z
          .object({
            displayName: z.string().trim().min(1).max(80),
            timezone,
            retentionDays: z.number().int().min(1).max(365),
          })
          .partial()
          .refine((b) => Object.keys(b).length > 0, 'No fields to update'),
        response: { 200: subjectOut, ...errorResponses },
      },
    },
    async (req) => {
      const { accountId } = account(req)
      const updated = await withSubject(db, req.params.subjectId, accountId, 'OWNER', 'update', async (tx) => {
        const row = await tx.subject.update({ where: { id: req.params.subjectId }, data: req.body, include: subjectInclude(accountId) })
        await audit(tx, { actorType: 'ACCOUNT', actorId: accountId, subjectId: row.id, action: 'subject.updated', requestId: req.id, metadata: { fields: Object.keys(req.body) } })
        return row
      })
      return present(updated)
    },
  )

  r.delete(
    '/v1/subjects/:subjectId',
    {
      schema: {
        tags: ['subjects', 'privacy'],
        summary: 'Delete a subject and all derived data (owner)',
        description: 'Cascades to consent records, devices, sessions, observations, predictions, events, reviews and baselines. Irreversible.',
        params: subjectParams,
        response: { 204: z.null(), ...errorResponses },
      },
    },
    async (req, reply) => {
      const { accountId } = account(req)
      await deleteSubject(app.deps, req.params.subjectId, accountId, req.id)
      return reply.code(204).send(null)
    },
  )

  r.post(
    '/v1/subjects/:subjectId/data-deletions',
    {
      schema: {
        tags: ['privacy'],
        summary: 'Delete selected derived data for a subject (owner)',
        params: subjectParams,
        body: z.object({
          kinds: z.array(z.enum(dataKinds)).min(1).transform((k) => [...new Set(k)]),
          before: z.coerce.date().optional().describe('Only delete records that ended before this time'),
        }),
        response: { 200: z.object({ deleted: z.record(z.string(), z.number().int()) }), ...errorResponses },
      },
    },
    async (req) => {
      const { accountId } = account(req)
      const deleted = await deleteSubjectData(app.deps, req.params.subjectId, req.body.kinds, req.body.before, accountId, req.id)
      return { deleted }
    },
  )
}
