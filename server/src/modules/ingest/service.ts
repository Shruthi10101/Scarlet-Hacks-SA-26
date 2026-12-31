import type { Deps, DevicePrincipal } from '../../app/context.js'
import { AppError, conflict, isForeignKeyViolation, notFound, unprocessable } from '../../lib/errors.js'
import { retryTransaction } from '../../lib/locks.js'
import type { Prisma } from '../../generated/prisma/client.js'
import { CONTRACT_VERSION, scoreKindToDb, supportedContract, type Batch, type EventIn, type ObservationIn, type PredictionIn } from './contract.js'

type Kind = 'observations' | 'predictions' | 'events'
export type ItemStatus = 'accepted' | 'duplicate' | 'rejected'

export interface BatchResult {
  batchId: string
  sessionId: string
  contractVersion: string
  replayed: boolean
  receivedAt: string
  counts: Record<Kind, { accepted: number; duplicate: number; rejected: number }>
  /** Accepted observations whose window ended before one already received for the session. */
  outOfOrder: number
  rejected: { kind: Kind; id: string; reason: string }[]
  events: { eventId: string; id: string | null; status: ItemStatus }[]
}

/** Consent scope each record kind requires. */
const scopeFor: Record<Kind, string> = {
  observations: 'derived_observations',
  predictions: 'model_predictions',
  events: 'behavioral_events',
}

interface Interval {
  startedAt: Date
  endedAt: Date
}

interface SessionContext {
  id: string
  subjectId: string
  status: 'ACTIVE' | 'ENDED'
  startedAt: Date
  endedAt: Date | null
  lastObservationAt: Date | null
  consent: { grantedAt: Date; withdrawnAt: Date | null; scopes: string[] }
}

interface SessionRow {
  id: string
  device_id: string
  subject_id: string
  status: 'ACTIVE' | 'ENDED'
  started_at: Date
  ended_at: Date | null
  end_reason: string | null
  last_observation_at: Date | null
  granted_at: Date
  withdrawn_at: Date | null
  scopes: string[]
  revoked_at: Date | null
}

function toContext(principal: DevicePrincipal, row: SessionRow | undefined): SessionContext {
  if (!row || row.device_id !== principal.deviceId) throw notFound('Session')
  if (row.revoked_at) throw new AppError(401, 'unauthorized', 'Device credential is invalid or revoked')
  if (row.withdrawn_at || row.end_reason === 'CONSENT_WITHDRAWN')
    throw new AppError(403, 'consent_withdrawn', 'Consent for this session was withdrawn; data is not accepted')
  if (row.end_reason === 'DEVICE_REVOKED') throw conflict('session_closed', 'Session was closed because the device was revoked')
  return {
    id: row.id,
    subjectId: row.subject_id,
    status: row.status,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    lastObservationAt: row.last_observation_at,
    consent: { grantedAt: row.granted_at, withdrawnAt: row.withdrawn_at, scopes: row.scopes },
  }
}

const sessionQuery = (tx: Tx | Deps['db'], sessionId: string) =>
  tx.$queryRaw<SessionRow[]>`
    SELECT s."id", s."device_id", s."subject_id", s."status", s."started_at", s."ended_at", s."end_reason", s."last_observation_at",
           c."granted_at", c."withdrawn_at", c."scopes", d."revoked_at"
    FROM "monitoring_sessions" s
    JOIN "consent_records" c ON c."id" = s."consent_id"
    JOIN "devices" d ON d."id" = s."device_id"
    WHERE s."id" = ${sessionId}::uuid`

/** Unlocked pre-check for fast failure; the authoritative check runs inside the transaction. */
export async function sessionForDevice(deps: Deps, principal: DevicePrincipal, sessionId: string): Promise<SessionContext> {
  return toContext(principal, (await sessionQuery(deps.db, sessionId))[0])
}

/**
 * Re-reads the session inside the ingest transaction with FOR SHARE on its
 * consent record and device. Withdrawal (UPDATE consent_records) and device
 * revocation (UPDATE devices) therefore wait for this transaction to commit,
 * and a batch that starts after them sees the new state and is refused.
 */
