import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { audit } from '../../lib/audit.js'
import { account, authenticateAccount } from '../../lib/auth.js'
import { hashToken, newToken } from '../../lib/crypto.js'
import type { Tx } from '../../lib/db.js'
import { AppError, conflict, isUniqueViolation, notFound, unauthorized } from '../../lib/errors.js'
import { errorResponses, uuid } from '../../lib/schemas.js'
import { deleteAccount } from '../privacy/service.js'

export const email = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .pipe(z.email({ message: 'Invalid email address' }))

/** Length-based policy (NIST SP 800-63B style); no composition rules. */
export const password = z
  .string()
  .min(12, 'Password must be at least 12 characters')
  .max(128, 'Password must be at most 128 characters')

const displayName = z.string().trim().min(1).max(80)

const accountOut = z.object({
  id: uuid,
  email: z.string(),
  displayName: z.string(),
  createdAt: z.date(),
})

const sessionOut = z.object({
  token: z.string().describe('Opaque bearer token. Shown once; store securely.'),
  expiresAt: z.date(),
})

const authOut = z.object({ account: accountOut, session: sessionOut })

function userAgent(req: FastifyRequest): string | null {
  const ua = req.headers['user-agent']
  return typeof ua === 'string' ? ua.slice(0, 200) : null
}

async function createSession(tx: Tx, req: FastifyRequest, accountId: string) {
  const { clock, config } = req.server.deps
  const token = newToken('scs')
  const now = clock.now()
  const expiresAt = new Date(now.getTime() + config.SESSION_TTL_HOURS * 3_600_000)
  await tx.authSession.create({
    data: { accountId, tokenHash: hashToken(token), userAgent: userAgent(req), createdAt: now, lastSeenAt: now, expiresAt },
  })
  return { token, expiresAt }
}

