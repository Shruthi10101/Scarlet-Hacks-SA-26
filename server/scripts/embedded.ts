// Development and test helper: runs a real PostgreSQL server from the
// embedded-postgres binaries, for machines without Docker or a local install.
// Never used in production.
import EmbeddedPostgres from 'embedded-postgres'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createServer } from 'node:net'

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(() => (typeof address === 'object' && address ? resolve(address.port) : reject(new Error('No port'))))
    })
  })
}

export interface EmbeddedCluster {
  url(database: string): string
  createDatabase(name: string): Promise<void>
  stop(): Promise<void>
}

export async function startCluster(options: {
  dir: string
  port: number
  persistent: boolean
  /** Extra `postgres -c` style flags, e.g. to enable TLS in tests. */
  extraFlags?: string[]
}): Promise<EmbeddedCluster> {
  const user = 'signalcare'
  const password = 'signalcare-local-only'
  const pg = new EmbeddedPostgres({
    databaseDir: options.dir,
    port: options.port,
    user,
    password,
    persistent: options.persistent,
    authMethod: 'scram-sha-256',
    onLog: () => {},
    onError: () => {},
    postgresFlags: ['-c', 'max_connections=200', '-c', 'listen_addresses=127.0.0.1', '-c', 'TimeZone=UTC', ...(options.extraFlags ?? [])],
  })
  if (!existsSync(`${options.dir}/PG_VERSION`)) await pg.initialise()
  await pg.start()
  return {
    url: (database) =>
      `postgresql://${user}:${encodeURIComponent(password)}@127.0.0.1:${options.port}/${database}`,
    async createDatabase(name) {
      try {
        await pg.createDatabase(name)
      } catch (error) {
        if (!String(error).includes('already exists')) throw error
      }
    },
    stop: () => pg.stop(),
  }
}

export function migrate(databaseUrl: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('npx', ['prisma', 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: databaseUrl },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    child.stdout.on('data', (d) => (output += d))
    child.stderr.on('data', (d) => (output += d))
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`prisma migrate deploy failed:\n${output}`))))
  })
}
