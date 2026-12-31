/**
 * Reproducible synthetic load test for the SignalCare API.
 *
 *   npm run build && npm run bench
 *
 * Starts a fresh PostgreSQL (embedded, or BENCH_DATABASE_URL), runs the
 * compiled server as a separate process with production settings, and drives
 * it over real HTTP and WebSocket connections from this process. All payloads
 * are synthetic. Results are written to bench/results/.
 *
 * Tunables (env): BENCH_DURATION_S, BENCH_CONNECTIONS, BENCH_SESSIONS,
 * BENCH_BATCH, BENCH_SUSTAIN_S, BENCH_WS_CLIENTS, BENCH_WS_EVENTS.
 */
import autocannon from 'autocannon'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { Agent, fetch as poolFetch } from 'undici'
import WebSocket from 'ws'
import { freePort, migrate, startCluster, type EmbeddedCluster } from '../scripts/embedded.js'
import { createDb } from '../src/lib/db.js'
import { createRegistrationInvite } from '../src/modules/auth/invites.js'

const num = (name: string, fallback: number) => Number(process.env[name] ?? fallback)
/** Comma-separated subset of scenarios to run (default all): health,read,ingest,duplicates,realistic,stress,websocket */
const only = new Set((process.env.BENCH_ONLY ?? 'health,read,ingest,duplicates,realistic,stress,websocket').split(','))
const cfg = {
  durationS: num('BENCH_DURATION_S', 15),
  connections: num('BENCH_CONNECTIONS', 50),
  sessions: num('BENCH_SESSIONS', 200),
  batch: num('BENCH_BATCH', 10),
  sustainS: num('BENCH_SUSTAIN_S', 60),
  /** Realistic cadence: one 5 s window batch every 5 s, one heartbeat every 15 s. */
  realisticSessions: num('BENCH_REALISTIC_SESSIONS', 1000),
  realisticBatchEveryS: 5,
  realisticHeartbeatEveryS: 15,
  stressS: num('BENCH_STRESS_S', 30),
  /** Warm-up at the same cadence before each open-loop measurement (reported separately). */
  warmupS: num('BENCH_WARMUP_S', 30),
  sustainObservations: 5,
  wsClients: num('BENCH_WS_CLIENTS', 50),
  wsEvents: num('BENCH_WS_EVENTS', 400),
  wsRatePerS: 20,
  duplicateBatches: 1000,
}

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

function percentiles(samples: number[]) {
  if (samples.length === 0) return { count: 0, p50: null, p95: null, p99: null, max: null, mean: null }
  const s = Float64Array.from(samples).sort()
  const at = (p: number) => s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]!
  const mean = samples.reduce((a, b) => a + b, 0) / samples.length
  const r = (x: number) => Math.round(x * 100) / 100
  return { count: s.length, p50: r(at(50)), p95: r(at(95)), p99: r(at(99)), max: r(s[s.length - 1]!), mean: r(mean) }
}

const execFileAsync = promisify(execFile)

/** Per-process cumulative CPU seconds and RSS, via ps (macOS/Linux). Never blocks the event loop. */
async function sampleProcesses(pids: number[]): Promise<Map<number, { cpu: number; rssMb: number }>> {
  const result = new Map<number, { cpu: number; rssMb: number }>()
  if (pids.length === 0) return result
  try {
    const { stdout } = await execFileAsync('ps', ['-o', 'pid=,time=,rss=', '-p', pids.join(',')])
    for (const line of stdout.trim().split('\n')) {
      const [pid, time, kb] = line.trim().split(/\s+/)
      if (!pid || !time) continue
      let seconds = 0
      for (const part of time.split(/[:-]/).map(Number)) seconds = seconds * 60 + part
      result.set(Number(pid), { cpu: seconds, rssMb: Number(kb) / 1024 })
    }
  } catch {
    /* processes may exit between listing and sampling */
  }
  return result
}