export async function lockSessionForIngest(tx: Tx, principal: DevicePrincipal, sessionId: string): Promise<SessionContext> {
  const refs = await tx.$queryRaw<{ consent_id: string; device_id: string }[]>`
    SELECT "consent_id", "device_id" FROM "monitoring_sessions" WHERE "id" = ${sessionId}::uuid`
  const ref = refs[0]
  if (!ref || ref.device_id !== principal.deviceId) throw notFound('Session')
  // Explicit statements keep the documented order: consent_records, then devices.
  await tx.$queryRaw`SELECT 1 FROM "consent_records" WHERE "id" = ${ref.consent_id}::uuid FOR SHARE`
  await tx.$queryRaw`SELECT 1 FROM "devices" WHERE "id" = ${ref.device_id}::uuid FOR SHARE`
  return toContext(principal, (await sessionQuery(tx, sessionId))[0])
}

/**
 * Timestamp policy. Device clocks may drift by CLOCK_SKEW_SECONDS. Buffered
 * records are accepted out of order, including after a normal session end,
 * as long as they fall inside the session and are not older than
 * MAX_OBSERVATION_AGE_HOURS.
 */
export function timestampProblem(deps: Deps, session: SessionContext, item: Interval, now: Date): string | null {
  const skew = deps.config.CLOCK_SKEW_SECONDS * 1000
  const earliest = Math.max(session.startedAt.getTime(), session.consent.grantedAt.getTime()) - skew
  if (item.startedAt.getTime() < earliest) return 'before_session_or_consent'
  if (item.endedAt.getTime() > now.getTime() + skew) return 'future_timestamp'
  if (item.endedAt.getTime() < now.getTime() - deps.config.MAX_OBSERVATION_AGE_HOURS * 3_600_000) return 'stale'
  if (session.endedAt && item.endedAt.getTime() > session.endedAt.getTime() + skew) return 'after_session_end'
  return null
}

const iso = (d: Date) => d.toISOString()

interface Inserted {
  insertedObservations: Map<string, string>
  insertedPredictions: Map<string, string>
  insertedEvents: Map<string, string>
}

/**
 * Ingests one batch in one transaction:
 *   1. lock consent + device FOR SHARE and re-validate the session
 *   2. claim (device, batchId) — a concurrent identical batch waits here, then replays
 *   3. triage, insert with ON CONFLICT DO NOTHING, update last_observation_at
 *   4. add accepted records to the device's daily usage (rolls back on quota)
 *   5. store the result for replay
 * Realtime messages are published only after commit.
 */
