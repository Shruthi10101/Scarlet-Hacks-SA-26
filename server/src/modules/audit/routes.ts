import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { requireSubjectRole } from '../../lib/access.js'
import { account, authenticateAccount } from '../../lib/auth.js'
import { errorResponses, subjectParams } from '../../lib/schemas.js'

const entry = z.object({
  id: z.string(),
  occurredAt: z.date(),
  actorType: z.enum(['ACCOUNT', 'DEVICE', 'SYSTEM']),
  actorId: z.string().nullable(),
  subjectId: z.string().nullable(),
  action: z.string(),
  targetType: z.string().nullable(),
  targetId: z.string().nullable(),
  requestId: z.string().nullable(),
  metadata: z.unknown().nullable(),
})
const query = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(100),
  before: z.string().regex(/^\d+$/).optional().describe('Return entries with id lower than this'),
})
const present = (rows: { id: bigint }[]) => rows.map((r) => ({ ...r, id: r.id.toString() }))

export async function auditRoutes(app: FastifyInstance) {
  app.addHook('onRequest', authenticateAccount)
  const r = app.withTypeProvider<ZodTypeProvider>()
  const { db } = app.deps

  r.get(
    '/v1/subjects/:subjectId/audit',
    {
      schema: {
        tags: ['audit'],
        summary: 'Audit trail for a subject (owner)',
        params: subjectParams,
        querystring: query,
        response: { 200: z.object({ entries: z.array(entry) }), ...errorResponses },
      },
    },
    async (req) => {
      await requireSubjectRole(db, account(req).accountId, req.params.subjectId, 'OWNER')
      const rows = await db.auditLog.findMany({
        where: { subjectId: req.params.subjectId, id: req.query.before ? { lt: BigInt(req.query.before) } : undefined },
        orderBy: { id: 'desc' },
        take: req.query.limit,
      })
      return { entries: present(rows) as z.infer<typeof entry>[] }
    },
  )

  r.get(
    '/v1/me/audit',
    {
      schema: {
        tags: ['audit'],
        summary: 'Actions performed by your account',
        querystring: query,
        response: { 200: z.object({ entries: z.array(entry) }), ...errorResponses },
      },
    },
    async (req) => {
      const rows = await db.auditLog.findMany({
        where: { actorId: account(req).accountId, id: req.query.before ? { lt: BigInt(req.query.before) } : undefined },
        orderBy: { id: 'desc' },
        take: req.query.limit,
      })
      return { entries: present(rows) as z.infer<typeof entry>[] }
    },
  )
}
