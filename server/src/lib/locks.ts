/**
 * Transaction boundaries and lock ordering.
 *
 * Every transaction that takes more than one row lock acquires them in this
 * order, and rows of one table in ascending id order:
 *
 *   1. subjects          FOR UPDATE  membership, ownership, consent and deletion changes
 *                        FOR SHARE   role-checked writes (device registration, invitations)
 *   2. accounts          account deletion, subject-creation quota, credential checks
 *   3. consent_records   FOR SHARE   ingestion and session start (consent must stay active until commit)
 *                        UPDATE      withdrawal; FOR UPDATE before deleting a subject or its data
 *   4. devices           FOR SHARE   ingestion and session start (credential must stay unrevoked)
 *                        UPDATE      revocation, rotation, heartbeats
 *   5. monitoring_sessions
 *   6. derived rows, ingest batches and usage counters
 *
 * Realtime notifications are published only after the transaction commits
 * (callers publish outside the `$transaction` callback), so a rolled-back
 * change is never announced.
 */
import type { SubjectRole } from '../generated/prisma/client.js'
import { hasRole } from './access.js'
import type { Db, Tx } from './db.js'
import { forbidden, isRetryableTransactionError, notFound } from './errors.js'

type LockMode = 'update' | 'share'

/** Locks subject rows in id order. Returns the ids that still exist. */
export async function lockSubjects(tx: Tx, subjectIds: readonly string[], mode: LockMode): Promise<string[]> {
  const ids = [...new Set(subjectIds)].sort()
  if (ids.length === 0) return []
  const rows =
    mode === 'update'
      ? await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "subjects" WHERE "id" = ANY(${ids}::uuid[]) ORDER BY "id" FOR UPDATE`
      : await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "subjects" WHERE "id" = ANY(${ids}::uuid[]) ORDER BY "id" FOR SHARE`
  return rows.map((r) => r.id)
}

/**
 * Locks the consent records and devices of subjects that are about to lose
 * data, waiting for in-flight ingestion (which holds FOR SHARE on both) to
 * commit first. Call after lockSubjects.
 */
export async function lockSubjectSources(tx: Tx, subjectIds: readonly string[]): Promise<void> {
  const ids = [...new Set(subjectIds)].sort()
  if (ids.length === 0) return
  await tx.$queryRaw`SELECT "id" FROM "consent_records" WHERE "subject_id" = ANY(${ids}::uuid[]) ORDER BY "id" FOR UPDATE`
  await tx.$queryRaw`SELECT "id" FROM "devices" WHERE "subject_id" = ANY(${ids}::uuid[]) ORDER BY "id" FOR UPDATE`
}

/** Re-checks a role inside a transaction after the subject row is locked. */
export async function roleInTx(tx: Tx, accountId: string, subjectId: string, required: SubjectRole): Promise<SubjectRole> {
  const membership = await tx.subjectMembership.findUnique({
    where: { subjectId_accountId: { subjectId, accountId } },
    select: { role: true },
  })
  if (!membership) throw notFound('Subject')
  if (!hasRole(membership.role, required)) throw forbidden()
  return membership.role
}

/**
 * Runs `fn` in a transaction that first locks the subject and re-checks the
 * caller's role, so authorisation cannot change between check and write.
 */
export async function withSubject<T>(
  db: Db,
  subjectId: string,
  accountId: string,
  required: SubjectRole,
  mode: LockMode,
  fn: (tx: Tx, role: SubjectRole) => Promise<T>,
): Promise<T> {
  return retryTransaction(() =>
    db.$transaction(async (tx) => {
      const [locked] = await lockSubjects(tx, [subjectId], mode)
      if (!locked) throw notFound('Subject')
      const role = await roleInTx(tx, accountId, subjectId, required)
      return fn(tx, role)
    }),
  )
}

/**
 * Retries a whole transaction on deadlock or serialization failure. Only for
 * transactions without side effects outside the database.
 */
export async function retryTransaction<T>(run: () => Promise<T>, attempts = 3): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run()
    } catch (error) {
      if (attempt >= attempts || !isRetryableTransactionError(error)) throw error
      await new Promise((r) => setTimeout(r, 10 * attempt + Math.random() * 20))
    }
  }
}
