/**
 * SignalCare edge → backend ingestion contract, version 1.x.
 * Human-readable specification: docs/integration-contract.md.
 *
 * Principles
 * - Model-agnostic: detectors and models identify themselves with id, version
 *   and feature schema version; unknown feature schemas are accepted as flat
 *   numeric maps.
 * - Three separate record kinds: derived observations, model predictions and
 *   reviewable behavioral events.
 * - Scores carry an explicit kind. The backend never thresholds them and never
 *   treats a heuristic deviation as a probability.
 * - Data minimisation: objects are strict, so unexpected fields (landmarks,
 *   images, identities) are rejected rather than silently stored.
 */
import { z } from 'zod'

export const CONTRACT_MAJOR = 1
/** Highest minor version this server understands. */
export const CONTRACT_MINOR = 0
export const CONTRACT_VERSION = `${CONTRACT_MAJOR}.${CONTRACT_MINOR}`

/** Parses "MAJOR.MINOR"; returns null when this server cannot accept it. */
export function supportedContract(version: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})$/.exec(version)
  if (!match) return false
  return Number(match[1]) === CONTRACT_MAJOR && Number(match[2]) <= CONTRACT_MINOR
}

const MAX_MEDIA_MS = Number.MAX_SAFE_INTEGER / 2
const MAX_INTERVAL_MS = 3_600_000

export const clientId = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._:/-]+$/, 'Use letters, digits and . _ : / -')
export const versionTag = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9._:+/-]+$/, 'Invalid version identifier')
export const typeTag = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z][A-Za-z0-9_.:-]*$/, 'Invalid type identifier')
const featureKey = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/, 'Invalid feature name')
const unit = z.number().min(0).max(1)
const nonNegative = z.number().min(0).max(Number.MAX_SAFE_INTEGER)
const isoTime = z.iso.datetime({ offset: true }).transform((v) => new Date(v))
const mediaMs = z.number().min(0).max(MAX_MEDIA_MS)

export const scoreKinds = ['calibrated_probability', 'uncalibrated_score', 'robust_deviation', 'none'] as const
export const scoreKindToDb = {
  calibrated_probability: 'CALIBRATED_PROBABILITY',
  uncalibrated_score: 'UNCALIBRATED_SCORE',
  robust_deviation: 'ROBUST_DEVIATION',
  none: 'NONE',
} as const

const interval = {
  startedAt: isoTime.describe('Absolute start of the evidence window (device clock, ISO 8601 with offset)'),
  endedAt: isoTime.describe('Absolute end of the evidence window'),
  mediaStartMs: mediaMs.optional().describe('Optional media-clock start in ms since session start'),
  mediaEndMs: mediaMs.optional(),
}

function checkInterval(
  v: { startedAt: Date; endedAt: Date; mediaStartMs?: number | undefined; mediaEndMs?: number | undefined },
  ctx: z.RefinementCtx,
) {
  // Refinements still run when a field already failed; only compare parsed dates.
  if (!(v.startedAt instanceof Date) || !(v.endedAt instanceof Date)) return
  const span = v.endedAt.getTime() - v.startedAt.getTime()
  if (span < 0) ctx.addIssue({ code: 'custom', path: ['endedAt'], message: 'endedAt must not precede startedAt' })
  if (span > MAX_INTERVAL_MS) ctx.addIssue({ code: 'custom', path: ['endedAt'], message: 'Interval exceeds 1 hour' })
  if (v.mediaStartMs !== undefined && v.mediaEndMs !== undefined && v.mediaEndMs < v.mediaStartMs)
    ctx.addIssue({ code: 'custom', path: ['mediaEndMs'], message: 'mediaEndMs must not precede mediaStartMs' })
}

function checkScore(v: { score?: number | null | undefined; scoreKind: (typeof scoreKinds)[number] }, ctx: z.RefinementCtx) {
  const score = v.score ?? null
  if (v.scoreKind === 'none' && score !== null)
    ctx.addIssue({ code: 'custom', path: ['score'], message: 'score must be null when scoreKind is none' })
  if (v.scoreKind !== 'none' && score === null)
    ctx.addIssue({ code: 'custom', path: ['score'], message: 'score is required for this scoreKind' })
  if (v.scoreKind === 'calibrated_probability' && score !== null && (score < 0 || score > 1))
    ctx.addIssue({ code: 'custom', path: ['score'], message: 'A calibrated probability must be within [0, 1]' })
}

