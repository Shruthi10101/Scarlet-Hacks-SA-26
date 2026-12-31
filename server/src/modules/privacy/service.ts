import type { Deps } from '../../app/context.js'
import { audit } from '../../lib/audit.js'
import type { Tx } from '../../lib/db.js'
import { lockSubjects, lockSubjectSources, retryTransaction, withSubject } from '../../lib/locks.js'

/**
 * Deletes an account. Subjects it solely owns are deleted with all derived
 * data (cascade); shared subjects keep their remaining owners.
 *
 * Lock order: subjects FOR UPDATE (id order) → consent records and devices of
 * subjects to be deleted FOR UPDATE (waits for in-flight ingestion) → the
 * account row (delete). Every subject the account belongs to is locked before
 * ownership is evaluated, so two co-owners deleting their accounts at the same
 * time are serialised: the second sees itself as sole owner and deletes the
 * subject instead of leaving it ownerless. A deferred database trigger
 * (subject_memberships_keep_owner) rejects any commit that would still leave
 * an existing subject without an owner.
 */
export async function deleteAccount(deps: Deps, accountId: string, requestId?: string): Promise<string[]> {
  const { db, bus } = deps
  const result = await retryTransaction(() =>
    db.$transaction(async (tx) => {
      // Lock every subject the account belongs to, then re-read: a membership
      // granted between the read and the lock is locked in a further round
      // (out of id order, so a rare deadlock is possible and retried).
      const locked = new Set<string>()
      let memberships: { subjectId: string }[]
      for (;;) {
        memberships = await tx.subjectMembership.findMany({ where: { accountId }, select: { subjectId: true } })
        const missing = memberships.map((m) => m.subjectId).filter((id) => !locked.has(id))
        if (missing.length === 0) break
        await lockSubjects(tx, missing, 'update') // a subject deleted concurrently is simply absent
        for (const id of missing) locked.add(id)
      }
      const owned = await tx.subjectMembership.findMany({ where: { accountId, role: 'OWNER' }, select: { subjectId: true } })
      const subjectIds: string[] = []
      for (const { subjectId } of owned) {
        const others = await tx.subjectMembership.count({ where: { subjectId, role: 'OWNER', accountId: { not: accountId } } })
        if (others === 0) subjectIds.push(subjectId)
      }
      await lockSubjectSources(tx, subjectIds)
      const sessions = await tx.authSession.findMany({ where: { accountId }, select: { id: true } })
      await tx.subject.deleteMany({ where: { id: { in: subjectIds } } })
      await tx.account.delete({ where: { id: accountId } })
      for (const subjectId of subjectIds)
        await audit(tx, { actorType: 'ACCOUNT', actorId: accountId, subjectId, action: 'subject.deleted', targetType: 'subject', targetId: subjectId, requestId, metadata: { reason: 'account_deleted' } })
      await audit(tx, { actorType: 'ACCOUNT', actorId: accountId, action: 'account.deleted', requestId, metadata: { deletedSubjects: subjectIds.length } })
      return { subjectIds, sessionIds: sessions.map((s) => s.id), memberOf: memberships.map((m) => m.subjectId) }
    }),
  )
  bus.publish({ kind: 'control', action: 'account_deleted', accountId })
  bus.publish({ kind: 'control', action: 'auth_session_revoked', authSessionIds: result.sessionIds })
  for (const subjectId of result.subjectIds) bus.publish({ kind: 'control', action: 'subject_deleted', subjectId })
  return result.subjectIds
}

/** Owner-only: deletes a subject after in-flight ingestion for it has committed. */
export async function deleteSubject(deps: Deps, subjectId: string, actorId: string, requestId?: string) {
  await withSubject(deps.db, subjectId, actorId, 'OWNER', 'update', async (tx) => {
    await lockSubjectSources(tx, [subjectId])
    await tx.subject.delete({ where: { id: subjectId } })
    await audit(tx, { actorType: 'ACCOUNT', actorId, subjectId, action: 'subject.deleted', targetType: 'subject', targetId: subjectId, requestId })
  })
  deps.bus.publish({ kind: 'control', action: 'subject_deleted', subjectId })
}

export const dataKinds = ['observations', 'predictions', 'events', 'baselines', 'sessions'] as const
export type DataKind = (typeof dataKinds)[number]

/**
 * Deletes derived data inside the caller's transaction. The caller must hold
 * the subject lock and lockSubjectSources, so ingestion that was in flight
 * has committed and is included in the deletion.
 */
export async function deleteSubjectDataTx(
  tx: Tx,
  subjectId: string,
  kinds: readonly DataKind[],
  before: Date | undefined,
  actorId: string,
  requestId?: string,
): Promise<Record<DataKind, number>> {
  const counts: Record<DataKind, number> = { observations: 0, predictions: 0, events: 0, baselines: 0, sessions: 0 }
  const ended = before ? { lt: before } : undefined
  const inSubject = { session: { subjectId } }
  if (kinds.includes('observations'))
    counts.observations = (await tx.observation.deleteMany({ where: { ...inSubject, endedAt: ended } })).count
  if (kinds.includes('events'))
    counts.events = (await tx.behavioralEvent.deleteMany({ where: { ...inSubject, endedAt: ended } })).count
  if (kinds.includes('predictions'))
    counts.predictions = (await tx.modelPrediction.deleteMany({ where: { ...inSubject, endedAt: ended } })).count
  if (kinds.includes('baselines'))
    counts.baselines = (await tx.baselineSnapshot.deleteMany({ where: { subjectId, capturedAt: ended } })).count
  if (kinds.includes('sessions'))
    // Active sessions are kept so a running device is not silently orphaned.
    counts.sessions = (await tx.monitoringSession.deleteMany({ where: { subjectId, status: 'ENDED', endedAt: ended } })).count
  await audit(tx, {
    actorType: 'ACCOUNT',
    actorId,
    subjectId,
    action: 'subject.data_deleted',
    requestId,
    metadata: { kinds: [...kinds], before: before?.toISOString() ?? null, counts },
  })
  return counts
}

