import type { Deps } from '../../app/context.js'
import { availabilityMeaning, effectiveAvailability } from '../devices/availability.js'

export type OverallStatus = 'OBSERVING' | 'NOT_OBSERVING' | 'UNAVAILABLE' | 'NO_DEVICES' | 'NO_CONSENT'

const explanations: Record<OverallStatus, string> = {
  OBSERVING: 'A device is online and reports a tracked person. Observations are experimental and may miss events.',
  NOT_OBSERVING: 'A device is online but is not currently tracking a person (paused, idle or tracking lost).',
  UNAVAILABLE:
    'No device has sent a recent heartbeat. Nothing is being observed; the monitored person’s state is unknown, not safe.',
  NO_DEVICES: 'No device is registered. Nothing is being observed.',
  NO_CONSENT: 'No active consent. Observations are not accepted.',
}

/** Current monitoring status. Used by REST and as the WebSocket snapshot. */
export async function subjectStatus(deps: Deps, subjectId: string) {
  const { db, clock, config } = deps
  const now = clock.now()
  const [consent, devices] = await Promise.all([
    db.consentRecord.findFirst({ where: { subjectId, withdrawnAt: null }, select: { id: true, scopes: true, grantedAt: true } }),
    db.device.findMany({
      where: { subjectId },
      orderBy: { createdAt: 'asc' },
      include: { sessions: { where: { status: 'ACTIVE' }, take: 1, select: { id: true, startedAt: true, lastObservationAt: true, sourceKind: true } } },
    }),
  ])
  const deviceStatus = devices.map((d) => {
    const availability = effectiveAvailability(d, now, config.DEVICE_MISSED_HEARTBEATS)
    const session = d.sessions[0] ?? null
    return {
      id: d.id,
      name: d.name,
      availability,
      meaning: availabilityMeaning[availability],
      lastHeartbeatAt: d.lastHeartbeatAt,
      // A stale tracking report is not evidence of anything.
      trackingState: availability === 'ONLINE' ? d.lastTrackingState : null,
      activeSession: session,
    }
  })
  const active = deviceStatus.filter((d) => d.availability !== 'REVOKED')
  let overall: OverallStatus
  if (!consent) overall = 'NO_CONSENT'
  else if (active.length === 0) overall = 'NO_DEVICES'
  else if (active.some((d) => d.availability === 'ONLINE' && d.activeSession && d.trackingState === 'OBSERVED')) overall = 'OBSERVING'
  else if (active.some((d) => d.availability === 'ONLINE')) overall = 'NOT_OBSERVING'
  else overall = 'UNAVAILABLE'
  const latest = deviceStatus
    .map((d) => d.activeSession?.lastObservationAt?.getTime() ?? 0)
    .reduce((a, b) => Math.max(a, b), 0)
  return {
    subjectId,
    evaluatedAt: now,
    overall,
    explanation: explanations[overall],
    consent: consent ? { active: true, consentId: consent.id, scopes: consent.scopes, grantedAt: consent.grantedAt } : { active: false, consentId: null, scopes: [], grantedAt: null },
    latestObservationAt: latest ? new Date(latest) : null,
    devices: deviceStatus,
  }
}

export type SubjectStatus = Awaited<ReturnType<typeof subjectStatus>>
