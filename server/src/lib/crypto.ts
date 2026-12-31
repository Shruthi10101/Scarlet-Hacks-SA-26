import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { hash, verify } from '@node-rs/argon2'
import { serviceUnavailable } from './errors.js'

/** `Algorithm.Argon2id` from @node-rs/argon2 (a const enum, unusable under verbatimModuleSyntax). */
const ARGON2ID = 2

/**
 * Opaque credential prefixes make leaked tokens identifiable in scanners.
 * scs session · scd device · sci caregiver invitation · sct WebSocket ticket ·
 * sri registration invite · sev email verification · spr password reset
 */
export type TokenKind = 'scs' | 'scd' | 'sci' | 'sct' | 'sri' | 'sev' | 'spr'

/** 256-bit random token, e.g. `scs_<43 base64url chars>`. */
export function newToken(kind: TokenKind): string {
  return `${kind}_${randomBytes(32).toString('base64url')}`
}

/**
 * Tokens carry 256 bits of entropy, so a fast hash is appropriate: lookup
 * stays O(1) by indexed hash and a database leak does not reveal usable tokens.
 */
export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

export interface PasswordHasher {
  hash(password: string): Promise<string>
  verify(stored: string, password: string): Promise<boolean>
  /** Burns comparable time when the account does not exist. */
  dummyVerify(password: string): Promise<void>
}

export interface HashLimits {
  /** Hashes computed at once. */
  concurrency: number
  /** Callers allowed to wait; beyond this the call fails fast with 503. */
  queue: number
}

/**
 * Bounds password hashing so that a flood of logins or registrations cannot
 * exhaust CPU, memory (argon2 uses ARGON2_MEMORY_KIB per hash) or the libuv
 * thread pool shared with other I/O. Excess callers get 503 server_busy.
 */
export function boundedHasher(inner: PasswordHasher, limits: HashLimits): PasswordHasher & { stats(): { active: number; waiting: number } } {
  let active = 0
  const waiting: (() => void)[] = []
  async function run<T>(task: () => Promise<T>): Promise<T> {
    if (active >= limits.concurrency) {
      if (waiting.length >= limits.queue) throw serviceUnavailable('server_busy', 'Too many sign-in requests right now; retry shortly', 2)
      await new Promise<void>((resolve) => waiting.push(resolve))
    } else active++
    try {
      return await task()
    } finally {
      const next = waiting.shift()
      if (next) next()
      else active--
    }
  }
  return {
    hash: (password) => run(() => inner.hash(password)),
    verify: (stored, password) => run(() => inner.verify(stored, password)),
    dummyVerify: (password) => run(() => inner.dummyVerify(password)),
    stats: () => ({ active, waiting: waiting.length }),
  }
}

/** argon2id with OWASP-recommended minimum parameters by default. */
export function createPasswordHasher(memoryCost: number, timeCost: number): PasswordHasher {
  const options = { algorithm: ARGON2ID, memoryCost, timeCost, parallelism: 1 }
  let dummy: Promise<string> | undefined
  return {
    hash: (password) => hash(password, options),
    async verify(stored, password) {
      try {
        return await verify(stored, password)
      } catch {
        return false
      }
    },
    async dummyVerify(password) {
      dummy ??= hash(randomBytes(16).toString('hex'), options)
      await verify(await dummy, password).catch(() => false)
    },
  }
}
