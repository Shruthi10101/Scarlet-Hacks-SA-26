// Database TLS: verify-full against a PostgreSQL server whose certificate is
// signed by a throwaway test CA. Proves that certificate *and* hostname are
// verified, so a wrong CA or a mismatched host is refused (M4).
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { freePort, migrate, startCluster, type EmbeddedCluster } from '../../scripts/embedded.js'
import { loadConfig } from '../../src/config/env.js'
import { createPostgresBus } from '../../src/lib/bus.js'
import { createDb } from '../../src/lib/db.js'
import { silentLog } from '../support/hooks.js'

const hasOpenssl = (() => {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

describe.skipIf(!hasOpenssl)('database TLS with certificate verification', () => {
  let certs: string
  let data: string
  let cluster: EmbeddedCluster
  let port: number

  const url = (host: string, query: string) => `postgresql://signalcare:signalcare-local-only@${host}:${port}/postgres?${query}`

  beforeAll(async () => {
    certs = mkdtempSync(join(tmpdir(), 'signalcare-tls-'))
    data = mkdtempSync(join(tmpdir(), 'signalcare-tls-pg-'))
    const ssl = (...args: string[]) => execFileSync('openssl', args, { cwd: certs, stdio: 'ignore' })
    ssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '2', '-subj', '/CN=SignalCare Test CA')
    ssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'other.key', '-out', 'other-ca.pem', '-days', '2', '-subj', '/CN=Unrelated CA')
    ssl('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'server.key', '-out', 'server.csr', '-subj', '/CN=localhost')
    writeFileSync(join(certs, 'ext.cnf'), 'subjectAltName=DNS:localhost\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n')
    ssl('x509', '-req', '-in', 'server.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'server.pem', '-days', '2', '-extfile', 'ext.cnf')
    chmodSync(join(certs, 'server.key'), 0o600)
    port = await freePort()
    cluster = await startCluster({
      dir: data,
      port,
      persistent: false,
      extraFlags: ['-c', 'ssl=on', '-c', `ssl_cert_file=${join(certs, 'server.pem')}`, '-c', `ssl_key_file=${join(certs, 'server.key')}`],
    })
  }, 120_000)

  afterAll(async () => {
    await cluster?.stop()
    rmSync(certs, { recursive: true, force: true })
    rmSync(data, { recursive: true, force: true })
  })

  it('connects with sslmode=verify-full and the issuing CA, encrypted', async () => {
    const good = url('localhost', `sslmode=verify-full&sslrootcert=${encodeURIComponent(join(certs, 'ca.pem'))}`)
    // The URL is what production validation expects.
    expect(() => loadConfig({ NODE_ENV: 'production', DATABASE_URL: good, REALTIME_BUS: 'postgres', TRUST_PROXY_HOPS: '1' })).not.toThrow()
    const db = createDb(good, 1)
    try {
      const rows = await db.$queryRaw<{ ssl: boolean }[]>`SELECT "ssl" FROM pg_stat_ssl WHERE "pid" = pg_backend_pid()`
      expect(rows[0]?.ssl).toBe(true)
    } finally {
      await db.$disconnect()
    }
    const bus = await createPostgresBus(good, silentLog)
    expect(bus.healthy()).toBe(true)
    await bus.close()
  })

  it('runs migrations over verify-full (as the container does at start-up)', async () => {
    await cluster.createDatabase('tls_migrations')
    const target = `postgresql://signalcare:signalcare-local-only@localhost:${port}/tls_migrations?sslmode=verify-full&sslrootcert=${encodeURIComponent(join(certs, 'ca.pem'))}`
    await migrate(target)
    const db = createDb(target, 1)
    try {
      const rows = await db.$queryRaw<{ n: bigint }[]>`SELECT count(*)::bigint AS n FROM "_prisma_migrations" WHERE "finished_at" IS NOT NULL`
      expect(Number(rows[0]?.n)).toBeGreaterThanOrEqual(2)
    } finally {
      await db.$disconnect()
    }
  }, 120_000)

  it('refuses a server certificate from a different CA', async () => {
    const client = new pg.Client({ connectionString: url('localhost', `sslmode=verify-full&sslrootcert=${encodeURIComponent(join(certs, 'other-ca.pem'))}`) })
    client.on('error', () => {})
    await expect(client.connect()).rejects.toThrow(/self[- ]signed|unable to verify|certificate/i)
    await client.end().catch(() => {})
  })

  it('refuses a host name the certificate does not cover', async () => {
    const client = new pg.Client({ connectionString: url('127.0.0.1', `sslmode=verify-full&sslrootcert=${encodeURIComponent(join(certs, 'ca.pem'))}`) })
    client.on('error', () => {})
    await expect(client.connect()).rejects.toThrow(/altnames|does not match|hostname/i)
    await client.end().catch(() => {})
  })
})
