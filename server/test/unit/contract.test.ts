import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { baselineSchema, batchSchema, supportedContract } from '../../src/modules/ingest/contract.js'

const dir = new URL('../fixtures/contract/', import.meta.url).pathname
const load = (name: string) => JSON.parse(readFileSync(join(dir, name), 'utf8'))

describe('integration contract fixtures', () => {
  it('every fixture is labelled synthetic', () => {
    const files = [...readdirSync(dir).filter((f) => f.endsWith('.json')), ...readdirSync(join(dir, 'invalid')).map((f) => `invalid/${f}`)]
    expect(files.length).toBeGreaterThanOrEqual(9)
    for (const f of files) expect(load(f)._fixture, f).toMatch(/^SYNTHETIC/)
  })

  it('accepts the Phase 2 window, behavior event and fall-like transition batch', () => {
    const parsed = batchSchema.parse(load('phase2-window-batch.json').payload)
    expect(parsed.observations).toHaveLength(2)
    expect(parsed.events.map((e) => e.scoreKind)).toEqual(['robust_deviation', 'none'])
    expect(parsed.observations[1]!.trackingQuality).toBeNull()
  })

  it('accepts model-agnostic predictions with explicit score kinds and generic features', () => {
    const parsed = batchSchema.parse(load('model-prediction-batch.json').payload)
    expect(parsed.predictions.map((p) => p.scoreKind)).toEqual(['uncalibrated_score', 'calibrated_probability', 'none'])
    expect(parsed.events[0]!.predictionId).toBe('pred-0001')
  })

  it('accepts a baseline snapshot of summary statistics', () => {
    expect(baselineSchema.parse(load('baseline-snapshot.json').payload).mature).toBe(true)
  })

  for (const file of readdirSync(join(dir, 'invalid'))) {
    it(`rejects invalid/${file}`, () => {
      const fixture = load(`invalid/${file}`)
      const result = batchSchema.safeParse(fixture.payload)
      expect(result.success).toBe(false)
      const paths = result.error!.issues.map((i) => i.path.join('.'))
      expect(paths.some((p) => p.startsWith(fixture.expectedPath)), `${paths.join(', ')} should include ${fixture.expectedPath}`).toBe(true)
    })
  }
})

describe('contract rules', () => {
  const base = load('phase2-window-batch.json').payload

  it('versions: accepts 1.0, rejects other majors and newer minors', () => {
    expect(supportedContract('1.0')).toBe(true)
    expect(supportedContract('1.1')).toBe(false)
    expect(supportedContract('2.0')).toBe(false)
    expect(supportedContract('one')).toBe(false)
  })

  it('a score is forbidden when scoreKind is none, and required otherwise', () => {
    const withScore = structuredClone(base)
    withScore.events[1].score = 0.9
    expect(batchSchema.safeParse(withScore).success).toBe(false)
    const missing = structuredClone(base)
    delete missing.events[0].score
    expect(batchSchema.safeParse(missing).success).toBe(false)
  })

  it('heuristic deviation scores are not range-restricted like probabilities', () => {
    const p = structuredClone(base)
    p.events[0].score = -12.5
    expect(batchSchema.safeParse(p).success).toBe(true)
  })

  it('rejects unknown top-level fields, empty batches and non-finite numbers', () => {
    expect(batchSchema.safeParse({ ...base, video: 'base64...' }).success).toBe(false)
    expect(batchSchema.safeParse({ ...base, observations: [], events: [] }).success).toBe(false)
    const inf = structuredClone(base)
    inf.observations[0].features.movement = Number.POSITIVE_INFINITY
    expect(batchSchema.safeParse(inf).success).toBe(false)
  })

  it('limits generic feature maps to flat numeric values', () => {
    const p = structuredClone(load('model-prediction-batch.json').payload)
    p.observations[0].features.nested = { a: 1 }
    expect(batchSchema.safeParse(p).success).toBe(false)
    const many = structuredClone(load('model-prediction-batch.json').payload)
    many.observations[0].features = Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`f${i}`, i]))
    expect(batchSchema.safeParse(many).success).toBe(false)
  })

  it('rejects intervals longer than an hour and timestamps without offsets', () => {
    const long = structuredClone(base)
    long.observations[0].startedAt = '2026-12-01T08:00:00.000Z'
    expect(batchSchema.safeParse(long).success).toBe(false)
    const naive = structuredClone(base)
    naive.observations[0].endedAt = '2026-12-01T10:04:00'
    expect(batchSchema.safeParse(naive).success).toBe(false)
  })

  it('baseline: maturity must agree with counts and bucket index must fit', () => {
    const b = load('baseline-snapshot.json').payload
    expect(baselineSchema.safeParse({ ...b, sampleCount: 4 }).success).toBe(false)
    expect(baselineSchema.safeParse({ ...b, bucketHours: 6, bucketIndex: 4 }).success).toBe(false)
    expect(baselineSchema.safeParse({ ...b, bucketHours: 5 }).success).toBe(false)
    expect(baselineSchema.safeParse({ ...b, statistics: { movement: { reference: 1, scale: 0 } } }).success).toBe(false)
  })
})