export async function ingestBatch(
  deps: Deps,
  principal: DevicePrincipal,
  batch: Batch,
  payloadHash: string,
): Promise<BatchResult> {
  const { db, clock, config } = deps
  if (!supportedContract(batch.contractVersion))
    throw unprocessable('unsupported_contract_version', `Contract version ${batch.contractVersion} is not supported; this server accepts ${CONTRACT_VERSION}`)
  const total = batch.observations.length + batch.predictions.length + batch.events.length
  if (total > config.INGEST_MAX_ITEMS)
    throw unprocessable('batch_too_large', `A batch may contain at most ${config.INGEST_MAX_ITEMS} records`)

  const stored = await replay(deps, principal.deviceId, batch.batchId, payloadHash)
  if (stored) return stored
  await sessionForDevice(deps, principal, batch.sessionId)

  const now = clock.now()
  let committed: { result: BatchResult; session: SessionContext; parts: Parts; inserted: Inserted } | null
  try {
    committed = await retryTransaction(() =>
      db.$transaction(async (tx) => {
        // Locks first (consent, device), then rows that reference the session.
        const session = await lockSessionForIngest(tx, principal, batch.sessionId)
        const claimed = await tx.$queryRaw<{ id: string }[]>`
          INSERT INTO "ingest_batches" ("id", "device_id", "session_id", "batch_id", "contract_version", "payload_hash", "received_at")
          VALUES (gen_random_uuid(), ${principal.deviceId}::uuid, ${session.id}::uuid, ${batch.batchId}, ${batch.contractVersion}, ${payloadHash}, ${now}::timestamptz)
          ON CONFLICT ("device_id", "batch_id") DO NOTHING
          RETURNING "id"`
        // A concurrent request with the same batchId committed first.
        if (claimed.length === 0) return null

        const result = emptyResult(batch, session, now)
        const parts = triageBatch(deps, session, batch, result, now)

        const inserted: Inserted = {
          insertedObservations: await insertObservations(tx, session.id, parts.observations, now),
          insertedPredictions: await insertPredictions(tx, session.id, parts.predictions, now),
          insertedEvents: await insertEvents(tx, session.id, parts.events, now),
        }

        // Out-of-order accounting against the latest window already stored.
        let latest = session.lastObservationAt?.getTime() ?? -Infinity
        for (const o of parts.observations) {
          if (!inserted.insertedObservations.has(o.observationId)) continue
          if (o.endedAt.getTime() < latest) result.outOfOrder++
          latest = Math.max(latest, o.endedAt.getTime())
        }
        if (Number.isFinite(latest))
          await tx.$executeRaw`
            UPDATE "monitoring_sessions"
            SET "last_observation_at" = ${new Date(latest)}::timestamptz
            WHERE "id" = ${session.id}::uuid
              AND ("last_observation_at" IS NULL OR "last_observation_at" < ${new Date(latest)}::timestamptz)`

        tally(result, 'observations', parts.observations, (o) => o.observationId, inserted.insertedObservations)
        tally(result, 'predictions', parts.predictions, (p) => p.predictionId, inserted.insertedPredictions)
        tally(result, 'events', parts.events, (e) => e.eventId, inserted.insertedEvents)

        const accepted = inserted.insertedObservations.size + inserted.insertedPredictions.size + inserted.insertedEvents.size
        if (accepted > 0) await addUsage(deps, tx, principal.deviceId, now, accepted)

        await tx.ingestBatch.update({ where: { id: claimed[0]!.id }, data: { result: result as unknown as Prisma.InputJsonObject } })
        return { result, session, parts, inserted }
      }),
    )
  } catch (error) {
    // The session was deleted concurrently (retention or a deletion request).
    if (isForeignKeyViolation(error)) throw notFound('Session')
    throw error
  }

  if (!committed) {
    const replayed = await replay(deps, principal.deviceId, batch.batchId, payloadHash)
    if (!replayed) throw conflict('batch_in_progress', 'This batch is still being processed; retry shortly')
    return replayed
  }

  const { result, session, parts, inserted } = committed
  publish(deps, session.subjectId, session.id, now, parts.observations, parts.predictions, parts.events, inserted)
  return result
}

interface Parts {
  observations: ObservationIn[]
  predictions: PredictionIn[]
  events: EventIn[]
}

function emptyResult(batch: Batch, session: SessionContext, now: Date): BatchResult {
  return {
    batchId: batch.batchId,
    sessionId: session.id,
    contractVersion: batch.contractVersion,
    replayed: false,
    receivedAt: iso(now),
    counts: {
      observations: { accepted: 0, duplicate: 0, rejected: 0 },
      predictions: { accepted: 0, duplicate: 0, rejected: 0 },
      events: { accepted: 0, duplicate: 0, rejected: 0 },
    },
    outOfOrder: 0,
    rejected: [],
    events: [],
  }
}

