import type { FastifyReply, FastifyRequest } from 'fastify'
import type { AccountPrincipal, DevicePrincipal } from '../app/context.js'
import { hashToken } from './crypto.js'
import { AppError, unauthorized } from './errors.js'

const LAST_SEEN_RESOLUTION_MS = 60_000

function bearer(req: FastifyRequest): string | null {
  const header = req.headers.authorization
  if (!header) return null
  const [scheme, token, extra] = header.split(' ')
  if (scheme?.toLowerCase() !== 'bearer' || !token || extra !== undefined || token.length > 200) return null
  return token
}

/** onRequest hook: requires a valid, unexpired, unrevoked account session. */
export async function authenticateAccount(req: FastifyRequest, _reply: FastifyReply): Promise<void> {
  const token = bearer(req)
  if (!token?.startsWith('scs_')) throw unauthorized()
  const { db, clock, config } = req.server.deps
  const session = await db.authSession.findUnique({
    where: { tokenHash: hashToken(token) },
    select: {
      id: true,
      accountId: true,
      expiresAt: true,
      revokedAt: true,
      lastSeenAt: true,
      credentialVersion: true,
      account: { select: { credentialVersion: true } },
    },
  })
  const now = clock.now()
  const idleMs = config.SESSION_IDLE_TIMEOUT_MINUTES * 60_000
  if (
    !session ||
    session.revokedAt ||
    session.expiresAt <= now ||
    now.getTime() - session.lastSeenAt.getTime() > idleMs ||
    // Issued before the latest password change or reset (including a login
    // that verified the old password while the change was committing).
    session.credentialVersion !== session.account.credentialVersion
  )
    throw unauthorized('Session is invalid or has expired')
  if (now.getTime() - session.lastSeenAt.getTime() > LAST_SEEN_RESOLUTION_MS)
    await db.authSession.update({ where: { id: session.id }, data: { lastSeenAt: now } })
  req.account = { accountId: session.accountId, authSessionId: session.id }
}

/**
 * onRequest hook: requires an unrevoked, unexpired device credential. The
 * previous credential is accepted only within the rotation grace period.
 */
export async function authenticateDevice(req: FastifyRequest, _reply: FastifyReply): Promise<void> {
  const token = bearer(req)
  if (!token?.startsWith('scd_')) throw unauthorized()
  const tokenHash = hashToken(token)
  const now = req.server.deps.clock.now()
  const device = await req.server.deps.db.device.findFirst({
    where: { OR: [{ tokenHash }, { previousTokenHash: tokenHash, previousTokenValidUntil: { gt: now } }] },
    select: { id: true, subjectId: true, revokedAt: true, tokenHash: true, credentialExpiresAt: true },
  })
  if (!device || device.revokedAt) throw unauthorized('Device credential is invalid or revoked')
  const current = device.tokenHash === tokenHash
  if (current && device.credentialExpiresAt <= now)
    throw new AppError(401, 'credential_expired', 'Device credential expired; pair the device again')
  req.device = { deviceId: device.id, subjectId: device.subjectId, credential: current ? 'current' : 'previous' }
}

export function account(req: FastifyRequest): AccountPrincipal {
  if (!req.account) throw unauthorized()
  return req.account
}

export function device(req: FastifyRequest): DevicePrincipal {
  if (!req.device) throw unauthorized()
  return req.device
}
