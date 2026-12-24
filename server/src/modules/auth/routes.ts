import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { audit } from '../../lib/audit.js'
import { account, authenticateAccount } from '../../lib/auth.js'
import { hashToken, newToken } from '../../lib/crypto.js'
import type { Tx } from '../../lib/db.js'
import { AppError, conflict, isUniqueViolation, notFound, quotaExceeded, unauthorized } from '../../lib/errors.js'
import { retryTransaction } from '../../lib/locks.js'
import { errorResponses, uuid } from '../../lib/schemas.js'
import { clearAttempts, emailRequestPolicy, loginPolicy, recordAttempt, throttleKey } from '../../lib/throttle.js'
import { redeemInvitation } from '../caregivers/service.js'
import { deleteAccount } from '../privacy/service.js'
import { claimRegistrationInvite } from './invites.js'
import { consumeAccountToken, deliverAccountToken, findLiveToken, issueAccountToken } from './tokens.js'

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
  emailVerified: z.boolean(),
  createdAt: z.date(),
})

type AccountRow = { id: string; email: string; displayName: string; emailVerifiedAt: Date | null; createdAt: Date }
const present = (row: AccountRow) => ({ ...row, emailVerified: row.emailVerifiedAt !== null })

const sessionOut = z.object({
  token: z.string().describe('Opaque bearer token. Shown once; store securely.'),
  expiresAt: z.date(),
})

const authOut = z.object({ account: accountOut, session: sessionOut })

/** What the server did about an account email. Never claims delivery: see docs/phase-4b-security-hardening.md. */
const emailDelivery = z
  .enum(['not_configured', 'queued'])
  .describe('not_configured: this server sends no email. queued: handed to the configured transport; delivery is not confirmed.')

const subjectRole = z.enum(['OWNER', 'CAREGIVER', 'VIEWER'])

function userAgent(req: FastifyRequest): string | null {
  const ua = req.headers['user-agent']
  return typeof ua === 'string' ? ua.slice(0, 200) : null
}

async function createSession(tx: Tx, req: FastifyRequest, accountId: string, credentialVersion: number) {
  const { clock, config } = req.server.deps
  const token = newToken('scs')
  const now = clock.now()
  const expiresAt = new Date(now.getTime() + config.SESSION_TTL_HOURS * 3_600_000)
  await tx.authSession.create({
    data: {
      accountId,
      tokenHash: hashToken(token),
      userAgent: userAgent(req),
      credentialVersion,
      createdAt: now,
      lastSeenAt: now,
      expiresAt,
    },
  })
  return { token, expiresAt }
}

function assertPasswordStrength(candidate: string, emailAddress: string) {
  const local = emailAddress.split('@')[0] ?? emailAddress
  const lower = candidate.toLowerCase()
  if (lower.includes(local) || lower.includes(emailAddress))
    throw new AppError(400, 'weak_password', 'Password must not contain the email name')
}

/**
 * Wrong password on a re-authenticated action. Status stays 401 for
 * compatibility; the distinct code tells clients the session is still valid
 * (do not sign the user out).
 */
const invalidPassword = (message: string) => new AppError(401, 'invalid_password', message)

const inviteInvalid = () => new AppError(403, 'invite_invalid', 'This invitation is invalid, expired or has already been used')

