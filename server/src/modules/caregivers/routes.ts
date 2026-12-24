import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { requireSubjectRole } from '../../lib/access.js'
import { audit } from '../../lib/audit.js'
import { account, authenticateAccount } from '../../lib/auth.js'
import { hashToken, newToken } from '../../lib/crypto.js'
import { conflict, forbidden, notFound } from '../../lib/errors.js'
import { errorResponses, subjectParams, uuid } from '../../lib/schemas.js'
import type { Tx } from '../../lib/db.js'

const role = z.enum(['OWNER', 'CAREGIVER', 'VIEWER'])
const memberOut = z.object({ accountId: uuid, displayName: z.string(), role, createdAt: z.date() })
const invitationOut = z.object({
  id: uuid,
  role,
  expiresAt: z.date(),
  createdAt: z.date(),
  acceptedAt: z.date().nullable(),
  revokedAt: z.date().nullable(),
})

async function assertNotLastOwner(tx: Tx, subjectId: string, accountId: string) {
  const owners = await tx.subjectMembership.count({ where: { subjectId, role: 'OWNER', accountId: { not: accountId } } })
  if (owners === 0) throw conflict('last_owner', 'A subject must keep at least one owner. Delete the subject instead.')
}

export async function caregiverRoutes(app: FastifyInstance) {
  app.addHook('onRequest', authenticateAccount)
  const r = app.withTypeProvider<ZodTypeProvider>()
  const { db, clock, bus } = app.deps
  const memberParams = subjectParams.extend({ accountId: uuid })

  r.get(
    '/v1/subjects/:subjectId/members',
    {
      schema: {
        tags: ['caregivers'],
        summary: 'List caregivers with access to the subject',
        params: subjectParams,
        response: { 200: z.object({ members: z.array(memberOut) }), ...errorResponses },
      },
    },
    async (req) => {
      await requireSubjectRole(db, account(req).accountId, req.params.subjectId, 'VIEWER')
      const rows = await db.subjectMembership.findMany({
        where: { subjectId: req.params.subjectId },
        include: { account: { select: { displayName: true } } },
        orderBy: { createdAt: 'asc' },
      })
      return { members: rows.map((m) => ({ accountId: m.accountId, displayName: m.account.displayName, role: m.role, createdAt: m.createdAt })) }
    },
  )

  r.patch(
    '/v1/subjects/:subjectId/members/:accountId',
    {
      schema: {
        tags: ['caregivers'],
        summary: "Change a member's role (owner)",
        params: memberParams,
        body: z.object({ role }),
        response: { 200: memberOut, ...errorResponses },
      },
    },
    async (req) => {
      const actor = account(req).accountId
      const { subjectId, accountId } = req.params
      await requireSubjectRole(db, actor, subjectId, 'OWNER')
      const updated = await db.$transaction(async (tx) => {
        const current = await tx.subjectMembership.findUnique({ where: { subjectId_accountId: { subjectId, accountId } } })
        if (!current) throw notFound('Member')
        if (current.role === 'OWNER' && req.body.role !== 'OWNER') await assertNotLastOwner(tx, subjectId, accountId)
        const row = await tx.subjectMembership.update({
          where: { subjectId_accountId: { subjectId, accountId } },
          data: { role: req.body.role },
          include: { account: { select: { displayName: true } } },
        })
        await audit(tx, { actorType: 'ACCOUNT', actorId: actor, subjectId, action: 'member.role_changed', targetType: 'account', targetId: accountId, requestId: req.id, metadata: { from: current.role, to: req.body.role } })
        return row
      })
      return { accountId: updated.accountId, displayName: updated.account.displayName, role: updated.role, createdAt: updated.createdAt }
    },
  )

  r.delete(
    '/v1/subjects/:subjectId/members/:accountId',
    {
      schema: {
        tags: ['caregivers'],
        summary: 'Remove a member (owner) or leave a subject (self)',
        params: memberParams,
        response: { 204: z.null(), ...errorResponses },
      },
    },
    async (req, reply) => {
      const actor = account(req).accountId
      const { subjectId, accountId } = req.params
      const actorRole = await requireSubjectRole(db, actor, subjectId, 'VIEWER')
      if (actor !== accountId && actorRole !== 'OWNER') throw forbidden()
      await db.$transaction(async (tx) => {
        const current = await tx.subjectMembership.findUnique({ where: { subjectId_accountId: { subjectId, accountId } } })
        if (!current) throw notFound('Member')
        if (current.role === 'OWNER') await assertNotLastOwner(tx, subjectId, accountId)
        await tx.subjectMembership.delete({ where: { subjectId_accountId: { subjectId, accountId } } })
        await tx.notificationPreference.deleteMany({ where: { subjectId, accountId } })
        await audit(tx, { actorType: 'ACCOUNT', actorId: actor, subjectId, action: actor === accountId ? 'member.left' : 'member.removed', targetType: 'account', targetId: accountId, requestId: req.id })
      })
      bus.publish({ kind: 'control', action: 'membership_revoked', accountId, subjectId })
      return reply.code(204).send(null)
    },
  )

  r.post(
    '/v1/subjects/:subjectId/invitations',
    {
      schema: {
        tags: ['caregivers'],
        summary: 'Create a single-use caregiver invitation (owner)',
        description: 'Returns an invitation token once. Share it out of band; the invitee redeems it with POST /v1/invitations/accept.',
        params: subjectParams,
        body: z.object({ role: role.default('CAREGIVER'), expiresInHours: z.number().int().min(1).max(168).default(72) }),
        response: { 201: z.object({ invitation: invitationOut, token: z.string() }), ...errorResponses },
      },
    },
    async (req, reply) => {
      const actor = account(req).accountId
      await requireSubjectRole(db, actor, req.params.subjectId, 'OWNER')
      const token = newToken('sci')
      const invitation = await db.$transaction(async (tx) => {
        const row = await tx.caregiverInvitation.create({
          data: {
            subjectId: req.params.subjectId,
            role: req.body.role,
            tokenHash: hashToken(token),
            invitedById: actor,
            expiresAt: new Date(clock.now().getTime() + req.body.expiresInHours * 3_600_000),
          },
        })
        await audit(tx, { actorType: 'ACCOUNT', actorId: actor, subjectId: req.params.subjectId, action: 'invitation.created', targetType: 'invitation', targetId: row.id, requestId: req.id, metadata: { role: row.role } })
        return row
      })
      return reply.code(201).send({ invitation, token })
    },
  )

  r.get(
    '/v1/subjects/:subjectId/invitations',
    {
      schema: {
        tags: ['caregivers'],
        summary: 'List invitations (owner)',
        params: subjectParams,
        response: { 200: z.object({ invitations: z.array(invitationOut) }), ...errorResponses },
      },
    },
    async (req) => {
      await requireSubjectRole(db, account(req).accountId, req.params.subjectId, 'OWNER')
      return { invitations: await db.caregiverInvitation.findMany({ where: { subjectId: req.params.subjectId }, orderBy: { createdAt: 'desc' }, take: 100 }) }
    },
  )

  r.delete(
    '/v1/subjects/:subjectId/invitations/:invitationId',
    {
      schema: {
        tags: ['caregivers'],
        summary: 'Revoke a pending invitation (owner)',
        params: subjectParams.extend({ invitationId: uuid }),
        response: { 204: z.null(), ...errorResponses },
      },
    },
    async (req, reply) => {
      const actor = account(req).accountId
      await requireSubjectRole(db, actor, req.params.subjectId, 'OWNER')
      const result = await db.caregiverInvitation.updateMany({
        where: { id: req.params.invitationId, subjectId: req.params.subjectId, acceptedAt: null, revokedAt: null },
        data: { revokedAt: clock.now() },
      })
      if (result.count === 0) throw notFound('Pending invitation')
      await audit(db, { actorType: 'ACCOUNT', actorId: actor, subjectId: req.params.subjectId, action: 'invitation.revoked', targetType: 'invitation', targetId: req.params.invitationId, requestId: req.id })
      return reply.code(204).send(null)
    },
  )

  r.post(
    '/v1/invitations/accept',
    {
      config: { rateLimit: { max: app.deps.config.RATE_LIMIT_AUTH_PER_MINUTE, timeWindow: '1 minute' } },
      schema: {
        tags: ['caregivers'],
        summary: 'Accept a caregiver invitation',
        body: z.object({ token: z.string().min(10).max(200) }),
        response: { 200: z.object({ subjectId: uuid, role }), ...errorResponses },
      },
    },
    async (req) => {
      const actor = account(req).accountId
      const now = clock.now()
      return db.$transaction(async (tx) => {
        const invitation = await tx.caregiverInvitation.findUnique({ where: { tokenHash: hashToken(req.body.token) } })
        if (!invitation || invitation.revokedAt || invitation.acceptedAt || invitation.expiresAt <= now)
          throw notFound('Valid invitation')
        const existing = await tx.subjectMembership.findUnique({
          where: { subjectId_accountId: { subjectId: invitation.subjectId, accountId: actor } },
        })
        if (existing) throw conflict('already_member', 'You already have access to this subject')
        // Conditional update guards against two concurrent redemptions.
        const claimed = await tx.caregiverInvitation.updateMany({
          where: { id: invitation.id, acceptedAt: null, revokedAt: null },
          data: { acceptedAt: now, acceptedById: actor },
        })
        if (claimed.count === 0) throw notFound('Valid invitation')
        await tx.subjectMembership.create({
          data: { subjectId: invitation.subjectId, accountId: actor, role: invitation.role, grantedById: invitation.invitedById },
        })
        await audit(tx, { actorType: 'ACCOUNT', actorId: actor, subjectId: invitation.subjectId, action: 'invitation.accepted', targetType: 'invitation', targetId: invitation.id, requestId: req.id, metadata: { role: invitation.role } })
        return { subjectId: invitation.subjectId, role: invitation.role }
      })
    },
  )
}
