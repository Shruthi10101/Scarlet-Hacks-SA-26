import type { FastifyReply, FastifyRequest } from 'fastify'
import type { AccountPrincipal, DevicePrincipal } from '../app/context.js'
import { hashToken } from './crypto.js'
import { unauthorized } from './errors.js'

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
    select: { id: true, accountId: true, expiresAt: true, revokedAt: true, lastSeenAt: true },
  })
  const now = clock.now()
  const idleMs = config.SESSION_IDLE_TIMEOUT_MINUTES * 60_000
  if (
    !session ||
    session.revokedAt ||
    session.expiresAt <= now ||
    now.getTime() - session.lastSeenAt.getTime() > idleMs
  )
    throw unauthorized('Session is invalid or has expired')
  if (now.getTime() - session.lastSeenAt.getTime() > LAST_SEEN_RESOLUTION_MS)
    await db.authSession.update({ where: { id: session.id }, data: { lastSeenAt: now } })
  req.account = { accountId: session.accountId, authSessionId: session.id }
}

/** onRequest hook: requires an unrevoked device credential. */
export async function authenticateDevice(req: FastifyRequest, _reply: FastifyReply): Promise<void> {
  const token = bearer(req)
  if (!token?.startsWith('scd_')) throw unauthorized()
  const device = await req.server.deps.db.device.findUnique({
    where: { tokenHash: hashToken(token) },
    select: { id: true, subjectId: true, revokedAt: true },
  })
  if (!device || device.revokedAt) throw unauthorized('Device credential is invalid or revoked')
  req.device = { deviceId: device.id, subjectId: device.subjectId }
}

export function account(req: FastifyRequest): AccountPrincipal {
  if (!req.account) throw unauthorized()
  return req.account
}

export function device(req: FastifyRequest): DevicePrincipal {
  if (!req.device) throw unauthorized()
  return req.device
}
