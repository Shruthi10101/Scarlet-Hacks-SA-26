import type { Db, Tx } from '../../lib/db.js'
import { hashToken, newToken } from '../../lib/crypto.js'

/**
 * Registration invites gate account creation when REGISTRATION_MODE=invite.
 * They are single-use, expiring and stored hashed; an invite may be bound to
 * one email address. Operators create them with `npm run invite:create`
 * (or `node dist/scripts/registration-invite.js` in the container).
 */
export interface CreatedInvite {
  id: string
  token: string
  expiresAt: Date
  email: string | null
}

export async function createRegistrationInvite(
  db: Db,
  input: { email?: string | null; days: number; note?: string | null },
  now: Date,
): Promise<CreatedInvite> {
  const token = newToken('sri')
  const expiresAt = new Date(now.getTime() + input.days * 86_400_000)
  const email = input.email ? input.email.trim().toLowerCase() : null
  const row = await db.registrationInvite.create({
    data: { tokenHash: hashToken(token), email, note: input.note ?? null, expiresAt, createdAt: now },
  })
  return { id: row.id, token, expiresAt, email }
}

export type InviteClaim = 'email_bound' | 'unbound'

/**
 * Atomically claims a live invite for `accountId`. Returns null when it is
 * invalid, used, expired, revoked or bound to another email.
 *
 * 'email_bound' means the invite named exactly this address. The operator
 * sent the single-use token to that address, so redeeming it proves control
 * of the mailbox in the same way a verification link does; the caller marks
 * the address verified. An unbound invite proves nothing about the address.
 */
export async function claimRegistrationInvite(tx: Tx, token: string, email: string, accountId: string, now: Date): Promise<InviteClaim | null> {
  const tokenHash = hashToken(token)
  const claimed = await tx.registrationInvite.updateMany({
    where: { tokenHash, usedAt: null, revokedAt: null, expiresAt: { gt: now }, OR: [{ email: null }, { email }] },
    data: { usedAt: now, usedById: accountId },
  })
  if (claimed.count !== 1) return null
  // The row is locked by the update above until commit.
  const row = await tx.registrationInvite.findUniqueOrThrow({ where: { tokenHash }, select: { email: true } })
  return row.email === email ? 'email_bound' : 'unbound'
}
