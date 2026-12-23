export interface Preference {
  enabled: boolean
  eventTypes: string[]
  notifyDeviceUnavailable: boolean
  quietHoursStart: number | null
  quietHoursEnd: number | null
  timezone: string
}

export const defaultPreference: Preference = {
  enabled: true,
  eventTypes: [],
  notifyDeviceUnavailable: true,
  quietHoursStart: null,
  quietHoursEnd: null,
  timezone: 'UTC',
}

/** Minutes after local midnight in the given IANA time zone. */
export function localMinutes(at: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at)
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? 0)
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? 0)
  return hour * 60 + minute
}

export function inQuietHours(p: Preference, at: Date): boolean {
  if (p.quietHoursStart === null || p.quietHoursEnd === null || p.quietHoursStart === p.quietHoursEnd) return false
  const m = localMinutes(at, p.timezone)
  return p.quietHoursStart < p.quietHoursEnd
    ? m >= p.quietHoursStart && m < p.quietHoursEnd
    : m >= p.quietHoursStart || m < p.quietHoursEnd
}

/**
 * Whether a realtime message should be flagged for an attention-drawing
 * notification. Filters by event type only: there are deliberately no score
 * thresholds, because scores from different detectors are not comparable.
 */
export function shouldNotify(p: Preference, message: { type: string; payload: Record<string, unknown> }, at: Date): boolean {
  if (!p.enabled || inQuietHours(p, at)) return false
  if (message.type === 'event.created') {
    const eventType = message.payload.eventType
    return p.eventTypes.length === 0 || (typeof eventType === 'string' && p.eventTypes.includes(eventType))
  }
  if (message.type === 'device.availability') return p.notifyDeviceUnavailable && message.payload.availability === 'UNAVAILABLE'
  return false
}
