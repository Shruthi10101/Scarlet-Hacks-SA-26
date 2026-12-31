import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from '../generated/prisma/client.js'

export type Db = PrismaClient
/** Interactive transaction client. */
export type Tx = Omit<PrismaClient, '$connect' | '$disconnect' | '$on' | '$transaction' | '$extends'>

/**
 * The Prisma pg adapter serialises Date parameters without an offset and
 * parses timestamptz results as UTC, so every connection must use a UTC
 * session time zone regardless of the server default. Without this, a server
 * configured for local time silently shifts stored instants.
 */
export const PG_SESSION_OPTIONS = '-c TimeZone=UTC'

export function createDb(url: string, max: number): Db {
  const adapter = new PrismaPg({ connectionString: url, max, options: PG_SESSION_OPTIONS })
  return new PrismaClient({ adapter })
}