// ---------------------------------------------------------------------------
// Feature schemas
// ---------------------------------------------------------------------------

/**
 * Phase 2 window summary (my-react-app/src/cv/behavior/windows.ts `Summary`).
 * Units: movement and variability in torso lengths/s, stillSeconds in s,
 * transitions per valid minute, *Seconds fields in s.
 */
export const windowV1Features = z
  .object({
    windowSeconds: z.number().positive().max(3600),
    activeSeconds: nonNegative,
    inactiveSeconds: nonNegative,
    missingSeconds: nonNegative,
    orientationSeconds: z.object({ upright: nonNegative, inclined: nonNegative, horizontal: nonNegative }).strict().nullable(),
    movement: nonNegative.nullable(),
    variability: nonNegative.nullable(),
    stillSeconds: nonNegative.nullable(),
    transitions: nonNegative.nullable(),
  })
  .strict()

/** Registered feature schemas are validated strictly. */
export const featureSchemas: Record<string, z.ZodType> = {
  'signalcare.window.v1': windowV1Features,
}

/** Any other feature schema: a flat map of at most 64 finite numbers or nulls. */
export const genericFeatures = z
  .record(featureKey, z.number().nullable())
  .refine((r) => Object.keys(r).length <= 64, 'At most 64 features')

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

export const observationSchema = z
  .object({
    observationId: clientId.describe('Client-generated idempotency key, unique within the session'),
    featureSchemaVersion: versionTag,
    ...interval,
    coverage: unit.describe('Valid observed seconds / elapsed seconds'),
    trackingQuality: unit.nullable().describe('Mean pose visibility over valid time; null if nothing was observed'),
    features: z.unknown(),
  })
  .strict()
  .superRefine((v, ctx) => {
    checkInterval(v, ctx)
    const schema = featureSchemas[v.featureSchemaVersion] ?? genericFeatures
    const parsed = schema.safeParse(v.features)
    if (!parsed.success)
      for (const issue of parsed.error.issues) ctx.addIssue({ ...issue, path: ['features', ...issue.path] } as never)
  })

export const predictionSchema = z
  .object({
    predictionId: clientId,
    modelId: versionTag.describe('Stable identifier of the model or rule, e.g. "phase3b-temporal-classifier"'),
    modelVersion: versionTag,
    featureSchemaVersion: versionTag,
    label: typeTag.describe('Predicted class or output name; meaning is defined by the model card'),
    score: z.number().nullable().optional(),
    scoreKind: z.enum(scoreKinds),
    ...interval,
    coverage: unit.nullable().optional(),
    trackingQuality: unit.nullable().optional(),
    outputs: z
      .record(featureKey, z.number())
      .refine((r) => Object.keys(r).length <= 32, 'At most 32 outputs')
      .optional()
      .describe('Optional per-class or auxiliary numeric outputs'),
  })
  .strict()
  .superRefine((v, ctx) => {
    checkInterval(v, ctx)
    checkScore(v, ctx)
  })

const evidenceValue = z.union([z.number(), z.string().max(64), z.boolean(), z.null()])

export const eventSchema = z
  .object({
    eventId: clientId.describe('Client-generated idempotency key, e.g. the Phase 2 BehaviorEvent.id'),
    eventType: typeTag.describe('e.g. behavior.movement, behavior.stillSeconds, transition.possible_fall'),
    detector: z
      .object({ kind: z.enum(['rule', 'model']), id: versionTag, version: versionTag })
      .strict()
      .describe('Rule or model that raised the event (Phase 2: rule / behavior / behavior-1)'),
    baselineVersion: z.string().min(1).max(96).nullable().optional(),
    featureSchemaVersion: versionTag.nullable().optional(),
    predictionId: clientId.optional().describe('predictionId of a prediction in the same session, if derived from one'),
    ...interval,
    observedValue: z.number().nullable().optional(),
    referenceValue: z.number().nullable().optional(),
    score: z.number().nullable().optional(),
    scoreKind: z.enum(scoreKinds),
    coverage: unit.nullable().optional(),
    trackingQuality: unit.nullable().optional(),
    summary: z.string().max(500).optional().describe('Short machine-generated evidence text; no personal details'),
    evidence: z
      .record(featureKey, evidenceValue)
      .refine((r) => Object.keys(r).length <= 32, 'At most 32 evidence fields')
      .optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    checkInterval(v, ctx)
    checkScore(v, ctx)
  })

