import { randomUUID } from 'node:crypto'

/** SYNTHETIC payload builders for tests. Values do not describe any real person. */

export function windowObservation(endedAt: Date, overrides: Record<string, unknown> = {}) {
  const startedAt = new Date(endedAt.getTime() - 30_000)
  return {
    observationId: randomUUID(),
    featureSchemaVersion: 'signalcare.window.v1',
    startedAt: startedAt.toISOString(),
    endedAt: endedAt.toISOString(),
    coverage: 0.97,
    trackingQuality: 0.88,
    features: {
      windowSeconds: 30,
      activeSeconds: 12.4,
      inactiveSeconds: 16.7,
      missingSeconds: 0.9,
      orientationSeconds: { upright: 25.1, inclined: 3.0, horizontal: 1.0 },
      movement: 0.21,
      variability: 0.08,
      stillSeconds: 9.5,
      transitions: 2.1,
    },
    ...overrides,
  }
}

export function behaviorEvent(endedAt: Date, overrides: Record<string, unknown> = {}) {
  return {
    eventId: randomUUID(),
    eventType: 'behavior.movement',
    detector: { kind: 'rule', id: 'behavior', version: 'behavior-1' },
    baselineVersion: `${randomUUID()}/0`,
    featureSchemaVersion: 'signalcare.window.v1',
    startedAt: new Date(endedAt.getTime() - 60_000).toISOString(),
    endedAt: endedAt.toISOString(),
    observedValue: 0.02,
    referenceValue: 0.24,
    score: -4.1,
    scoreKind: 'robust_deviation',
    coverage: 0.95,
    summary: 'Low movement across 2 consecutive 30s windows',
    ...overrides,
  }
}

export function prediction(endedAt: Date, overrides: Record<string, unknown> = {}) {
  return {
    predictionId: randomUUID(),
    modelId: 'synthetic-temporal-classifier',
    modelVersion: '0.0.0-test',
    featureSchemaVersion: 'synthetic.pose-sequence.v0',
    label: 'possible_fall',
    score: 0.42,
    scoreKind: 'uncalibrated_score',
    startedAt: new Date(endedAt.getTime() - 2_000).toISOString(),
    endedAt: endedAt.toISOString(),
    coverage: 1,
    trackingQuality: 0.9,
    ...overrides,
  }
}

export function batch(sessionId: string, parts: { observations?: unknown[]; predictions?: unknown[]; events?: unknown[] }, batchId = randomUUID()) {
  return { contractVersion: '1.0', batchId, sessionId, ...parts }
}
