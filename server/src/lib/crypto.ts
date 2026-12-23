import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { hash, verify } from '@node-rs/argon2'

/** `Algorithm.Argon2id` from @node-rs/argon2 (a const enum, unusable under verbatimModuleSyntax). */
const ARGON2ID = 2

/** Opaque credential prefixes make leaked tokens identifiable in scanners. */
export type TokenKind = 'scs' | 'scd' | 'sci' | 'sct'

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
