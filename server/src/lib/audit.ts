import type { Db, Tx } from './db.js'
import type { ActorType, Prisma } from '../generated/prisma/client.js'

export interface AuditEntry {
  actorType: ActorType
  actorId?: string | null
  subjectId?: string | null
  action: string
  targetType?: string
  targetId?: string
  requestId?: string
  /** Identifiers and enumerations only: never credentials, values or free text. */
  metadata?: Prisma.InputJsonObject
}

export async function audit(db: Db | Tx, entry: AuditEntry): Promise<void> {
  await db.auditLog.create({
    data: {
      actorType: entry.actorType,
      actorId: entry.actorId ?? null,
      subjectId: entry.subjectId ?? null,
      action: entry.action,
      targetType: entry.targetType ?? null,
      targetId: entry.targetId ?? null,
      requestId: entry.requestId ?? null,
      metadata: entry.metadata ?? undefined,
    },
  })
}