export const batchSchema = z
  .object({
    contractVersion: z.string().max(16).describe(`"${CONTRACT_VERSION}"`),
    batchId: clientId.describe('Client-generated; retries reuse the same batchId and body'),
    sessionId: z.uuid().describe('Server session id from POST /v1/device/sessions'),
    sentAt: isoTime.optional(),
    observations: z.array(observationSchema).max(5000).default([]),
    predictions: z.array(predictionSchema).max(5000).default([]),
    events: z.array(eventSchema).max(500).default([]),
  })
  .strict()
  .refine((b) => b.observations.length + b.predictions.length + b.events.length > 0, 'Batch is empty')

export type Batch = z.infer<typeof batchSchema>
export type ObservationIn = z.infer<typeof observationSchema>
export type PredictionIn = z.infer<typeof predictionSchema>
export type EventIn = z.infer<typeof eventSchema>

// ---------------------------------------------------------------------------
// Bounded JSON for configuration blobs
// ---------------------------------------------------------------------------

type Json = string | number | boolean | null | Json[] | { [key: string]: Json }

function depth(value: unknown, level: number, max: number): boolean {
  if (level > max) return false
  if (Array.isArray(value)) return value.length <= 64 && value.every((v) => depth(v, level + 1, max))
  if (value && typeof value === 'object')
    return Object.keys(value).length <= 64 && Object.values(value).every((v) => depth(v, level + 1, max))
  return value === null || ['string', 'number', 'boolean'].includes(typeof value)
}

export const boundedJson = (maxBytes: number, maxDepth = 3) =>
  z
    .record(z.string().max(64), z.unknown())
    .refine((v) => depth(v, 0, maxDepth), `Must be plain JSON nested at most ${maxDepth} levels`)
    .refine((v) => Buffer.byteLength(JSON.stringify(v)) <= maxBytes, `Must be at most ${maxBytes} bytes`)
    .transform((v) => v as { [key: string]: Json })

export const sessionStartSchema = z
  .object({
    clientSessionId: clientId.describe('Edge session id (Phase 2 sessionId); idempotency key per device'),
    sourceKind: z.enum(['camera', 'file', 'synthetic']),
    startedAt: isoTime.optional().describe('Device clock; defaults to server time'),
    configuration: boundedJson(4096).optional().describe('Edge detector configuration, rule and feature schema versions'),
  })
  .strict()

const metricStatistic = z.object({ reference: z.number(), scale: z.number().positive() }).strict()

export const baselineSchema = z
  .object({
    contractVersion: z.string().max(16),
    snapshotId: clientId,
    sessionId: z.uuid().optional(),
    baselineVersion: z.string().min(1).max(96),
    featureSchemaVersion: versionTag,
    ruleVersion: versionTag.optional(),
    bucketIndex: z.number().int().min(0).max(23),
    bucketHours: z.number().int().min(1).max(24).refine((h) => 24 % h === 0, 'bucketHours must divide 24'),
    sampleCount: z.number().int().min(0).max(100_000),
    requiredSamples: z.number().int().min(1).max(100_000),
    mature: z.boolean(),
    capturedAt: isoTime,
    statistics: z
      .record(featureKey, metricStatistic)
      .refine((r) => Object.keys(r).length <= 32, 'At most 32 metrics')
      .describe('Per-metric robust reference (median) and scale; raw accepted rows are not sent'),
    configuration: boundedJson(4096).optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.bucketIndex >= 24 / v.bucketHours) ctx.addIssue({ code: 'custom', path: ['bucketIndex'], message: 'bucketIndex out of range' })
    if (v.sampleCount > v.requiredSamples) ctx.addIssue({ code: 'custom', path: ['sampleCount'], message: 'sampleCount exceeds requiredSamples' })
    if (v.mature && v.sampleCount !== v.requiredSamples)
      ctx.addIssue({ code: 'custom', path: ['mature'], message: 'A mature baseline must have sampleCount === requiredSamples' })
  })