async function postgresPids(dataDir: string | null): Promise<number[]> {
  if (!dataDir) return []
  const list = async (args: string[]) => {
    try {
      return (await execFileAsync('pgrep', args)).stdout.trim().split('\n').map(Number).filter(Boolean)
    } catch {
      return []
    }
  }
  const roots = await list(['-f', dataDir])
  const children = (await Promise.all(roots.map((pid) => list(['-P', String(pid)])))).flat()
  return [...new Set([...roots, ...children])]
}

const sumRss = (m: Map<number, { rssMb: number }>) => [...m.values()].reduce((a, b) => a + b.rssMb, 0)

/**
 * CPU is the per-PID delta of cumulative CPU time over the phase, so processes
 * that exit mid-phase are undercounted (never negative). PostgreSQL RSS sums
 * per-process RSS and double-counts shared buffers: treat it as an upper bound.
 */
class ResourceMonitor {
  private timer: NodeJS.Timeout | null = null
  private peak = { server: 0, postgres: 0 }
  private start = { server: new Map<number, { cpu: number; rssMb: number }>(), postgres: new Map<number, { cpu: number; rssMb: number }>(), wall: 0 }
  constructor(private serverPid: number, private dataDir: string | null) {}
  async begin() {
    this.peak = { server: 0, postgres: 0 }
    this.start = {
      server: await sampleProcesses([this.serverPid]),
      postgres: await sampleProcesses(await postgresPids(this.dataDir)),
      wall: performance.now(),
    }
    this.timer = setInterval(() => {
      void (async () => {
        this.peak.server = Math.max(this.peak.server, sumRss(await sampleProcesses([this.serverPid])))
        this.peak.postgres = Math.max(this.peak.postgres, sumRss(await sampleProcesses(await postgresPids(this.dataDir))))
      })()
    }, 1000)
  }
  async end() {
    if (this.timer) clearInterval(this.timer)
    const wall = (performance.now() - this.start.wall) / 1000
    const server = await sampleProcesses([this.serverPid])
    const postgres = await sampleProcesses(await postgresPids(this.dataDir))
    const delta = (now: Map<number, { cpu: number }>, before: Map<number, { cpu: number }>) =>
      [...now].reduce((total, [pid, v]) => total + Math.max(0, v.cpu - (before.get(pid)?.cpu ?? 0)), 0)
    const r = (x: number) => Math.round(x * 10) / 10
    return {
      wallSeconds: r(wall),
      serverCpuPercentOfOneCore: r((delta(server, this.start.server) / wall) * 100),
      postgresCpuPercentOfOneCore: this.dataDir ? r((delta(postgres, this.start.postgres) / wall) * 100) : null,
      serverPeakRssMb: r(Math.max(this.peak.server, sumRss(server))),
      postgresPeakRssMbUpperBound: this.dataDir ? r(Math.max(this.peak.postgres, sumRss(postgres))) : null,
    }
  }
}

async function json(base: string, method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}

/** WAL and checkpoint counters (PostgreSQL 17+), to attribute latency stalls. */
async function dbStats(client: pg.Client) {
  const wal = (await client.query('SELECT wal_bytes::bigint AS wal_bytes, wal_fpi::bigint AS fpi FROM pg_stat_wal')).rows[0]
  const cp = (await client.query('SELECT num_timed::bigint + num_requested::bigint AS checkpoints, num_requested::bigint AS requested, write_time + sync_time AS ms FROM pg_stat_checkpointer')).rows[0]
  return { walBytes: Number(wal.wal_bytes), fullPageImages: Number(wal.fpi), checkpoints: Number(cp.checkpoints), requestedCheckpoints: Number(cp.requested), checkpointMs: Number(cp.ms) }
}

