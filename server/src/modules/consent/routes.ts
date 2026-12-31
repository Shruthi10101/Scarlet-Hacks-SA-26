import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { requireSubjectRole } from '../../lib/access.js'
import { audit } from '../../lib/audit.js'
import { account, authenticateAccount } from '../../lib/auth.js'
import { conflict, isUniqueViolation, notFound } from '../../lib/errors.js'
import { errorResponses, subjectParams, uuid } from '../../lib/schemas.js'
import { withSubject } from '../../lib/locks.js'
import { dataKinds, deleteSubjectDataTx } from '../privacy/service.js'

/** Each kind of derived data requires its own consent scope. */
export const consentScopes = ['derived_observations', 'model_predictions', 'behavioral_events', 'baseline_snapshots'] as const
export type ConsentScope = (typeof consentScopes)[number]

const consentOut = z.object({
  id: uuid,
  basis: z.enum(['SELF', 'AUTHORIZED_REPRESENTATIVE', 'DEMONSTRATION']),
  policyVersion: z.string(),
  scopes: z.array(z.string()),
  grantedAt: z.date(),
  withdrawnAt: z.date().nullable(),
  active: z.boolean(),
})

const present = (c: { withdrawnAt: Date | null } & Omit<z.infer<typeof consentOut>, 'active'>) => ({ ...c, active: c.withdrawnAt === null })

export async function consentRoutes(app: FastifyInstance) {
  app.addHook('onRequest', authenticateAccount)
  const r = app.withTypeProvider<ZodTypeProvider>()
  const { db, clock, bus } = app.deps

  r.post(
    '/v1/subjects/:subjectId/consents',
    {
      schema: {
        tags: ['consent'],
        summary: 'Record explicit consent to send derived observations (owner)',
        description:
          'basis SELF: the monitored adult consents for themselves. AUTHORIZED_REPRESENTATIVE: the owner attests they are authorised to consent on the subject’s behalf. ' +
          'This record documents the attestation; it is not a legal determination. Raw video is never accepted.',
        params: subjectParams,
        body: z.object({
          basis: z.enum(['SELF', 'AUTHORIZED_REPRESENTATIVE']),
          policyVersion: z.string().trim().min(1).max(40),
          scopes: z.array(z.enum(consentScopes)).min(1).transform((s) => [...new Set(s)]),
          attestation: z.literal(true).describe('Must be true: the caller confirms consent was obtained'),
        }),
        response: { 201: consentOut, ...errorResponses },
      },
    },
    async (req, reply) => {
      const actor = account(req).accountId
      const { subjectId } = req.params
      try {
        const consent = await withSubject(db, subjectId, actor, 'OWNER', 'update', async (tx) => {
          const row = await tx.consentRecord.create({
            data: { subjectId, basis: req.body.basis, policyVersion: req.body.policyVersion, scopes: req.body.scopes, grantedById: actor, grantedAt: clock.now() },
          })
          await audit(tx, { actorType: 'ACCOUNT', actorId: actor, subjectId, action: 'consent.granted', targetType: 'consent', targetId: row.id, requestId: req.id, metadata: { basis: row.basis, scopes: row.scopes, policyVersion: row.policyVersion } })
          return row
        })
        bus.publish({ kind: 'subject', subjectId, topic: 'status', type: 'consent.granted', occurredAt: consent.grantedAt.toISOString(), payload: { consentId: consent.id, scopes: consent.scopes } })
        return reply.code(201).send(present(consent))
      } catch (error) {
        if (isUniqueViolation(error)) throw conflict('consent_active', 'An active consent exists. Withdraw it before recording a new one.')
        throw error
      }
    },
  )

  r.get(
    '/v1/subjects/:subjectId/consents',
    {
      schema: {
        tags: ['consent'],
        summary: 'Consent history',
        params: subjectParams,
        response: { 200: z.object({ consents: z.array(consentOut) }), ...errorResponses },
      },
    },
    async (req) => {
      await requireSubjectRole(db, account(req).accountId, req.params.subjectId, 'VIEWER')
      const rows = await db.consentRecord.findMany({ where: { subjectId: req.params.subjectId }, orderBy: { grantedAt: 'desc' } })
      return { consents: rows.map(present) }
    },
  )

  r.post(
    '/v1/subjects/:subjectId/consents/:consentId/withdraw',
    {
      schema: {
        tags: ['consent', 'privacy'],
        summary: 'Withdraw consent (owner)',
        description: 'Immediately ends active monitoring sessions and rejects further ingestion. Optionally deletes all derived data.',
        params: subjectParams.extend({ consentId: uuid }),
        body: z.object({ deleteData: z.boolean().default(false) }).default({ deleteData: false }),
        response: { 200: z.object({ consent: consentOut, endedSessions: z.number().int(), deleted: z.record(z.string(), z.number().int()).nullable() }), ...errorResponses },
      },
    },
    async (req) => {
      const actor = account(req).accountId
      const { subjectId, consentId } = req.params
      const now = clock.now()
      // One transaction: withdrawal, ending sessions and the optional deletion
      // commit together or not at all. The consent UPDATE waits for in-flight
      // ingestion (which holds FOR SHARE on this consent row) to commit, so that
      // data is ended or deleted here, and later batches see the withdrawal.
      const { consent, endedSessions, deleted } = await withSubject(db, subjectId, actor, 'OWNER', 'update', async (tx) => {
        const updated = await tx.consentRecord.updateMany({
          where: { id: consentId, subjectId, withdrawnAt: null },
          data: { withdrawnAt: now, withdrawnById: actor },
        })
        if (updated.count === 0) throw notFound('Active consent')
        const ended = await tx.monitoringSession.updateMany({
          where: { subjectId, status: 'ACTIVE' },
          data: { status: 'ENDED', endedAt: now, endReason: 'CONSENT_WITHDRAWN' },
        })
        await audit(tx, { actorType: 'ACCOUNT', actorId: actor, subjectId, action: 'consent.withdrawn', targetType: 'consent', targetId: consentId, requestId: req.id, metadata: { endedSessions: ended.count, deleteData: req.body.deleteData } })
        let deleted: Record<string, number> | null = null
        if (req.body.deleteData) {
          // In-flight ingestion holds FOR SHARE on the consent row, so the UPDATE
          // above already waited for it: nothing can be committed after this.
          deleted = await deleteSubjectDataTx(tx, subjectId, dataKinds, undefined, actor, req.id)
        }
        return { consent: await tx.consentRecord.findUniqueOrThrow({ where: { id: consentId } }), endedSessions: ended.count, deleted }
      })
      bus.publish({ kind: 'subject', subjectId, topic: 'status', type: 'consent.withdrawn', occurredAt: now.toISOString(), payload: { consentId, endedSessions } })
      return { consent: present(consent), endedSessions, deleted }
    },
  )
}
