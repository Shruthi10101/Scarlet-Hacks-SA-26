import type { Config } from '../config/env.js'
import type { Bus } from '../lib/bus.js'
import type { Clock } from '../lib/clock.js'
import type { PasswordHasher } from '../lib/crypto.js'
import type { Db } from '../lib/db.js'
import type { Mailer } from '../lib/mailer.js'

export interface Deps {
  config: Config
  db: Db
  clock: Clock
  hasher: PasswordHasher
  bus: Bus
  mailer: Mailer
  /** Background work (email delivery) awaited on shutdown. */
  pending: Set<Promise<unknown>>
}

export interface AccountPrincipal {
  accountId: string
  authSessionId: string
}

export interface DevicePrincipal {
  deviceId: string
  subjectId: string
  /** 'previous' while a just-rotated credential is still inside its grace period. */
  credential?: 'current' | 'previous'
}

declare module 'fastify' {
  interface FastifyInstance {
    deps: Deps
  }
  interface FastifyRequest {
    account?: AccountPrincipal
    device?: DevicePrincipal
  }
}