/** Splits items into insert candidates, rejecting semantic problems and in-batch repeats. */
function triageBatch(deps: Deps, session: SessionContext, batch: Batch, result: BatchResult, now: Date): Parts {
  function triage<T extends Interval>(kind: Kind, items: T[], key: (item: T) => string): T[] {
    const seen = new Set<string>()
    const keep: T[] = []
    const consented = session.consent.scopes.includes(scopeFor[kind])
    for (const item of items) {
      const id = key(item)
      if (seen.has(id)) {
        result.counts[kind].duplicate++
        if (kind === 'events') result.events.push({ eventId: id, id: null, status: 'duplicate' })
        continue
      }
      seen.add(id)
      const reason = consented ? timestampProblem(deps, session, item, now) : 'scope_not_consented'
      if (reason) {
        result.counts[kind].rejected++
        result.rejected.push({ kind, id, reason })
        if (kind === 'events') result.events.push({ eventId: id, id: null, status: 'rejected' })
      } else keep.push(item)
    }
    return keep
  }
  return {
    observations: triage('observations', batch.observations, (o) => o.observationId),
    predictions: triage('predictions', batch.predictions, (p) => p.predictionId),
    events: triage('events', batch.events, (e) => e.eventId),
  }
}

function tally<T>(result: BatchResult, kind: Kind, items: T[], key: (item: T) => string, inserted: Map<string, string>) {
  for (const item of items) {
    const id = key(item)
    const serverId = inserted.get(id)
    result.counts[kind][serverId ? 'accepted' : 'duplicate']++
    if (kind === 'events') result.events.push({ eventId: id, id: serverId ?? null, status: serverId ? 'accepted' : 'duplicate' })
  }
}

/** Adds accepted records to today's (UTC) usage and rolls the batch back when over quota. */
async function addUsage(deps: Deps, tx: Tx, deviceId: string, now: Date, records: number) {
  const day = now.toISOString().slice(0, 10)
  const rows = await tx.$queryRaw<{ records: number }[]>`
    INSERT INTO "device_ingest_usage" ("device_id", "day", "records") VALUES (${deviceId}::uuid, ${day}::date, ${records})
    ON CONFLICT ("device_id", "day") DO UPDATE SET "records" = "device_ingest_usage"."records" + EXCLUDED."records"
    RETURNING "records"`
  const limit = deps.config.QUOTA_INGEST_RECORDS_PER_DEVICE_PER_DAY
  if ((rows[0]?.records ?? 0) > limit) {
    const tomorrow = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)
    throw new AppError(429, 'ingest_quota_exceeded', `This device reached its daily limit of ${limit} records; nothing in this batch was stored`, {
      quota: 'ingest_records_per_device_per_day',
      limit,
      retryAfterSeconds: Math.ceil((tomorrow - now.getTime()) / 1000),
    })
  }
}

async function replay(deps: Deps, deviceId: string, batchId: string, payloadHash: string): Promise<BatchResult | null> {
  const existing = await deps.db.ingestBatch.findUnique({ where: { deviceId_batchId: { deviceId, batchId } } })
  if (!existing) return null
  if (existing.payloadHash !== payloadHash)
    throw conflict('batch_id_reused', 'batchId was already used with a different payload')
  if (!existing.result) return null
  return { ...(existing.result as unknown as BatchResult), replayed: true }
}

type Tx = Parameters<Parameters<Deps['db']['$transaction']>[0]>[0]

/** INSERT … ON CONFLICT DO NOTHING RETURNING: exact, race-free duplicate detection in one statement. */
async function insertObservations(tx: Tx, sessionId: string, items: ObservationIn[], now: Date): Promise<Map<string, string>> {
  if (items.length === 0) return new Map()
  const rows = items.map((o) => ({
    client_id: o.observationId,
    fsv: o.featureSchemaVersion,
    started_at: iso(o.startedAt),
    ended_at: iso(o.endedAt),
    media_start_ms: o.mediaStartMs ?? null,
    media_end_ms: o.mediaEndMs ?? null,
    coverage: o.coverage,
    tracking_quality: o.trackingQuality,
    features: o.features,
  }))
  const returned = await tx.$queryRaw<{ id: string; client_observation_id: string }[]>`
    INSERT INTO "observations" ("id", "session_id", "client_observation_id", "feature_schema_version", "started_at", "ended_at",
      "media_start_ms", "media_end_ms", "coverage", "tracking_quality", "features", "received_at")
    SELECT gen_random_uuid(), ${sessionId}::uuid, x.client_id, x.fsv, x.started_at, x.ended_at,
      x.media_start_ms, x.media_end_ms, x.coverage, x.tracking_quality, x.features, ${now}::timestamptz
    FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS x(
      client_id text, fsv text, started_at timestamptz, ended_at timestamptz, media_start_ms float8,
      media_end_ms float8, coverage float8, tracking_quality float8, features jsonb)
    ON CONFLICT ("session_id", "client_observation_id") DO NOTHING
    RETURNING "id", "client_observation_id"`
  return new Map(returned.map((r) => [r.client_observation_id, r.id]))
}

