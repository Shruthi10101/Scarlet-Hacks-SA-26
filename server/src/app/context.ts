import type { Config } from '../config/env.js'
import type { Bus } from '../lib/bus.js'
import type { Clock } from '../lib/clock.js'
import type { PasswordHasher } from '../lib/crypto.js'
import type { Db } from '../lib/db.js'

export interface Deps {
  config: Config
  db: Db
  clock: Clock
  hasher: PasswordHasher
  bus: Bus
}

export interface AccountPrincipal {
  accountId: string
  authSessionId: string
}

export interface DevicePrincipal {
  deviceId: string
  subjectId: string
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