function observation(endedAt: number, windowSeconds = 5) {
  return {
    observationId: randomUUID(),
    featureSchemaVersion: 'signalcare.window.v1',
    startedAt: new Date(endedAt - windowSeconds * 1000).toISOString(),
    endedAt: new Date(endedAt).toISOString(),
    coverage: 0.96,
    trackingQuality: 0.87,
    features: {
      windowSeconds,
      activeSeconds: 2.1,
      inactiveSeconds: 2.7,
      missingSeconds: 0.2,
      orientationSeconds: { upright: 4.5, inclined: 0.3, horizontal: 0 },
      movement: 0.19,
      variability: 0.07,
      stillSeconds: 1.4,
      transitions: 2,
    },
  }
}

function event(endedAt: number) {
  return {
    eventId: randomUUID(),
    eventType: 'behavior.movement',
    detector: { kind: 'rule', id: 'behavior', version: 'behavior-1' },
    startedAt: new Date(endedAt - 60_000).toISOString(),
    endedAt: new Date(endedAt).toISOString(),
    observedValue: 0.02,
    referenceValue: 0.2,
    score: -3.9,
    scoreKind: 'robust_deviation',
    coverage: 0.95,
    summary: 'Synthetic benchmark event',
  }
}

interface Session {
  ownerToken: string
  subjectId: string
  deviceToken: string
  sessionId: string
}

function runCannon(opts: autocannon.Options) {
  const latencies: number[] = []
  return new Promise<{ result: autocannon.Result; latencies: number[] }>((resolve, reject) => {
    const instance = autocannon(opts, (error, result) => (error ? reject(error) : resolve({ result, latencies })))
    instance.on('response', (_client: unknown, _status: number, _bytes: number, responseTime: number) => latencies.push(responseTime))
  })
}

