import test from 'node:test'
import assert from 'node:assert/strict'
import process from 'node:process'
import { deviceBatch } from '../src/services/ingest.js'
const identity = {
  serverSessionId: crypto.randomUUID(),
  batchId: crypto.randomUUID(),
  mediaZeroUtcMs: 1700000000000,
}
const interval = {
  startMs: 0,
  endMs: 1000,
  coverage: 1,
  landmarks: ['private'],
  subjectId: 'private',
  sessionId: 'private',
}
const summary = {
  ...interval,
  active: 1,
  inactive: 0,
  missing: 0,
  quality: 0.9,
  orientationSeconds: { upright: 1, inclined: 0, horizontal: 0, raw: 'private' },
  values: { movement: 0.2, variability: 0, stillSeconds: 0, transitions: 0 },
}
const behavior = {
  ...interval,
  id: crypto.randomUUID(),
  ruleVersion: 'behavior-1',
  type: 'movement',
  observed: 0.2,
  reference: 1,
  baselineVersion: 'a/1',
  score: -3,
}
const research = {
  ...interval,
  id: crypto.randomUUID(),
  schemaVersion: 'experimental-observation/1',
  experimental: true,
  type: 'fall_like_transition',
  modelVersion: 'sc-logistic-3b-v1',
  featureSchemaVersion: 'coco17-motion-21-v1',
  score: 0.8,
  scoreSemantics: 'smoothed_uncalibrated_positive_class_score',
}
test('contract 1.0 uses server identity, stable retry keys and derived values only', async () => {
  const input = { ...identity, summary, behavior, research }
  const body = deviceBatch(input)
  assert.deepEqual(body, deviceBatch(input))
  assert.equal(body.contractVersion, '1.0')
  assert.equal(body.sessionId, identity.serverSessionId)
  assert.equal(JSON.stringify(body).includes('private'), false)
  assert.equal(body.events.length, 1)
  assert.equal(body.events[0].scoreKind, 'robust_deviation')
  assert.equal(body.predictions[0].scoreKind, 'uncalibrated_score')
  assert.equal(body.observations[0].endedAt, new Date(identity.mediaZeroUtcMs + 1000).toISOString())
  if (process.env.SIGNALCARE_INGEST_CONTRACT) {
    const { batchSchema } = await import(process.env.SIGNALCARE_INGEST_CONTRACT)
    batchSchema.parse(body)
  }
})
test('reject incomplete sessions, invalid time and non-experimental predictions', () => {
  assert.throws(() => deviceBatch(identity))
  assert.throws(() => deviceBatch({ ...identity, summary, serverSessionId: undefined }))
  assert.throws(() => deviceBatch({ ...identity, summary: { ...summary, startMs: -1 } }))
  assert.throws(() => deviceBatch({ ...identity, research: { ...research, experimental: false } }))
})