export async function authRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>()
  const deps = app.deps
  const { db, hasher, clock, config, bus, mailer } = deps
  const authLimit = { rateLimit: { max: config.RATE_LIMIT_AUTH_PER_MINUTE, timeWindow: '1 minute' } }
  const deliveryState = (): z.infer<typeof emailDelivery> => (mailer.transport === 'none' ? 'not_configured' : 'queued')
  const sendsEmail = () => mailer.transport !== 'none'

  r.post(
    '/v1/auth/register',
    {
      config: authLimit,
      schema: {
        tags: ['auth'],
        summary: 'Create an account and start a session',
        description:
          'REGISTRATION_MODE closed refuses every registration (403 registration_closed). invite requires inviteToken: ' +
          'an operator registration invite (sri_…) or a caregiver invitation (sci_…), which also joins its subject. ' +
          'open accepts any registration. A registration invite bound to the registering email marks the address verified ' +
          '(account.emailVerified true); otherwise a verification email is queued when the server has an email transport.',
        body: z.object({
          email,
          password,
          displayName,
          inviteToken: z.string().min(10).max(200).optional(),
        }),
        response: {
          201: authOut.extend({
            joined: z.object({ subjectId: uuid, role: subjectRole }).nullable(),
            emailDelivery,
          }),
          ...errorResponses,
        },
      },
    },
    async (req, reply) => {
      const { email, password, displayName, inviteToken } = req.body
      if (config.REGISTRATION_MODE === 'closed')
        throw new AppError(403, 'registration_closed', 'This server is not accepting new accounts')
      if (config.REGISTRATION_MODE === 'invite' && !inviteToken)
        throw new AppError(403, 'registration_invite_required', 'An invitation is required to create an account')
      if (inviteToken && !inviteToken.startsWith('sri_') && !inviteToken.startsWith('sci_')) throw inviteInvalid()
      assertPasswordStrength(password, email)
      const passwordHash = await hasher.hash(password)
      try {
        const result = await retryTransaction(() =>
          db.$transaction(async (tx) => {
            const now = clock.now()
            if (config.MAX_ACCOUNTS > 0) {
              // Serializes registrations so the cap cannot be overshot by concurrent requests.
              await tx.$executeRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext('signalcare:account-cap'))`
              if ((await tx.account.count()) >= config.MAX_ACCOUNTS)
                throw quotaExceeded('accounts', config.MAX_ACCOUNTS, 'This server is not accepting new accounts')
            }
            let created = await tx.account.create({ data: { email, passwordHash, displayName } })
            let joined: { subjectId: string; role: 'OWNER' | 'CAREGIVER' | 'VIEWER' } | null = null
            if (inviteToken?.startsWith('sri_')) {
              const claim = await claimRegistrationInvite(tx, inviteToken, email, created.id, now)
              if (!claim) throw inviteInvalid()
              if (claim === 'email_bound') {
                // The invite was sent to this address and only works for it: same proof as a verification link.
                created = await tx.account.update({ where: { id: created.id }, data: { emailVerifiedAt: now } })
                await audit(tx, { actorType: 'ACCOUNT', actorId: created.id, action: 'account.email_verified', requestId: req.id, metadata: { method: 'registration_invite' } })
              }
            } else if (inviteToken?.startsWith('sci_')) {
              try {
                joined = await redeemInvitation(deps, tx, inviteToken, created.id, req.id)
              } catch (error) {
                if (error instanceof AppError && error.statusCode === 404) throw inviteInvalid()
                throw error
              }
            }
            const session = await createSession(tx, req, created.id, created.credentialVersion)
            await audit(tx, {
              actorType: 'ACCOUNT',
              actorId: created.id,
              action: 'account.registered',
              requestId: req.id,
              metadata: { via: inviteToken ? inviteToken.slice(0, 3) : 'open' },
            })
            const verification = sendsEmail() && !created.emailVerifiedAt ? await issueAccountToken(deps, tx, created.id, 'VERIFY_EMAIL') : null
            return { account: created, session, joined, verification }
          }),
        )
        // Email is handed to the transport only after commit.
        if (result.verification) deliverAccountToken(deps, email, result.verification)
        return reply.code(201).send({
          account: present(result.account),
          session: result.session,
          joined: result.joined,
          emailDelivery: deliveryState(),
        })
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
        description:
          'Attempts are counted per email address across all API instances. After AUTH_LOCKOUT_THRESHOLD attempts in the ' +
          'window further attempts receive 429 login_throttled (details.retryAfterSeconds) without the password being checked.',
        body: z.object({ email, password: z.string().min(1).max(128) }),
        response: { 200: authOut, ...errorResponses },
      },
    },
    async (req) => {
      const key = throttleKey('login', req.body.email)
      // Counted before verification so parallel guesses cannot all slip through.
      await recordAttempt(db, key, loginPolicy(config), clock.now())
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
        // A password change that committed after the hash was read bumps the
        // credential version; FOR SHARE makes a concurrent change wait for us
        // (it then revokes this session) or us see its new version (M1).
        const rows = await tx.$queryRaw<{ credential_version: number }[]>`
          SELECT "credential_version" FROM "accounts" WHERE "id" = ${found.id}::uuid FOR SHARE`
        if (rows[0]?.credential_version !== found.credentialVersion) throw unauthorized('Invalid email or password')
        const s = await createSession(tx, req, found.id, found.credentialVersion)
        await audit(tx, { actorType: 'ACCOUNT', actorId: found.id, action: 'auth.login', requestId: req.id })
        return s
      })
      await clearAttempts(db, key)
      return { account: present(found), session }
    },
  )

  r.post(
    '/v1/auth/email-verification/confirm',
    {
      config: authLimit,
      schema: {
        tags: ['auth'],
        summary: 'Confirm an email address with the token from a verification link',
        body: z.object({ token: z.string().min(10).max(200) }),
        response: { 200: z.object({ status: z.literal('verified') }), ...errorResponses },
      },
    },
    async (req) => {
      await db.$transaction(async (tx) => {
        const accountId = await consumeAccountToken(deps, tx, req.body.token, 'VERIFY_EMAIL')
        await tx.$executeRaw`
          UPDATE "accounts" SET "email_verified_at" = COALESCE("email_verified_at", ${clock.now()}::timestamptz), "updated_at" = ${clock.now()}::timestamptz
          WHERE "id" = ${accountId}::uuid`
        await audit(tx, { actorType: 'ACCOUNT', actorId: accountId, action: 'auth.email_verified', requestId: req.id })
      })
      return { status: 'verified' as const }
    },
  )

  r.post(
    '/v1/auth/password-reset',
    {
      config: authLimit,
      schema: {
        tags: ['auth'],
        summary: 'Request a password reset link',
        description:
          'Always answers 202 with the same body whether or not the account exists. At most a few requests per address per hour.',
        body: z.object({ email }),
        response: { 202: z.object({ status: z.literal('requested'), emailDelivery }), ...errorResponses },
      },
    },
    async (req, reply) => {
      await recordAttempt(db, throttleKey('reset-request', req.body.email), emailRequestPolicy, clock.now(), 'email_request_throttled')
      if (sendsEmail()) {
        const found = await db.account.findUnique({ where: { email: req.body.email }, select: { id: true, email: true } })
        if (found) {
          const issued = await db.$transaction((tx) => issueAccountToken(deps, tx, found.id, 'RESET_PASSWORD'))
          await audit(db, { actorType: 'ACCOUNT', actorId: found.id, action: 'auth.password_reset_requested', requestId: req.id })
          deliverAccountToken(deps, found.email, issued)
        }
      }
      return reply.code(202).send({ status: 'requested', emailDelivery: deliveryState() })
    },
  )

  r.post(
    '/v1/auth/password-reset/confirm',
    {
      config: authLimit,
      schema: {
        tags: ['auth'],
        summary: 'Set a new password with the token from a reset link',
        description: 'Revokes every session of the account. The token is single-use. Sign in again afterwards.',
        body: z.object({ token: z.string().min(10).max(200), newPassword: password }),
        response: { 204: z.null(), ...errorResponses },
      },
    },
    async (req, reply) => {
      const live = await findLiveToken(deps, req.body.token, 'RESET_PASSWORD')
      assertPasswordStrength(req.body.newPassword, live.account.email)
      const passwordHash = await hasher.hash(req.body.newPassword)
      const revoked = await db.$transaction(async (tx) => {
        const accountId = await consumeAccountToken(deps, tx, req.body.token, 'RESET_PASSWORD')
        const now = clock.now()
        // Opening the link proves control of the mailbox, so it also verifies the address.
        await tx.$executeRaw`
          UPDATE "accounts" SET "password_hash" = ${passwordHash}, "password_changed_at" = ${now}::timestamptz,
            "credential_version" = "credential_version" + 1,
            "email_verified_at" = COALESCE("email_verified_at", ${now}::timestamptz), "updated_at" = ${now}::timestamptz
          WHERE "id" = ${accountId}::uuid`
        const sessions = await tx.authSession.findMany({ where: { accountId, revokedAt: null }, select: { id: true } })
        await tx.authSession.updateMany({
          where: { id: { in: sessions.map((x) => x.id) } },
          data: { revokedAt: now, revokedReason: 'password_reset' },
        })
        await audit(tx, { actorType: 'ACCOUNT', actorId: accountId, action: 'auth.password_reset', requestId: req.id })
        return sessions.map((x) => x.id)
      })
      if (revoked.length) bus.publish({ kind: 'control', action: 'auth_session_revoked', authSessionIds: revoked })
      await clearAttempts(db, throttleKey('login', live.account.email))
      return reply.code(204).send(null)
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
        const key = throttleKey('reauth', accountId)
        await recordAttempt(db, key, loginPolicy(config), clock.now(), 'reauth_throttled')
        const current = await db.account.findUniqueOrThrow({ where: { id: accountId } })
        if (!(await hasher.verify(current.passwordHash, req.body.currentPassword)))
          throw invalidPassword('Current password is incorrect')
        assertPasswordStrength(req.body.newPassword, current.email)
        const passwordHash = await hasher.hash(req.body.newPassword)
        const now = clock.now()
        const revoked = await db.$transaction(async (tx) => {
          // Conditional on the hash we verified, so two concurrent changes cannot both win.
          const rows = await tx.$queryRaw<{ credential_version: number }[]>`
            UPDATE "accounts" SET "password_hash" = ${passwordHash}, "password_changed_at" = ${now}::timestamptz,
              "credential_version" = "credential_version" + 1, "updated_at" = ${now}::timestamptz
            WHERE "id" = ${accountId}::uuid AND "password_hash" = ${current.passwordHash}
            RETURNING "credential_version"`
          const version = rows[0]?.credential_version
          if (version === undefined) throw conflict('password_changed', 'The password was changed by another request; sign in again')
          // The session that made the change stays valid; every other one ends (M1).
          await tx.authSession.updateMany({ where: { id: authSessionId }, data: { credentialVersion: version } })
          const others = await tx.authSession.findMany({
            where: { accountId, revokedAt: null, id: { not: authSessionId } },
            select: { id: true },
          })
          await tx.authSession.updateMany({
            where: { id: { in: others.map((o) => o.id) } },
            data: { revokedAt: now, revokedReason: 'password_changed' },
          })
          await tx.accountToken.updateMany({
            where: { accountId, purpose: 'RESET_PASSWORD', usedAt: null, invalidatedAt: null },
            data: { invalidatedAt: now },
          })
          await audit(tx, { actorType: 'ACCOUNT', actorId: accountId, action: 'auth.password_changed', requestId: req.id })
          return others.map((o) => o.id)
        })
        if (revoked.length) bus.publish({ kind: 'control', action: 'auth_session_revoked', authSessionIds: revoked })
        await clearAttempts(db, key)
        return reply.code(204).send(null)
      },
    )

    s.post(
      '/v1/auth/email-verification',
      {
        config: authLimit,
        schema: {
          tags: ['auth'],
          summary: 'Send a new email verification link',
          description: 'A few requests per hour. Earlier links stop working.',
          response: {
            202: z.object({ status: z.enum(['requested', 'already_verified']), emailDelivery }),
            ...errorResponses,
          },
        },
      },
      async (req, reply) => {
        const { accountId } = account(req)
        const current = await db.account.findUniqueOrThrow({ where: { id: accountId }, select: { email: true, emailVerifiedAt: true } })
        if (current.emailVerifiedAt) return reply.code(202).send({ status: 'already_verified', emailDelivery: deliveryState() })
        await recordAttempt(db, throttleKey('verify-request', accountId), emailRequestPolicy, clock.now(), 'email_request_throttled')
        if (sendsEmail()) {
          const issued = await db.$transaction((tx) => issueAccountToken(deps, tx, accountId, 'VERIFY_EMAIL'))
          deliverAccountToken(deps, current.email, issued)
        }
        return reply.code(202).send({ status: 'requested', emailDelivery: deliveryState() })
      },
    )

    s.get(
      '/v1/me',
      { schema: { tags: ['account'], summary: 'Current account', response: { 200: accountOut, ...errorResponses } } },
      async (req) => present(await db.account.findUniqueOrThrow({ where: { id: account(req).accountId } })),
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
        present(await db.account.update({ where: { id: account(req).accountId }, data: { displayName: req.body.displayName } })),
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
        const key = throttleKey('reauth', accountId)
        await recordAttempt(db, key, loginPolicy(config), clock.now(), 'reauth_throttled')
        const current = await db.account.findUniqueOrThrow({ where: { id: accountId } })
        if (!(await hasher.verify(current.passwordHash, req.body.password))) throw invalidPassword('Password is incorrect')
        const deletedSubjectIds = await deleteAccount(app.deps, accountId, req.id)
        return { deletedSubjects: deletedSubjectIds.length }
      },
    )
  })
}