function summarizeCannon(name: string, r: { result: autocannon.Result; latencies: number[] }, extra: Record<string, unknown> = {}) {
  const { result } = r
  return {
    name,
    durationSeconds: result.duration,
    connections: result.connections,
    requests: result.requests.total,
    requestsPerSecond: Math.round(result.requests.total / result.duration),
    non2xx: result.non2xx,
    errors: result.errors,
    timeouts: result.timeouts,
    latencyMs: percentiles(r.latencies),
    ...extra,
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  if (!existsSync(new URL('../dist/main.js', import.meta.url))) throw new Error('Run `npm run build` first')
  let cluster: EmbeddedCluster | null = null
  let dataDir: string | null = null
  let databaseUrl = process.env.BENCH_DATABASE_URL
  if (!databaseUrl) {
    dataDir = mkdtempSync(join(os.tmpdir(), 'signalcare-bench-pg-'))
    cluster = await startCluster({ dir: dataDir, port: await freePort(), persistent: false })
    await cluster.createDatabase('signalcare_bench')
    databaseUrl = cluster.url('signalcare_bench')
  }
  await migrate(databaseUrl)
  const pgClient = new pg.Client({ connectionString: databaseUrl })
  await pgClient.connect()
  const pgVersion = (await pgClient.query('SHOW server_version')).rows[0].server_version as string

  const port = await freePort()
  const base = `http://127.0.0.1:${port}`
  const serverEnv = {
    PATH: process.env.PATH ?? '',
    NODE_ENV: 'production',
    HOST: '127.0.0.1',
    PORT: String(port),
    DATABASE_URL: databaseUrl,
    DATABASE_POOL_MAX: '20',
    LOG_LEVEL: 'warn',
    // Limits are raised so the benchmark measures capacity, not the limiter.
    RATE_LIMIT_GLOBAL_PER_MINUTE: '100000000',
    RATE_LIMIT_DEVICE_PER_MINUTE: '100000000',
    RATE_LIMIT_AUTH_PER_MINUTE: '100000',
    RATE_LIMIT_REALTIME_PER_MINUTE: '100000',
    REALTIME_MAX_CONNECTIONS_PER_ACCOUNT: '100',
    DOCS_ENABLED: 'false',
    // Production validation (Phase 4b): the local benchmark database has no TLS,
    // runs one instance, sits behind no proxy and registers through invites.
    ALLOW_PLAINTEXT_DATABASE: 'true',
    REALTIME_BUS: 'local',
    TRUST_PROXY_HOPS: '0',
    REGISTRATION_MODE: 'invite',
    QUOTA_SUBJECTS_PER_ACCOUNT: '1000',
    QUOTA_DEVICES_PER_SUBJECT: '1000',
    QUOTA_INGEST_RECORDS_PER_DEVICE_PER_DAY: '1000000000',
    AUTH_LOCKOUT_THRESHOLD: '1000',
  }
  const nodeArgs = (process.env.BENCH_NODE_ARGS ?? '').split(' ').filter(Boolean)
  const server: ChildProcess = spawn('node', [...nodeArgs, 'dist/main.js'], { env: serverEnv, stdio: ['ignore', 'inherit', 'inherit'] })
  const cleanup = async () => {
    server.kill('SIGTERM')
    await new Promise((r) => server.once('exit', r))
    await pgClient.end().catch(() => {})
    await cluster?.stop().catch(() => {})
    if (dataDir) rmSync(dataDir, { recursive: true, force: true })
  }
  try {
    for (let i = 0; i < 100; i++) {
      try {
        if ((await fetch(`${base}/health/ready`)).ok) break
      } catch {
        /* starting */
      }
      await new Promise((r) => setTimeout(r, 100))
    }
    const resources = new ResourceMonitor(server.pid!, dataDir)
    let statsBefore = await dbStats(pgClient)
    const monitor = {
      begin: async () => {
        statsBefore = await dbStats(pgClient)
        await resources.begin()
      },
      end: async () => {
        const r = await resources.end()
        const after = await dbStats(pgClient)
        return {
          ...r,
          postgresWalMb: Math.round((after.walBytes - statsBefore.walBytes) / 2 ** 20),
          postgresFullPageImages: after.fullPageImages - statsBefore.fullPageImages,
          postgresCheckpoints: after.checkpoints - statsBefore.checkpoints,
          postgresRequestedCheckpoints: after.requestedCheckpoints - statsBefore.requestedCheckpoints,
          postgresCheckpointWriteSyncMs: Math.round(after.checkpointMs - statsBefore.checkpointMs),
        }
      },
    }
    const scenarios: Record<string, unknown>[] = []
    const idle = { server: Math.round(sumRss(await sampleProcesses([server.pid!]))), postgresUpperBound: Math.round(sumRss(await sampleProcesses(await postgresPids(dataDir)))) }

    // ---- Setup: owners, consented subjects, devices and active sessions ----
    const totalSessions = Math.max(cfg.sessions, only.has('realistic') ? cfg.realisticSessions : 0)
    console.log(`setup: ${totalSessions} monitored subjects…`)
    const ownerCount = Math.ceil(totalSessions / 10)
    const inviteDb = createDb(databaseUrl, 2)
    const invites = await Promise.all(Array.from({ length: ownerCount }, () => createRegistrationInvite(inviteDb, { days: 1, note: 'benchmark' }, new Date())))
    await inviteDb.$disconnect()
    const owners = await Promise.all(
      Array.from({ length: ownerCount }, async (_, i) => {
        const r = await json(base, 'POST', '/v1/auth/register', undefined, { email: `bench-${i}-${randomUUID()}@example.test`, password: 'benchmark password value', displayName: `Bench ${i}`, inviteToken: invites[i]!.token })
        return r.body.session.token as string
      }),
    )
    const sessions: Session[] = []
    let nextSetup = 0
    await Promise.all(
      Array.from({ length: 20 }, async () => {
        while (nextSetup < totalSessions) {
          const i = nextSetup++
          const ownerToken = owners[i % owners.length]!
          const subject = await json(base, 'POST', '/v1/subjects', ownerToken, { displayName: `Synthetic ${i}` })
          await json(base, 'POST', `/v1/subjects/${subject.body.id}/consents`, ownerToken, {
            basis: 'SELF',
            policyVersion: 'bench',
            scopes: ['derived_observations', 'model_predictions', 'behavioral_events', 'baseline_snapshots'],
            attestation: true,
          })
          const device = await json(base, 'POST', `/v1/subjects/${subject.body.id}/devices`, ownerToken, { name: `d${i}`, platform: 'bench' })
          await json(base, 'POST', '/v1/device/heartbeat', device.body.credential, { tracking: 'OBSERVED' })
          const s = await json(base, 'POST', '/v1/device/sessions', device.body.credential, { clientSessionId: randomUUID(), sourceKind: 'synthetic' })
          if (s.status !== 201) throw new Error(`setup failed: ${JSON.stringify(s.body)}`)
          sessions[i] = { ownerToken, subjectId: subject.body.id, deviceToken: device.body.credential, sessionId: s.body.id }
        }
      }),
    )
    const primary = sessions.slice(0, cfg.sessions)

    const sentBatches: { token: string; body: string }[] = []

    // ---- 1. Framework baseline: liveness endpoint ----
    if (only.has('health')) {
      console.log('scenario: health')
      await monitor.begin()
      const health = await runCannon({ url: `${base}/health/live`, connections: cfg.connections, duration: cfg.durationS })
      scenarios.push(summarizeCannon('GET /health/live (no database)', health, { resources: await monitor.end() }))

    
    }

    // ---- 2. Authenticated read with authorisation + query ----
    if (only.has('read')) {
      console.log('scenario: status read')
      let readIndex = 0
      await monitor.begin()
      const reads = await runCannon({
        url: base,
        connections: cfg.connections,
        duration: cfg.durationS,
        requests: [
          {
            method: 'GET',
            setupRequest: (req) => {
              const s = primary[readIndex++ % primary.length]!
              return { ...req, path: `/v1/subjects/${s.subjectId}/status`, headers: { authorization: `Bearer ${s.ownerToken}` } }
            },
          },
        ],
      })
      scenarios.push(summarizeCannon('GET /v1/subjects/:id/status (session auth + membership check + 2 queries)', reads, { resources: await monitor.end() }))

    
    }

    // ---- 3. Ingestion throughput (closed loop, max rate) ----
    if (only.has('ingest')) {
      console.log('scenario: ingest throughput')
      let ingestIndex = 0
      const beforeObs = Number((await pgClient.query('SELECT count(*) FROM observations')).rows[0].count)
      await monitor.begin()
      const ingest = await runCannon({
        url: base,
        connections: cfg.connections,
        duration: cfg.durationS,
        requests: [
          {
            method: 'POST',
            path: '/v1/device/ingest',
            setupRequest: (req) => {
              const s = primary[ingestIndex++ % primary.length]!
              const now = Date.now()
              const body = JSON.stringify({
                contractVersion: '1.0',
                batchId: randomUUID(),
                sessionId: s.sessionId,
                observations: Array.from({ length: cfg.batch }, (_, k) => observation(now - 1000 - k * 5000)),
              })
              if (sentBatches.length < cfg.duplicateBatches) sentBatches.push({ token: s.deviceToken, body })
              return { ...req, headers: { authorization: `Bearer ${s.deviceToken}`, 'content-type': 'application/json' }, body }
            },
          },
        ],
      })
      const ingestResources = await monitor.end()
      const afterObs = Number((await pgClient.query('SELECT count(*) FROM observations')).rows[0].count)
      const stored = afterObs - beforeObs
      scenarios.push(
        summarizeCannon(`POST /v1/device/ingest (${cfg.batch} observations per batch, ${cfg.sessions} sessions round-robin)`, ingest, {
          // Throughput counts only responses completed inside the timed window.
          observationsPerSecond: Math.round(((ingest.result.requests.total - ingest.result.non2xx) * cfg.batch) / ingest.result.duration),
          observationsInCountedResponses: (ingest.result.requests.total - ingest.result.non2xx) * cfg.batch,
          // Integrity check: rows stored >= counted (in-flight requests finish after the window closes).
          observationsStoredInDatabase: stored,
          resources: ingestResources,
        }),
      )

    
    }

    // ---- 4. Duplicate suppression ----
    if (only.has('duplicates') && sentBatches.length > 0) {
      console.log('scenario: duplicates')
      const beforeDup = Number((await pgClient.query('SELECT count(*) FROM observations')).rows[0].count)
      let dupIndex = 0
      let replayed = 0
      let duplicateItems = 0
      let acceptedItems = 0
      const dupLatencies: number[] = []
      await monitor.begin()
      const dupStart = performance.now()
      await Promise.all(
        Array.from({ length: cfg.connections }, async () => {
          while (dupIndex < sentBatches.length * 2) {
            const i = dupIndex++
            const original = sentBatches[i % sentBatches.length]!
            // Even: exact replay (same batchId). Odd: same records under a new batchId.
            const body = i % 2 === 0 ? original.body : JSON.stringify({ ...JSON.parse(original.body), batchId: randomUUID() })
            const t0 = performance.now()
            const res = await fetch(`${base}/v1/device/ingest`, { method: 'POST', headers: { authorization: `Bearer ${original.token}`, 'content-type': 'application/json' }, body })
            const r = (await res.json()) as { replayed: boolean; counts: { observations: { duplicate: number; accepted: number } } }
            dupLatencies.push(performance.now() - t0)
            if (r.replayed) replayed++
            else {
              duplicateItems += r.counts.observations.duplicate
              acceptedItems += r.counts.observations.accepted
            }
          }
        }),
      )
      const dupSeconds = (performance.now() - dupStart) / 1000
      const afterDup = Number((await pgClient.query('SELECT count(*) FROM observations')).rows[0].count)
      scenarios.push({
        name: 'Duplicate suppression (replayed batches and re-sent records)',
        requests: dupIndex,
        requestsPerSecond: Math.round(dupIndex / dupSeconds),
        exactBatchReplays: replayed,
        recordsResentUnderNewBatchId: duplicateItems + acceptedItems,
        recordsReportedDuplicate: duplicateItems,
        newRowsInserted: afterDup - beforeDup,
        latencyMs: percentiles(dupLatencies),
        resources: await monitor.end(),
      })

    
    }

    // ---- 5. Concurrent monitoring sessions (open loop, staggered phases) ----
    /**
     * Requests share a bounded pool of persistent connections, as they would
     * behind a load balancer (an ALB keeps connections to each target open).
     */
    const OPEN_LOOP_CONNECTIONS = 64
    const openLoop = async (pool: Session[], seconds: number, batchEvery: number, heartbeatEvery: number, windowSeconds: number) => {
      const dispatcher = new Agent({ connections: OPEN_LOOP_CONNECTIONS, keepAliveTimeout: 60_000, pipelining: 1 })
      const hbLat: number[] = []
      const inLat: number[] = []
      const timeline: { at: number; ms: number }[] = []
      const serverMs: number[] = []
      let failures = 0
      const pending: Promise<void>[] = []
      const start = performance.now() + 100
      const timed = async (sink: number[], token: string, path: string, body: unknown) => {
        const t0 = performance.now()
        try {
          const res = await poolFetch(`${base}${path}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body), dispatcher })
          await res.arrayBuffer()
          const timing = /dur=([\d.]+)/.exec(res.headers.get('server-timing') ?? '')
          if (timing) serverMs.push(Number(timing[1]))
          if (!res.ok) failures++
        } catch {
          failures++
        }
        sink.push(performance.now() - t0)
        timeline.push({ at: (t0 - start) / 1000, ms: performance.now() - t0 })
      }
      await Promise.all(
        pool.map(async (s, index) => {
          const phase = (index / pool.length) * batchEvery * 1000
          for (let t = 0; t < seconds; t += batchEvery) {
            const wait = start + phase + t * 1000 - performance.now()
            if (wait > 0) await new Promise((r) => setTimeout(r, wait))
            const now = Date.now()
            // Fire without awaiting so a slow response never delays the next send.
            if (t % heartbeatEvery === 0) pending.push(timed(hbLat, s.deviceToken, '/v1/device/heartbeat', { tracking: 'OBSERVED' }))
            pending.push(
              timed(inLat, s.deviceToken, '/v1/device/ingest', {
                contractVersion: '1.0',
                batchId: randomUUID(),
                sessionId: s.sessionId,
                observations: Array.from({ length: cfg.sustainObservations }, (_, k) => observation(now - 500 - k * windowSeconds * 1000, windowSeconds)),
              }),
            )
          }
        }),
      )
      await Promise.all(pending)
      await dispatcher.close()
      // Latency by 15 s window shows whether slow requests cluster in time (e.g. warm-up).
      const windows: Record<string, ReturnType<typeof percentiles>> = {}
      for (let w = 0; w < seconds; w += 15) windows[`${w}-${w + 15}s`] = percentiles(timeline.filter((x) => x.at >= w && x.at < w + 15).map((x) => x.ms))
      return { serverHandlerMs: percentiles(serverMs), latencyByWindowMs: windows, clientConnections: OPEN_LOOP_CONNECTIONS, failures, requests: hbLat.length + inLat.length, heartbeatLatencyMs: percentiles(hbLat), ingestLatencyMs: percentiles(inLat) }
    }

    if (only.has('realistic')) {
      console.log(`scenario: ${cfg.realisticSessions} concurrent sessions at device cadence for ${cfg.sustainS}s`)
      const pool = sessions.slice(0, cfg.realisticSessions)
      const warmup = await openLoop(pool, cfg.warmupS, cfg.realisticBatchEveryS, cfg.realisticHeartbeatEveryS, 1)
      await monitor.begin()
      const r = await openLoop(pool, cfg.sustainS, cfg.realisticBatchEveryS, cfg.realisticHeartbeatEveryS, 1)
      scenarios.push({
        name: `Concurrent sessions at device cadence: ${cfg.realisticSessions} sessions, each 1 batch (${cfg.sustainObservations} observations) per ${cfg.realisticBatchEveryS}s and 1 heartbeat per ${cfg.realisticHeartbeatEveryS}s, staggered`,
        durationSeconds: cfg.sustainS,
        offeredRequestsPerSecond: Math.round(cfg.realisticSessions / cfg.realisticBatchEveryS + cfg.realisticSessions / cfg.realisticHeartbeatEveryS),
        ...r,
        warmupExcluded: { seconds: cfg.warmupS, failures: warmup.failures, ingestLatencyMs: warmup.ingestLatencyMs, heartbeatLatencyMs: warmup.heartbeatLatencyMs },
        resources: await monitor.end(),
      })
    }

    if (only.has('stress')) {
      console.log(`scenario: stress ${cfg.sessions} sessions at 1 Hz for ${cfg.stressS}s`)
      const warmup = await openLoop(primary, Math.min(cfg.warmupS, 10), 1, 1, 1)
      await monitor.begin()
      const r = await openLoop(primary, cfg.stressS, 1, 1, 1)
      scenarios.push({
        name: `Stress: ${cfg.sessions} sessions, each 1 heartbeat + 1 batch (${cfg.sustainObservations} observations) every second, staggered`,
        durationSeconds: cfg.stressS,
        offeredRequestsPerSecond: cfg.sessions * 2,
        ...r,
        warmupExcluded: { seconds: Math.min(cfg.warmupS, 10), failures: warmup.failures, ingestLatencyMs: warmup.ingestLatencyMs },
        resources: await monitor.end(),
      })
    }

    // ---- 6. WebSocket delivery latency ----
    if (only.has('websocket')) {
      console.log('scenario: websocket fan-out')
      const target = primary[0]!
      const wsBase = base.replace('http', 'ws')
      const received = new Map<string, number[]>()
      const serverToReceive: number[] = []
      const clients: WebSocket[] = []
      for (let i = 0; i < cfg.wsClients; i++) {
        const t = await json(base, 'POST', '/v1/realtime/tickets', target.ownerToken)
        if (t.status !== 201) throw new Error(`ticket request failed with ${t.status}`)
        const ws = new WebSocket(`${wsBase}/v1/realtime?ticket=${t.body.ticket}`)
        await new Promise((r, j) => {
          ws.once('open', r)
          ws.once('error', j)
        })
        ws.on('message', (data) => {
          const m = JSON.parse(data.toString())
          if (m.type !== 'event.created') return
          const now = Date.now()
          const list = received.get(m.payload.id) ?? []
          list.push(now)
          received.set(m.payload.id, list)
          serverToReceive.push(now - new Date(m.occurredAt).getTime())
        })
        ws.send(JSON.stringify({ type: 'subscribe', subjectId: target.subjectId, topics: ['events'] }))
        clients.push(ws)
      }
      await new Promise((r) => setTimeout(r, 500))
      const sendTimes = new Map<string, number>()
      await monitor.begin()
      for (let i = 0; i < cfg.wsEvents; i++) {
        const t0 = Date.now()
        const res = await json(base, 'POST', '/v1/device/ingest', target.deviceToken, {
          contractVersion: '1.0',
          batchId: randomUUID(),
          sessionId: target.sessionId,
          events: [event(t0 - 1000)],
        })
        sendTimes.set(res.body.events[0].id, t0)
        await new Promise((r) => setTimeout(r, 1000 / cfg.wsRatePerS))
      }
      await new Promise((r) => setTimeout(r, 1000))
      const wsResources = await monitor.end()
      const endToEnd: number[] = []
      let delivered = 0
      for (const [id, sent] of sendTimes) for (const at of received.get(id) ?? []) {
        endToEnd.push(at - sent)
        delivered++
      }
      for (const c of clients) c.close()
      scenarios.push({
        name: `WebSocket delivery: ${cfg.wsClients} subscribers, ${cfg.wsEvents} events at ${cfg.wsRatePerS}/s`,
        expectedDeliveries: cfg.wsEvents * cfg.wsClients,
        deliveries: delivered,
        ingestRequestToClientReceiveMs: percentiles(endToEnd),
        commitToClientReceiveMs: percentiles(serverToReceive),
        resources: wsResources,
      })
    }

    // ---- Report ----
    const tableSizes = (await pgClient.query(`SELECT relname, n_live_tup FROM pg_stat_user_tables WHERE relname IN ('observations','behavioral_events','ingest_batches') ORDER BY relname`)).rows
    const report = {
      generatedAt: new Date().toISOString(),
      label: process.env.BENCH_LABEL ?? 'full',
      scenariosRun: [...only],
      disclaimer: 'Synthetic workload on a single development machine. Load generator, API and PostgreSQL share the same CPU; results are indicative, not production capacity.',
      hardware: { cpu: os.cpus()[0]?.model, cores: os.cpus().length, memoryGb: Math.round(os.totalmem() / 2 ** 30), platform: `${os.type()} ${os.release()} ${os.arch()}` },
      software: { node: process.version, postgres: pgVersion, postgresSource: dataDir ? 'embedded-postgres (default settings, TimeZone=UTC)' : 'BENCH_DATABASE_URL' },
      configuration: { ...cfg, server: { NODE_ENV: 'production', DATABASE_POOL_MAX: 20, LOG_LEVEL: 'warn', rateLimits: 'raised to measure capacity', processes: 1 } },
      idleRssMb: idle,
      scenarios,
      finalRowCounts: tableSizes,
    }
    const dir = new URL('./results/', import.meta.url)
    mkdirSync(dir, { recursive: true })
    const stamp = report.generatedAt.slice(0, 10)
    const label = process.env.BENCH_LABEL ? `-${process.env.BENCH_LABEL}` : ''
    writeFileSync(new URL(`benchmark-${stamp}${label}.json`, dir), JSON.stringify(report, null, 2) + '\n')
    console.log(JSON.stringify(report, null, 2))
  } finally {
    await cleanup()
  }
}

await main()
