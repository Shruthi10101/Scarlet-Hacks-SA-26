// Seeds clearly labelled SYNTHETIC demonstration data.
//   npm run db:seed
// Every seeded subject has origin = SYNTHETIC_DEMO, consent basis
// DEMONSTRATION and session source SYNTHETIC; seeded accounts use the
// reserved .invalid domain. The values are generated, not recorded.
// Re-running replaces previous demo data. Refuses to run in production.
import 'dotenv/config'
import { randomBytes, randomUUID } from 'node:crypto'
import { createPasswordHasher, hashToken, newToken } from '../src/lib/crypto.js'
import { createDb } from '../src/lib/db.js'

if (process.env.NODE_ENV === 'production') {
  console.error('Refusing to seed demonstration data in production.')
  process.exit(1)
}
const url = process.env.DATABASE_URL
if (!url) throw new Error('DATABASE_URL is required')

const db = createDb(url, 2)
const hasher = createPasswordHasher(19456, 2)
const DEMO_DOMAIN = '@signalcare.invalid'
const password = process.env.SEED_DEMO_PASSWORD ?? randomBytes(12).toString('base64url')

/** Deterministic PRNG so the demo looks the same on every run. */
function mulberry32(seed: number) {
  return () => {
    seed |= 0
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const rand = mulberry32(20261223)
const round = (n: number, d = 3) => Math.round(n * 10 ** d) / 10 ** d

async function main() {
  const old = await db.account.findMany({ where: { email: { endsWith: DEMO_DOMAIN } }, select: { id: true } })
  await db.subject.deleteMany({ where: { origin: 'SYNTHETIC_DEMO' } })
  await db.account.deleteMany({ where: { id: { in: old.map((o) => o.id) } } })

  const passwordHash = await hasher.hash(password)
  const owner = await db.account.create({ data: { email: `demo-owner${DEMO_DOMAIN}`, passwordHash, displayName: 'Demo owner (synthetic)' } })
  const caregiver = await db.account.create({ data: { email: `demo-caregiver${DEMO_DOMAIN}`, passwordHash, displayName: 'Demo caregiver (synthetic)' } })

  const now = new Date()
  const sessionStart = new Date(now.getTime() - 2 * 3_600_000)
  const subject = await db.subject.create({
    data: {
      displayName: 'Demo resident (synthetic data)',
      origin: 'SYNTHETIC_DEMO',
      retentionDays: 30,
      createdById: owner.id,
      memberships: { create: [{ accountId: owner.id, role: 'OWNER' }, { accountId: caregiver.id, role: 'CAREGIVER', grantedById: owner.id }] },
    },
  })
  const consent = await db.consentRecord.create({
    data: {
      subjectId: subject.id,
      basis: 'DEMONSTRATION',
      policyVersion: 'demo-synthetic',
      scopes: ['derived_observations', 'model_predictions', 'behavioral_events', 'baseline_snapshots'],
      grantedById: owner.id,
      grantedAt: new Date(sessionStart.getTime() - 60_000),
    },
  })
  const credential = newToken('scd')
  const device = await db.device.create({
    data: {
      subjectId: subject.id,
      name: 'Demo tablet (synthetic)',
      platform: 'simulator',
      tokenHash: hashToken(credential),
      credentialExpiresAt: new Date(Date.now() + 90 * 86_400_000),
      registeredById: owner.id,
      heartbeatIntervalSeconds: 15,
    },
  })
  const session = await db.monitoringSession.create({
    data: { subjectId: subject.id, deviceId: device.id, consentId: consent.id, clientSessionId: `demo-${randomUUID()}`, sourceKind: 'SYNTHETIC', startedAt: sessionStart },
  })

  // 2 hours of 30 s windows; the last 15 minutes show low movement.
  const windows = 240
  const observations = Array.from({ length: windows }, (_, i) => {
    const endedAt = new Date(sessionStart.getTime() + (i + 1) * 30_000)
    const quiet = i >= windows - 30
    const coverage = i % 47 === 13 ? round(0.3 + rand() * 0.3) : round(0.92 + rand() * 0.08)
    const movement = quiet ? round(0.01 + rand() * 0.02) : round(0.15 + rand() * 0.12)
    const valid = 30 * coverage
    const active = quiet ? round(valid * 0.05, 1) : round(valid * (0.35 + rand() * 0.3), 1)
    return {
      sessionId: session.id,
      clientObservationId: `demo-obs-${i}`,
      featureSchemaVersion: 'signalcare.window.v1',
      startedAt: new Date(endedAt.getTime() - 30_000),
      endedAt,
      mediaStartMs: i * 30_000,
      mediaEndMs: (i + 1) * 30_000,
      coverage,
      trackingQuality: round(0.78 + rand() * 0.15),
      features: {
        windowSeconds: 30,
        activeSeconds: active,
        inactiveSeconds: round(valid - active, 1),
        missingSeconds: round(30 - valid, 1),
        orientationSeconds: { upright: round(valid * 0.85, 1), inclined: round(valid * 0.1, 1), horizontal: round(valid * 0.05, 1) },
        movement,
        variability: round(movement * (0.3 + rand() * 0.2)),
        stillSeconds: quiet ? round(valid * 0.9, 1) : round(2 + rand() * 8, 1),
        transitions: quiet ? 0 : round(1 + rand() * 2, 2),
      },
      receivedAt: new Date(endedAt.getTime() + 2_000),
    }
  })
  await db.observation.createMany({ data: observations })
  const last = observations[observations.length - 1]!.endedAt
  await db.monitoringSession.update({ where: { id: session.id }, data: { lastObservationAt: last } })

  const baselineVersion = `${randomUUID()}/0`
  await db.baselineSnapshot.create({
    data: {
      subjectId: subject.id,
      deviceId: device.id,
      sessionId: session.id,
      clientSnapshotId: `${baselineVersion}/6`,
      baselineVersion,
      featureSchemaVersion: 'signalcare.window.v1',
      ruleVersion: 'behavior-1',
      bucketIndex: 0,
      bucketHours: 24,
      sampleCount: 6,
      requiredSamples: 6,
      mature: true,
      statistics: { movement: { reference: 0.21, scale: 0.05 }, variability: { reference: 0.08, scale: 0.05 }, stillSeconds: { reference: 6.5, scale: 2 }, transitions: { reference: 2, scale: 1 } },
      capturedAt: new Date(sessionStart.getTime() + 4 * 60_000),
    },
  })

  const lowStart = observations[windows - 30]!.startedAt
  const event = await db.behavioralEvent.create({
    data: {
      sessionId: session.id,
      clientEventId: `demo-evt-${randomUUID()}`,
      eventType: 'behavior.movement',
      detectorKind: 'RULE',
      detectorId: 'behavior',
      detectorVersion: 'behavior-1',
      baselineVersion,
      featureSchemaVersion: 'signalcare.window.v1',
      startedAt: lowStart,
      endedAt: new Date(lowStart.getTime() + 60_000),
      observedValue: 0.02,
      referenceValue: 0.21,
      score: -3.8,
      scoreKind: 'ROBUST_DEVIATION',
      coverage: 0.94,
      summary: 'Low movement across 2 consecutive 30s windows (synthetic demo)',
    },
  })
  const prediction = await db.modelPrediction.create({
    data: {
      sessionId: session.id,
      clientPredictionId: `demo-pred-${randomUUID()}`,
      modelId: 'demo-placeholder-model',
      modelVersion: '0.0.0-demo',
      featureSchemaVersion: 'demo.pose-sequence.v0',
      label: 'possible_fall',
      score: 0.9,
      scoreKind: 'UNCALIBRATED_SCORE',
      startedAt: new Date(now.getTime() - 50 * 60_000),
      endedAt: new Date(now.getTime() - 50 * 60_000 + 2_000),
      coverage: 1,
      trackingQuality: 0.85,
    },
  })
  const reviewed = await db.behavioralEvent.create({
    data: {
      sessionId: session.id,
      clientEventId: `demo-evt-${randomUUID()}`,
      eventType: 'transition.possible_fall',
      detectorKind: 'MODEL',
      detectorId: prediction.modelId,
      detectorVersion: prediction.modelVersion,
      predictionId: prediction.id,
      startedAt: prediction.startedAt,
      endedAt: prediction.endedAt,
      score: 0.9,
      scoreKind: 'UNCALIBRATED_SCORE',
      coverage: 1,
      summary: 'Fall-like transition flagged for review (synthetic demo)',
      status: 'RESOLVED',
      acknowledgedAt: new Date(prediction.endedAt.getTime() + 60_000),
      acknowledgedById: caregiver.id,
      resolvedAt: new Date(prediction.endedAt.getTime() + 120_000),
      resolvedById: caregiver.id,
      resolutionNote: 'Demo: person sat down quickly on the sofa',
    },
  })
  await db.eventReview.create({ data: { eventId: reviewed.id, reviewerId: caregiver.id, label: 'DISMISSED', createdAt: reviewed.resolvedAt! } })
  await db.deviceStatusChange.create({ data: { deviceId: device.id, availability: 'ONLINE', reason: 'first_heartbeat', occurredAt: sessionStart } })
  await db.auditLog.create({ data: { actorType: 'SYSTEM', subjectId: subject.id, action: 'demo.seeded', metadata: { observations: windows, events: 2 } } })

  console.log('Seeded SYNTHETIC demonstration data (origin = SYNTHETIC_DEMO):')
  console.log(`  owner      demo-owner${DEMO_DOMAIN}`)
  console.log(`  caregiver  demo-caregiver${DEMO_DOMAIN}`)
  console.log(`  password   ${process.env.SEED_DEMO_PASSWORD ? '(from SEED_DEMO_PASSWORD)' : password}`)
  console.log(`  subject    ${subject.id}`)
  console.log(`  device     ${device.id}`)
  console.log(`  device credential (for scripts/simulate-device.ts): ${credential}`)
  console.log(`  ${windows} observations, 1 prediction, 2 events (1 open), 1 baseline snapshot`)
  void event
}

main()
  .catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
  .finally(() => db.$disconnect())