export async function authRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>()
  const { db, hasher, clock, config, bus } = app.deps
  const authLimit = { rateLimit: { max: config.RATE_LIMIT_AUTH_PER_MINUTE, timeWindow: '1 minute' } }

  r.post(
    '/v1/auth/register',
    {
      config: authLimit,
      schema: {
        tags: ['auth'],
        summary: 'Create an account and start a session',
        body: z.object({ email, password, displayName }),
        response: { 201: authOut, ...errorResponses },
      },
    },
    async (req, reply) => {
      const { email, password, displayName } = req.body
      if (password.toLowerCase().includes(email.split('@')[0] ?? email))
        throw new AppError(400, 'weak_password', 'Password must not contain the email name')
      const passwordHash = await hasher.hash(password)
      try {
        const result = await db.$transaction(async (tx) => {
          const created = await tx.account.create({ data: { email, passwordHash, displayName } })
          const session = await createSession(tx, req, created.id)
          await audit(tx, { actorType: 'ACCOUNT', actorId: created.id, action: 'account.registered', requestId: req.id })
          return { account: created, session }
        })
        return reply.code(201).send(result)
      } catch (error) {
        if (isUniqueViolation(error)) throw conflict('email_taken', 'An account with this email already exists')
        throw error
      }
    },
  )

  r.post(
    '/v1/auth/login',
    {
      config: authLimit,
      schema: {
        tags: ['auth'],
        summary: 'Exchange email and password for a session token',
        body: z.object({ email, password: z.string().min(1).max(128) }),
        response: { 200: authOut, ...errorResponses },
      },
    },
    async (req) => {
      const found = await db.account.findUnique({ where: { email: req.body.email } })
      if (!found) {
        await hasher.dummyVerify(req.body.password)
        throw unauthorized('Invalid email or password')
      }
      if (!(await hasher.verify(found.passwordHash, req.body.password))) {
        await audit(db, { actorType: 'ACCOUNT', actorId: found.id, action: 'auth.login_failed', requestId: req.id })
        throw unauthorized('Invalid email or password')
      }
      const session = await db.$transaction(async (tx) => {
        const s = await createSession(tx, req, found.id)
        await audit(tx, { actorType: 'ACCOUNT', actorId: found.id, action: 'auth.login', requestId: req.id })
        return s
      })
      return { account: found, session }
    },
  )

  // Everything below requires an account session.
  app.register(async (scoped) => {
    scoped.addHook('onRequest', authenticateAccount)
    const s = scoped.withTypeProvider<ZodTypeProvider>()

    s.post(
      '/v1/auth/logout',
      { schema: { tags: ['auth'], summary: 'Revoke the current session', response: { 204: z.null(), ...errorResponses } } },
      async (req, reply) => {
        const { authSessionId } = account(req)
        await db.authSession.update({
          where: { id: authSessionId },
          data: { revokedAt: clock.now(), revokedReason: 'logout' },
        })
        bus.publish({ kind: 'control', action: 'auth_session_revoked', authSessionIds: [authSessionId] })
        return reply.code(204).send(null)
      },
    )

    s.get(
      '/v1/auth/sessions',
      {
        schema: {
          tags: ['auth'],
          summary: 'List active sessions for this account',
          response: {
            200: z.object({
              sessions: z.array(
                z.object({
                  id: uuid,
                  current: z.boolean(),
                  userAgent: z.string().nullable(),
                  createdAt: z.date(),
                  lastSeenAt: z.date(),
                  expiresAt: z.date(),
                }),
              ),
            }),
            ...errorResponses,
          },
        },
      },
      async (req) => {
        const { accountId, authSessionId } = account(req)
        const rows = await db.authSession.findMany({
          where: { accountId, revokedAt: null, expiresAt: { gt: clock.now() } },
          orderBy: { createdAt: 'desc' },
        })
        return { sessions: rows.map((row) => ({ ...row, current: row.id === authSessionId })) }
      },
    )

    s.delete(
      '/v1/auth/sessions/:sessionId',
      {
        schema: {
          tags: ['auth'],
          summary: 'Revoke one of your sessions',
          params: z.object({ sessionId: uuid }),
          response: { 204: z.null(), ...errorResponses },
        },
      },
      async (req, reply) => {
        const { accountId } = account(req)
        const result = await db.authSession.updateMany({
          where: { id: req.params.sessionId, accountId, revokedAt: null },
          data: { revokedAt: clock.now(), revokedReason: 'revoked_by_user' },
        })
        if (result.count === 0) throw notFound('Session')
        bus.publish({ kind: 'control', action: 'auth_session_revoked', authSessionIds: [req.params.sessionId] })
        await audit(db, {
          actorType: 'ACCOUNT',
          actorId: accountId,
          action: 'auth.session_revoked',
          targetType: 'auth_session',
          targetId: req.params.sessionId,
          requestId: req.id,
        })
        return reply.code(204).send(null)
      },
    )

    s.post(
      '/v1/auth/password',
      {
        config: authLimit,
        schema: {
          tags: ['auth'],
          summary: 'Change password and revoke all other sessions',
          body: z.object({ currentPassword: z.string().min(1).max(128), newPassword: password }),
          response: { 204: z.null(), ...errorResponses },
        },
      },
      async (req, reply) => {
        const { accountId, authSessionId } = account(req)
        const current = await db.account.findUniqueOrThrow({ where: { id: accountId } })
        if (!(await hasher.verify(current.passwordHash, req.body.currentPassword)))
          throw unauthorized('Current password is incorrect')
        const passwordHash = await hasher.hash(req.body.newPassword)
        const now = clock.now()
        const revoked = await db.$transaction(async (tx) => {
          await tx.account.update({ where: { id: accountId }, data: { passwordHash, passwordChangedAt: now } })
          const others = await tx.authSession.findMany({
            where: { accountId, revokedAt: null, id: { not: authSessionId } },
            select: { id: true },
          })
          await tx.authSession.updateMany({
            where: { id: { in: others.map((o) => o.id) } },
            data: { revokedAt: now, revokedReason: 'password_changed' },
          })
          await audit(tx, { actorType: 'ACCOUNT', actorId: accountId, action: 'auth.password_changed', requestId: req.id })
          return others.map((o) => o.id)
        })
        if (revoked.length) bus.publish({ kind: 'control', action: 'auth_session_revoked', authSessionIds: revoked })
        return reply.code(204).send(null)
      },
    )

    s.get(
      '/v1/me',
      { schema: { tags: ['account'], summary: 'Current account', response: { 200: accountOut, ...errorResponses } } },
      async (req) => db.account.findUniqueOrThrow({ where: { id: account(req).accountId } }),
    )

    s.patch(
      '/v1/me',
      {
        schema: {
          tags: ['account'],
          summary: 'Update profile',
          body: z.object({ displayName }),
          response: { 200: accountOut, ...errorResponses },
        },
      },
      async (req) =>
        db.account.update({ where: { id: account(req).accountId }, data: { displayName: req.body.displayName } }),
    )

    s.delete(
      '/v1/me',
      {
        config: authLimit,
        schema: {
          tags: ['account', 'privacy'],
          summary: 'Delete this account',
          description:
            'Requires the password. Subjects where this account is the only owner are deleted with all of their derived data; ' +
            'memberships in other subjects are removed. Irreversible.',
          body: z.object({ password: z.string().min(1).max(128) }),
          response: { 200: z.object({ deletedSubjects: z.number().int() }), ...errorResponses },
        },
      },
      async (req) => {
        const { accountId } = account(req)
        const current = await db.account.findUniqueOrThrow({ where: { id: accountId } })
        if (!(await hasher.verify(current.passwordHash, req.body.password))) throw unauthorized('Password is incorrect')
        const deletedSubjectIds = await deleteAccount(app.deps, accountId, req.id)
        return { deletedSubjects: deletedSubjectIds.length }
      },
    )
  })
}
