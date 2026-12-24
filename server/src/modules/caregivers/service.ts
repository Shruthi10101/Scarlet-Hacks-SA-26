import type { Deps } from '../../app/context.js'
import type { SubjectRole } from '../../generated/prisma/client.js'
import { audit } from '../../lib/audit.js'
import { hashToken } from '../../lib/crypto.js'
import type { Tx } from '../../lib/db.js'
import { AppError, conflict, notFound, quotaExceeded } from '../../lib/errors.js'
import { lockSubjects } from '../../lib/locks.js'

/** Throws unless another OWNER remains. Call with the subject row locked FOR UPDATE. */
export async function assertNotLastOwner(tx: Tx, subjectId: string, accountId: string) {
  const owners = await tx.subjectMembership.count({ where: { subjectId, role: 'OWNER', accountId: { not: accountId } } })
  if (owners === 0) throw conflict('last_owner', 'A subject must keep at least one owner. Delete the subject instead.')
}

/**
 * Invitations are bearer links: anyone holding the token can redeem it. While
 * ALLOW_OWNER_INVITATIONS is off they cannot grant OWNER; an owner invites
 * with a lower role and then promotes the known account (PATCH members).
 */
export function assertInvitationRoleAllowed(deps: Deps, role: SubjectRole) {
  if (role === 'OWNER' && !deps.config.ALLOW_OWNER_INVITATIONS)
    throw new AppError(
      403,
      'owner_invitation_disabled',
      'Invitations cannot grant owner access. Invite as caregiver or viewer, then change the role once the person has joined.',
    )
}

export async function assertMemberQuota(deps: Deps, tx: Tx, subjectId: string) {
  const members = await tx.subjectMembership.count({ where: { subjectId } })
  if (members >= deps.config.QUOTA_MEMBERS_PER_SUBJECT)
    throw quotaExceeded('members_per_subject', deps.config.QUOTA_MEMBERS_PER_SUBJECT, 'This subject has the maximum number of caregivers')
}

/**
 * Redeems a caregiver invitation for `accountId` inside the caller's
 * transaction: locks the subject, enforces the member quota and claims the
 * invitation with a conditional update so it can be used once.
 */
export async function redeemInvitation(
  deps: Deps,
  tx: Tx,
  token: string,
  accountId: string,
  requestId: string,
): Promise<{ subjectId: string; role: SubjectRole }> {
  const now = deps.clock.now()
  const invitation = await tx.caregiverInvitation.findUnique({ where: { tokenHash: hashToken(token) } })
  if (!invitation || invitation.revokedAt || invitation.acceptedAt || invitation.expiresAt <= now) throw notFound('Valid invitation')
  // Also refuses OWNER invitations created before the switch was turned off.
  assertInvitationRoleAllowed(deps, invitation.role)
  const [locked] = await lockSubjects(tx, [invitation.subjectId], 'update')
  if (!locked) throw notFound('Valid invitation')
  const existing = await tx.subjectMembership.findUnique({
    where: { subjectId_accountId: { subjectId: invitation.subjectId, accountId } },
  })
  if (existing) throw conflict('already_member', 'You already have access to this subject')
  await assertMemberQuota(deps, tx, invitation.subjectId)
  const claimed = await tx.caregiverInvitation.updateMany({
    where: { id: invitation.id, acceptedAt: null, revokedAt: null, expiresAt: { gt: now } },
    data: { acceptedAt: now, acceptedById: accountId },
  })
  if (claimed.count === 0) throw notFound('Valid invitation')
  await tx.subjectMembership.create({
    data: { subjectId: invitation.subjectId, accountId, role: invitation.role, grantedById: invitation.invitedById },
  })
  await audit(tx, { actorType: 'ACCOUNT', actorId: accountId, subjectId: invitation.subjectId, action: 'invitation.accepted', targetType: 'invitation', targetId: invitation.id, requestId, metadata: { role: invitation.role } })
  return { subjectId: invitation.subjectId, role: invitation.role }
}
