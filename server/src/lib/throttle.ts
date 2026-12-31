import { createHash } from 'node:crypto'
import type { Config } from '../config/env.js'
import type { Db } from './db.js'
import { tooManyRequests } from './errors.js'

/**
 * Database-backed throttling, shared by every API instance.
 *
 * An attempt is recorded *before* the password is verified, atomically, so a
 * burst of parallel guesses cannot all pass the check. A success clears the
 * counter. While locked, attempts are refused without verifying the password
 * and do not extend the lock, which bounds how long an attacker can lock out
 * the real user (AUTH_LOCKOUT_MAX_SECONDS at a time); password reset still works.
 *
 * Keys are SHA-256 of scope + identifier, so the table holds no emails.
 */
export type ThrottleScope = 'login' | 'reauth' | 'reset-request' | 'verify-request'

export function throttleKey(scope: ThrottleScope, identifier: string): string {
  return createHash('sha256').update(`signalcare:${scope}:${identifier.toLowerCase()}`).digest('hex')
}

export interface ThrottlePolicy {
  threshold: number
  windowSeconds: number
  baseLockSeconds: number
  maxLockSeconds: number
}

export function loginPolicy(config: Config): ThrottlePolicy {
  return {
    threshold: config.AUTH_LOCKOUT_THRESHOLD,
    windowSeconds: config.AUTH_LOCKOUT_WINDOW_MINUTES * 60,
    baseLockSeconds: config.AUTH_LOCKOUT_BASE_SECONDS,
    maxLockSeconds: config.AUTH_LOCKOUT_MAX_SECONDS,
  }
}

/** Requests for emails (verification, reset): a few per hour per account or address. */
export const emailRequestPolicy: ThrottlePolicy = { threshold: 3, windowSeconds: 3600, baseLockSeconds: 3600, maxLockSeconds: 3600 }

/**
 * Records an attempt. Throws 429 `{code}` when the key is locked or the
 * attempt crosses the threshold. Returns the attempt number in the window.
 *
 * Lock cycle: the first attempt past the threshold is refused and locks for
 * baseLockSeconds. When a lock expires exactly one attempt is let through and
 * the next, doubled lock (capped) starts at the same moment, so parallel
 * guesses in that instant are refused and a correct password still works
 * (success clears the row). A window with no active lock resets the count.
 * The row is locked FOR UPDATE, so concurrent attempts are counted exactly.
 */
export async function recordAttempt(db: Db, key: string, policy: ThrottlePolicy, now: Date, code = 'login_throttled'): Promise<number> {
  const windowCutoff = new Date(now.getTime() - policy.windowSeconds * 1000)
  const outcome = await db.$transaction(async (tx) => {
    await tx.$executeRaw`
      INSERT INTO "auth_throttles" ("key", "failures", "window_started_at", "locked_until", "updated_at")
      VALUES (${key}, 0, ${now}::timestamptz, NULL, ${now}::timestamptz)
      ON CONFLICT ("key") DO NOTHING`
    const rows = await tx.$queryRaw<{ failures: number; window_started_at: Date; locked_until: Date | null }[]>`
      SELECT "failures", "window_started_at", "locked_until" FROM "auth_throttles" WHERE "key" = ${key} FOR UPDATE`
    const row = rows[0]!
    if (row.locked_until && row.locked_until > now)
      return { refusedFor: (row.locked_until.getTime() - now.getTime()) / 1000, failures: row.failures }
    let { failures, window_started_at: windowStart, locked_until: lockedUntil } = row
    if (windowStart < windowCutoff) {
      failures = 0
      windowStart = now
      lockedUntil = null
    }
    failures += 1
    let refusedFor: number | null = null
    if (failures > policy.threshold) {
      const exponent = Math.min(20, failures - policy.threshold - 1)
      const seconds = Math.min(policy.maxLockSeconds, policy.baseLockSeconds * 2 ** exponent)
      // An expired lock earns one attempt (this one); otherwise this attempt is refused.
      if (!lockedUntil) refusedFor = seconds
      lockedUntil = new Date(now.getTime() + seconds * 1000)
    }
    await tx.$executeRaw`
      UPDATE "auth_throttles" SET "failures" = ${failures}, "window_started_at" = ${windowStart}::timestamptz,
        "locked_until" = ${lockedUntil}::timestamptz, "updated_at" = ${now}::timestamptz
      WHERE "key" = ${key}`
    return { refusedFor, failures }
  })
  if (outcome.refusedFor !== null) throw tooManyRequests(code, 'Too many attempts; try again later', outcome.refusedFor)
  return outcome.failures
}

/** Clears the counter after a successful attempt. */
export async function clearAttempts(db: Db, key: string): Promise<void> {
  await db.authThrottle.deleteMany({ where: { key } })
}
