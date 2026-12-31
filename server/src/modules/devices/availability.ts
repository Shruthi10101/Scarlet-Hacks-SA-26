import type { Deps } from '../../app/context.js'
import type { DeviceAvailability, TrackingState } from '../../generated/prisma/client.js'

export interface AvailabilityInput {
  revokedAt: Date | null
  lastHeartbeatAt: Date | null
  heartbeatIntervalSeconds: number
}

export function staleAfterMs(device: { heartbeatIntervalSeconds: number }, missed: number): number {
  return device.heartbeatIntervalSeconds * missed * 1000
}

/**
 * Availability is derived from heartbeats on every read, so a lagging sweeper
 * can never make a silent device look online.
 */
export function effectiveAvailability(device: AvailabilityInput, now: Date, missed: number): DeviceAvailability {
  if (device.revokedAt) return 'REVOKED'
  if (!device.lastHeartbeatAt) return 'NEVER_CONNECTED'
  return now.getTime() - device.lastHeartbeatAt.getTime() > staleAfterMs(device, missed) ? 'UNAVAILABLE' : 'ONLINE'
}

export const availabilityMeaning: Record<DeviceAvailability, string> = {
  ONLINE: 'The device is sending heartbeats.',
  UNAVAILABLE:
    'No recent heartbeat. Nothing is currently being observed; the monitored person’s state is unknown, not safe.',
  NEVER_CONNECTED: 'The device has not connected yet. Nothing is being observed.',
  REVOKED: 'The device credential was revoked. Nothing is being observed.',
}

/**
 * Marks silent devices UNAVAILABLE and records the transition atomically.
 * Safe on several instances: the UPDATE re-checks its predicate under row
 * locks, so each transition is recorded once.
 */
export async function sweepAvailability(deps: Deps): Promise<{ deviceId: string; subjectId: string; lastHeartbeatAt: Date }[]> {
  const { db, clock, config, bus } = deps
  const now = clock.now()
  const rows = await db.$queryRaw<{ id: string; subject_id: string; last_heartbeat_at: Date }[]>`
    WITH stale AS (
      UPDATE "devices" SET "availability" = 'UNAVAILABLE'
      WHERE "availability" = 'ONLINE' AND "revoked_at" IS NULL
        AND "last_heartbeat_at" < ${now}::timestamptz
            - make_interval(secs => "heartbeat_interval_seconds" * ${config.DEVICE_MISSED_HEARTBEATS}::int)
      RETURNING "id", "subject_id", "last_heartbeat_at"
    ), recorded AS (
      INSERT INTO "device_status_changes" ("id", "device_id", "availability", "reason", "occurred_at")
      SELECT gen_random_uuid(), "id", 'UNAVAILABLE', 'heartbeat_timeout', ${now}::timestamptz FROM stale
    )
    SELECT "id", "subject_id", "last_heartbeat_at" FROM stale`
  for (const row of rows)
    bus.publish({
      kind: 'subject',
      subjectId: row.subject_id,
      topic: 'devices',
      type: 'device.availability',
      occurredAt: now.toISOString(),
      payload: {
        deviceId: row.id,
        availability: 'UNAVAILABLE',
        reason: 'heartbeat_timeout',
        lastHeartbeatAt: row.last_heartbeat_at.toISOString(),
        meaning: availabilityMeaning.UNAVAILABLE,
      },
    })
  return rows.map((r) => ({ deviceId: r.id, subjectId: r.subject_id, lastHeartbeatAt: r.last_heartbeat_at }))
}

export interface HeartbeatResult {
  previous: DeviceAvailability
  previousTracking: TrackingState | null
}

/**
 * Records a heartbeat using server time; returns the prior effective state.
 * FOR NO KEY UPDATE serialises heartbeats for one device without blocking the
 * FOR KEY SHARE locks taken by foreign-key checks in concurrent ingestion.
 */
export async function recordHeartbeat(
  deps: Deps,
  deviceId: string,
  tracking: TrackingState,
  softwareVersion: string | undefined,
): Promise<HeartbeatResult | null> {
  const { db, clock, config } = deps
  const now = clock.now()
  return db.$transaction(async (tx) => {
    const before = await tx.$queryRaw<
      { availability: DeviceAvailability; last_heartbeat_at: Date | null; heartbeat_interval_seconds: number; last_tracking_state: TrackingState | null; revoked_at: Date | null }[]
    >`SELECT "availability", "last_heartbeat_at", "heartbeat_interval_seconds", "last_tracking_state", "revoked_at"
      FROM "devices" WHERE "id" = ${deviceId}::uuid FOR NO KEY UPDATE`
    const row = before[0]
    if (!row || row.revoked_at) return null
    const previous = effectiveAvailability(
      { revokedAt: null, lastHeartbeatAt: row.last_heartbeat_at, heartbeatIntervalSeconds: row.heartbeat_interval_seconds },
      now,
      config.DEVICE_MISSED_HEARTBEATS,
    )
    await tx.device.update({
      where: { id: deviceId },
      data: { lastHeartbeatAt: now, availability: 'ONLINE', lastTrackingState: tracking, ...(softwareVersion ? { softwareVersion } : {}) },
    })
    if (previous !== 'ONLINE' || row.availability !== 'ONLINE')
      await tx.deviceStatusChange.create({
        data: { deviceId, availability: 'ONLINE', reason: previous === 'NEVER_CONNECTED' ? 'first_heartbeat' : 'heartbeat_resumed', occurredAt: now },
      })
    return { previous: row.availability === 'ONLINE' ? previous : row.availability, previousTracking: row.last_tracking_state }
  })
}
