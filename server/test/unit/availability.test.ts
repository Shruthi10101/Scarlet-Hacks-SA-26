import { describe, expect, it } from 'vitest'
import { availabilityMeaning, effectiveAvailability } from '../../src/modules/devices/availability.js'
import { hashToken, newToken } from '../../src/lib/crypto.js'

describe('device availability', () => {
  const now = new Date('2026-12-01T12:00:00Z')
  const device = (secondsAgo: number | null, revoked = false) => ({
    revokedAt: revoked ? now : null,
    lastHeartbeatAt: secondsAgo === null ? null : new Date(now.getTime() - secondsAgo * 1000),
    heartbeatIntervalSeconds: 15,
  })

  it('derives availability from heartbeat age (3 missed intervals)', () => {
    expect(effectiveAvailability(device(null), now, 3)).toBe('NEVER_CONNECTED')
    expect(effectiveAvailability(device(44), now, 3)).toBe('ONLINE')
    expect(effectiveAvailability(device(46), now, 3)).toBe('UNAVAILABLE')
    expect(effectiveAvailability(device(1, true), now, 3)).toBe('REVOKED')
  })

  it('never describes unavailability as safety', () => {
    expect(availabilityMeaning.UNAVAILABLE).toMatch(/unknown/)
    expect(availabilityMeaning.UNAVAILABLE).toMatch(/not safe/)
  })
})

describe('tokens', () => {
  it('are prefixed, high-entropy and hashed deterministically', () => {
    const a = newToken('scs')
    expect(a).toMatch(/^scs_[A-Za-z0-9_-]{43}$/)
    expect(newToken('scs')).not.toBe(a)
    expect(hashToken(a)).toMatch(/^[0-9a-f]{64}$/)
    expect(hashToken(a)).toBe(hashToken(a))
  })
})