async function insertPredictions(tx: Tx, sessionId: string, items: PredictionIn[], now: Date): Promise<Map<string, string>> {
  if (items.length === 0) return new Map()
  const rows = items.map((p) => ({
    client_id: p.predictionId,
    model_id: p.modelId,
    model_version: p.modelVersion,
    fsv: p.featureSchemaVersion,
    label: p.label,
    score: p.score ?? null,
    score_kind: scoreKindToDb[p.scoreKind],
    started_at: iso(p.startedAt),
    ended_at: iso(p.endedAt),
    coverage: p.coverage ?? null,
    tracking_quality: p.trackingQuality ?? null,
    outputs: p.outputs ?? null,
  }))
  const returned = await tx.$queryRaw<{ id: string; client_prediction_id: string }[]>`
    INSERT INTO "model_predictions" ("id", "session_id", "client_prediction_id", "model_id", "model_version", "feature_schema_version",
      "label", "score", "score_kind", "started_at", "ended_at", "coverage", "tracking_quality", "outputs", "received_at")
    SELECT gen_random_uuid(), ${sessionId}::uuid, x.client_id, x.model_id, x.model_version, x.fsv,
      x.label, x.score, x.score_kind::"ScoreKind", x.started_at, x.ended_at, x.coverage, x.tracking_quality, x.outputs, ${now}::timestamptz
    FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS x(
      client_id text, model_id text, model_version text, fsv text, label text, score float8, score_kind text,
      started_at timestamptz, ended_at timestamptz, coverage float8, tracking_quality float8, outputs jsonb)
    ON CONFLICT ("session_id", "client_prediction_id") DO NOTHING
    RETURNING "id", "client_prediction_id"`
  return new Map(returned.map((r) => [r.client_prediction_id, r.id]))
}

