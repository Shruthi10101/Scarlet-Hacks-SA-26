import type { Deps } from '../../app/context.js'
import { audit } from '../../lib/audit.js'

/**
 * Deletes an account. Subjects it solely owns are deleted with all derived
 * data (cascade); shared subjects keep their remaining owners.
 * Returns the deleted subject ids.
 */
export async function deleteAccount(deps: Deps, accountId: string, requestId?: string): Promise<string[]> {
  const { db, bus } = deps
  const result = await db.$transaction(async (tx) => {
    const owned = await tx.subjectMembership.findMany({ where: { accountId, role: 'OWNER' }, select: { subjectId: true } })
    const subjectIds: string[] = []
    for (const { subjectId } of owned) {
      const others = await tx.subjectMembership.count({ where: { subjectId, role: 'OWNER', accountId: { not: accountId } } })
      if (others === 0) subjectIds.push(subjectId)
    }
    const sessions = await tx.authSession.findMany({ where: { accountId }, select: { id: true } })
    await tx.subject.deleteMany({ where: { id: { in: subjectIds } } })
    await tx.account.delete({ where: { id: accountId } })
    for (const subjectId of subjectIds)
      await audit(tx, { actorType: 'ACCOUNT', actorId: accountId, subjectId, action: 'subject.deleted', targetType: 'subject', targetId: subjectId, requestId, metadata: { reason: 'account_deleted' } })
    await audit(tx, { actorType: 'ACCOUNT', actorId: accountId, action: 'account.deleted', requestId, metadata: { deletedSubjects: subjectIds.length } })
    return { subjectIds, sessionIds: sessions.map((s) => s.id) }
  })
  bus.publish({ kind: 'control', action: 'account_deleted', accountId })
  bus.publish({ kind: 'control', action: 'auth_session_revoked', authSessionIds: result.sessionIds })
  for (const subjectId of result.subjectIds) bus.publish({ kind: 'control', action: 'subject_deleted', subjectId })
  return result.subjectIds
}

export async function deleteSubject(deps: Deps, subjectId: string, actorId: string, requestId?: string) {
  await deps.db.$transaction(async (tx) => {
    await tx.subject.delete({ where: { id: subjectId } })
    await audit(tx, { actorType: 'ACCOUNT', actorId, subjectId, action: 'subject.deleted', targetType: 'subject', targetId: subjectId, requestId })
  })
  deps.bus.publish({ kind: 'control', action: 'subject_deleted', subjectId })
}

export const dataKinds = ['observations', 'predictions', 'events', 'baselines', 'sessions'] as const
export type DataKind = (typeof dataKinds)[number]

/** Owner-initiated deletion of derived data, optionally only before a time. */
export async function deleteSubjectData(
  deps: Deps,
  subjectId: string,
  kinds: readonly DataKind[],
  before: Date | undefined,
  actorId: string,
  requestId?: string,
): Promise<Record<DataKind, number>> {
  const counts: Record<DataKind, number> = { observations: 0, predictions: 0, events: 0, baselines: 0, sessions: 0 }
  await deps.db.$transaction(async (tx) => {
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
  })
  return counts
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
  return { observations, predictions, events, baselines, sessions, deviceStatusChanges, ingestBatches, authSessions, realtimeTickets, auditLogs }
}
