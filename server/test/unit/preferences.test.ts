import { describe, expect, it } from 'vitest'
import { defaultPreference, inQuietHours, localMinutes, shouldNotify } from '../../src/modules/notifications/preferences.js'

const event = (eventType: string) => ({ type: 'event.created', payload: { eventType, score: 99 } })

describe('notification preferences', () => {
  it('computes local minutes in a time zone', () => {
    expect(localMinutes(new Date('2026-12-01T23:30:00Z'), 'UTC')).toBe(23 * 60 + 30)
    expect(localMinutes(new Date('2026-12-01T23:30:00Z'), 'America/Chicago')).toBe(17 * 60 + 30)
  })

  it('handles quiet hours spanning midnight', () => {
    const p = { ...defaultPreference, quietHoursStart: 22 * 60, quietHoursEnd: 7 * 60 }
    expect(inQuietHours(p, new Date('2026-12-01T23:00:00Z'))).toBe(true)
    expect(inQuietHours(p, new Date('2026-12-01T06:59:00Z'))).toBe(true)
    expect(inQuietHours(p, new Date('2026-12-01T07:00:00Z'))).toBe(false)
  })

  it('filters by event type only, never by score', () => {
    const p = { ...defaultPreference, eventTypes: ['transition.possible_fall'] }
    const at = new Date('2026-12-01T12:00:00Z')
    expect(shouldNotify(p, event('transition.possible_fall'), at)).toBe(true)
    expect(shouldNotify(p, event('behavior.movement'), at)).toBe(false)
    expect(shouldNotify(defaultPreference, event('anything'), at)).toBe(true)
    expect(shouldNotify({ ...defaultPreference, enabled: false }, event('anything'), at)).toBe(false)
  })

  it('flags device unavailability when enabled', () => {
    const at = new Date('2026-12-01T12:00:00Z')
    const msg = { type: 'device.availability', payload: { availability: 'UNAVAILABLE' } }
    expect(shouldNotify(defaultPreference, msg, at)).toBe(true)
    expect(shouldNotify({ ...defaultPreference, notifyDeviceUnavailable: false }, msg, at)).toBe(false)
    expect(shouldNotify(defaultPreference, { ...msg, payload: { availability: 'ONLINE' } }, at)).toBe(false)
  })
})