async function insertEvents(tx: Tx, sessionId: string, items: EventIn[], now: Date): Promise<Map<string, string>> {
  if (items.length === 0) return new Map()
  // Link to predictions already stored for this session (any batch).
  const referenced = [...new Set(items.map((e) => e.predictionId).filter((id): id is string => !!id))]
  const predictionIds = new Map<string, string>()
  if (referenced.length) {
    const found = await tx.modelPrediction.findMany({
      where: { sessionId, clientPredictionId: { in: referenced } },
      select: { id: true, clientPredictionId: true },
    })
    for (const p of found) predictionIds.set(p.clientPredictionId, p.id)
  }
  const rows = items.map((e) => ({
    client_id: e.eventId,
    event_type: e.eventType,
    detector_kind: e.detector.kind === 'rule' ? 'RULE' : 'MODEL',
    detector_id: e.detector.id,
    detector_version: e.detector.version,
    baseline_version: e.baselineVersion ?? null,
    fsv: e.featureSchemaVersion ?? null,
    prediction_id: e.predictionId ? (predictionIds.get(e.predictionId) ?? null) : null,
    started_at: iso(e.startedAt),
    ended_at: iso(e.endedAt),
    observed_value: e.observedValue ?? null,
    reference_value: e.referenceValue ?? null,
    score: e.score ?? null,
    score_kind: scoreKindToDb[e.scoreKind],
    coverage: e.coverage ?? null,
    tracking_quality: e.trackingQuality ?? null,
    summary: e.summary ?? null,
    evidence: e.evidence ?? null,
  }))
  const returned = await tx.$queryRaw<{ id: string; client_event_id: string }[]>`
    INSERT INTO "behavioral_events" ("id", "session_id", "client_event_id", "event_type", "detector_kind", "detector_id",
      "detector_version", "baseline_version", "feature_schema_version", "prediction_id", "started_at", "ended_at",
      "observed_value", "reference_value", "score", "score_kind", "coverage", "tracking_quality", "summary", "evidence",
      "status", "received_at", "updated_at")
    SELECT gen_random_uuid(), ${sessionId}::uuid, x.client_id, x.event_type, x.detector_kind::"DetectorKind", x.detector_id,
      x.detector_version, x.baseline_version, x.fsv, x.prediction_id, x.started_at, x.ended_at,
      x.observed_value, x.reference_value, x.score, x.score_kind::"ScoreKind", x.coverage, x.tracking_quality, x.summary, x.evidence,
      'OPEN', ${now}::timestamptz, ${now}::timestamptz
    FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS x(
      client_id text, event_type text, detector_kind text, detector_id text, detector_version text, baseline_version text,
      fsv text, prediction_id uuid, started_at timestamptz, ended_at timestamptz, observed_value float8, reference_value float8,
      score float8, score_kind text, coverage float8, tracking_quality float8, summary text, evidence jsonb)
    ON CONFLICT ("session_id", "client_event_id") DO NOTHING
    RETURNING "id", "client_event_id"`
  return new Map(returned.map((r) => [r.client_event_id, r.id]))
}

/** Realtime fan-out after commit. Payloads are bounded: one summary per batch plus one message per new event. */
function publish(
  deps: Deps,
  subjectId: string,
  sessionId: string,
  now: Date,
  observations: ObservationIn[],
  predictions: PredictionIn[],
  events: EventIn[],
  inserted: { insertedObservations: Map<string, string>; insertedPredictions: Map<string, string>; insertedEvents: Map<string, string> },
) {
  const occurredAt = iso(now)
  const newObservations = observations.filter((o) => inserted.insertedObservations.has(o.observationId))
  if (newObservations.length) {
    const latest = newObservations.reduce((a, b) => (b.endedAt > a.endedAt ? b : a))
    deps.bus.publish({
      kind: 'subject',
      subjectId,
      topic: 'observations',
      type: 'observation.batch',
      occurredAt,
      payload: {
        sessionId,
        accepted: newObservations.length,
        latest: {
          id: inserted.insertedObservations.get(latest.observationId),
          featureSchemaVersion: latest.featureSchemaVersion,
          startedAt: iso(latest.startedAt),
          endedAt: iso(latest.endedAt),
          coverage: latest.coverage,
          trackingQuality: latest.trackingQuality,
          features: latest.features as Record<string, unknown>,
        },
      },
    })
  }
  const newPredictions = predictions.filter((p) => inserted.insertedPredictions.has(p.predictionId))
  if (newPredictions.length)
    deps.bus.publish({
      kind: 'subject',
      subjectId,
      topic: 'observations',
      type: 'prediction.batch',
      occurredAt,
      payload: {
        sessionId,
        accepted: newPredictions.length,
        models: [...new Set(newPredictions.map((p) => `${p.modelId}@${p.modelVersion}`))].slice(0, 10),
      },
    })
  for (const e of events) {
    const id = inserted.insertedEvents.get(e.eventId)
    if (!id) continue
    deps.bus.publish({
      kind: 'subject',
      subjectId,
      topic: 'events',
      type: 'event.created',
      occurredAt,
      payload: {
        id,
        sessionId,
        eventType: e.eventType,
        detector: e.detector,
        startedAt: iso(e.startedAt),
        endedAt: iso(e.endedAt),
        score: e.score ?? null,
        scoreKind: e.scoreKind,
        coverage: e.coverage ?? null,
        summary: e.summary ?? null,
        status: 'OPEN',
      },
    })
  }
}