/** Owner-initiated deletion of derived data, optionally only before a time. */
export async function deleteSubjectData(
  deps: Deps,
  subjectId: string,
  kinds: readonly DataKind[],
  before: Date | undefined,
  actorId: string,
  requestId?: string,
): Promise<Record<DataKind, number>> {
  return withSubject(deps.db, subjectId, actorId, 'OWNER', 'update', async (tx) => {
    await lockSubjectSources(tx, [subjectId])
    return deleteSubjectDataTx(tx, subjectId, kinds, before, actorId, requestId)
  })
}

export interface RetentionResult {
  observations: number
  predictions: number
  events: number
  baselines: number
  sessions: number
  deviceStatusChanges: number
  ingestBatches: number
  authSessions: number
  realtimeTickets: number
  auditLogs: number
  accountTokens: number
  registrationInvites: number
  authThrottles: number
  ingestUsage: number
}

/** Batch idempotency records are kept for this long; item keys live as long as the items. */
export const INGEST_BATCH_RETENTION_DAYS = 7
const AUTH_SESSION_GRACE_DAYS = 30

/**
 * Enforces documented retention. Each subject's retentionDays bounds derived
 * data; operational records have fixed windows. Safe to run on any instance
 * concurrently (plain DELETEs).
 */
export async function purgeExpired(deps: Deps): Promise<RetentionResult> {
  const { db, clock, config } = deps
  const now = clock.now()
  const day = 86_400_000
  const perSubject = async (table: 'observations' | 'model_predictions' | 'behavioral_events') =>
    db.$executeRawUnsafe(
      `DELETE FROM "${table}" t USING "monitoring_sessions" s, "subjects" sub
       WHERE t."session_id" = s."id" AND s."subject_id" = sub."id"
         AND t."ended_at" < $1::timestamptz - make_interval(days => sub."retention_days")`,
      now,
    )
  const observations = await perSubject('observations')
  const predictions = await perSubject('model_predictions')
  const events = await perSubject('behavioral_events')
  const baselines = await db.$executeRaw`
    DELETE FROM "baseline_snapshots" b USING "subjects" sub
    WHERE b."subject_id" = sub."id" AND b."captured_at" < ${now}::timestamptz - make_interval(days => sub."retention_days")`
  const sessions = await db.$executeRaw`
    DELETE FROM "monitoring_sessions" s USING "subjects" sub
    WHERE s."subject_id" = sub."id" AND s."status" = 'ENDED'
      AND s."ended_at" < ${now}::timestamptz - make_interval(days => sub."retention_days")`
  const deviceStatusChanges = await db.$executeRaw`
    DELETE FROM "device_status_changes" c USING "devices" d, "subjects" sub
    WHERE c."device_id" = d."id" AND d."subject_id" = sub."id"
      AND c."occurred_at" < ${now}::timestamptz - make_interval(days => sub."retention_days")`
  const ingestBatches = (
    await db.ingestBatch.deleteMany({ where: { receivedAt: { lt: new Date(now.getTime() - INGEST_BATCH_RETENTION_DAYS * day) } } })
  ).count
  const authCutoff = new Date(now.getTime() - AUTH_SESSION_GRACE_DAYS * day)
  const authSessions = (
    await db.authSession.deleteMany({ where: { OR: [{ expiresAt: { lt: authCutoff } }, { revokedAt: { lt: authCutoff } }] } })
  ).count
  const realtimeTickets = (
    await db.realtimeTicket.deleteMany({ where: { expiresAt: { lt: new Date(now.getTime() - 3_600_000) } } })
  ).count
  const auditLogs = (
    await db.auditLog.deleteMany({ where: { occurredAt: { lt: new Date(now.getTime() - config.AUDIT_RETENTION_DAYS * day) } } })
  ).count
  const accountTokens = (await db.accountToken.deleteMany({ where: { expiresAt: { lt: new Date(now.getTime() - day) } } })).count
  const registrationInvites = (
    await db.registrationInvite.deleteMany({ where: { expiresAt: { lt: new Date(now.getTime() - 30 * day) } } })
  ).count
  const authThrottles = (
    await db.authThrottle.deleteMany({
      where: { updatedAt: { lt: new Date(now.getTime() - day) }, OR: [{ lockedUntil: null }, { lockedUntil: { lt: now } }] },
    })
  ).count
  const ingestUsage = (await db.deviceIngestUsage.deleteMany({ where: { day: { lt: new Date(now.getTime() - 7 * day) } } })).count
  return {
    observations, predictions, events, baselines, sessions, deviceStatusChanges, ingestBatches, authSessions, realtimeTickets, auditLogs,
    accountTokens, registrationInvites, authThrottles, ingestUsage,
  }
}
