import type { Db, Tx } from './db.js'
import type { SubjectRole } from '../generated/prisma/client.js'
import { forbidden, notFound } from './errors.js'

const rank: Record<SubjectRole, number> = { VIEWER: 1, CAREGIVER: 2, OWNER: 3 }

/**
 * Permission matrix
 *   VIEWER    read status, observations, events, baselines
 *   CAREGIVER + review/acknowledge/resolve events, end sessions, register devices
 *   OWNER     + consent, caregivers, deletion, retention, audit log
 */
export function hasRole(actual: SubjectRole, required: SubjectRole): boolean {
  return rank[actual] >= rank[required]
}

/**
 * Resource-level authorisation. Callers without any membership receive 404 so
 * that subject identifiers from other accounts are indistinguishable from
 * nonexistent ones; members with insufficient role receive 403.
 */
export async function requireSubjectRole(
  db: Db | Tx,
  accountId: string,
  subjectId: string,
  required: SubjectRole,
): Promise<SubjectRole> {
  const membership = await db.subjectMembership.findUnique({
    where: { subjectId_accountId: { subjectId, accountId } },
    select: { role: true },
  })
  if (!membership) throw notFound('Subject')
  if (!hasRole(membership.role, required)) throw forbidden()
  return membership.role
}
