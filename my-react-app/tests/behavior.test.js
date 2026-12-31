import test from 'node:test'
import assert from 'node:assert/strict'
import { createProfile, median } from '../src/cv/behavior/engine.ts'
import { extractPose } from '../src/cv/v2/temporalDetector.js'
import { trajectory, variable, gradualDays, pose } from '../evaluation/synthetic.js'

const config = { samples: 3, seconds: 10 }
const profile = () => createProfile('a', config)
function trained() {
  const p = profile()
  const run = trajectory(p.session())
  assert.equal(run(30).snapshot.mature, true)
  return { p, run }
}
function close(a, b) {
  assert.ok(Math.abs(a - b) < 1e-8, a + ' vs ' + b)
}

test('aspect corrected landmarks, normalized center speed and time weighting', () => {
  const session = profile().session()
  let result
  for (let i = 0; i <= 10; i++) {
    const points = Array.from({ length: 25 }, (_, j) => ({
      x: 0.2 + Math.min(i, 5) * 0.01,
      y: j < 20 ? 0.3 : 0.5,
      visibility: 0.9,
    }))
    result = session.push(500 * i, extractPose(points, 2))
  }
  const { long } = result.snapshot
  close(long.values.movement, 0.1)
  close(long.values.variability, 0.1)
  close(long.active, 2.5)
  close(long.inactive, 2.5)
  close(long.quality, 0.9)
  close(long.orientationSeconds.upright, 5)
  assert.equal(result.snapshot.sufficient, false)
})

test('5, 10, 25 Hz agree on piecewise linear motion and clipped rolling horizons', () => {
  for (const hz of [5, 10, 25]) {
    const run = trajectory(profile().session(), hz)
    run(10)
    const { short, long } = run(6, 0).snapshot
    close(short.values.stillSeconds, 5)
    close(long.values.movement, 0.2)
    close(long.active, 4)
    close(long.values.stillSeconds, 6)
  }
})

test('partial loss separates still runs and prevents learning', () => {
  const { snapshot: s } = trajectory(profile().session())(10, 0, {
    missing: (t) => t > 3000 && t < 6000,
  })
  close(s.long.missing, 3)
  close(s.long.inactive, 7)
  close(s.long.values.stillSeconds, 4)
  assert.equal(s.count, 0)
})

test('reordered samples ignored, long outages unavailable, invalid values excluded', () => {
  const session = profile().session()
  session.push(0, pose())
  session.push(500, pose())
  session.push(200, pose(1))
  close(session.push(1000, pose()).snapshot.long.values.movement, 0)
  const s = session.push(86400000, pose()).snapshot
  assert.equal(s.long.values, null)
  assert.equal(s.long.missing, 10)
  session.push(86400500, pose(NaN))
  assert.equal(session.push(86401000, pose()).snapshot.long.coverage, 0)
  assert.throws(() => session.push(NaN, null))
  assert.throws(() => createProfile('', {}))
  assert.throws(() => createProfile('a', { bucketHours: 7 }))
  assert.throws(() => createProfile('a', { coverage: NaN }))
})

test('pause, low quality, cold start, reset and obsolete session isolation', () => {
  const p = profile()
  const session = p.session()
  const run = trajectory(session)
  p.pause(true)
  assert.equal(run(50).snapshot.count, 0)
  p.pause(false)
  assert.equal(run(20, 0).events.length, 0)
  const next = p.session()
  assert.throws(() => run(1))
  let result
  for (let i = 0; i <= 100; i++) result = next.push(i * 100, { ...pose(), quality: 0.7 })
  assert.equal(result.snapshot.count, 2)
  p.reset()
  assert.throws(() => next.push(10100, pose()))
  assert.equal(trajectory(p.session())(10).snapshot.count, 1)
})

test('restore preserves reference and version, rejects subject, config and data mismatch', () => {
  const { p } = trained()
  const saved = p.serialize()
  const restored = createProfile('a', config, saved)
  assert.equal(restored.serialize(), saved)
  const [event] = trajectory(restored.session())(20, 0).events
  close(event.reference, 0.5)
  assert.ok(event.baselineVersion.startsWith(JSON.parse(saved).version))
  assert.throws(() => createProfile('b', config, saved))
  assert.throws(() => createProfile('a', {}, saved))
  const bad = JSON.parse(saved)
  bad.groups[0][0].movement = -1
  assert.throws(() => createProfile('a', config, JSON.stringify(bad)))
})

test('median and MAD resist isolated extremes and scale signed score', () => {
  assert.equal(median([50, 3, 1, 5]), 4)
  const run = trajectory(profile().session())
  for (const rate of [0.4, 0.5, 2]) run(10, rate)
  const [event] = run(20, 0).events
  close(event.reference, 0.5)
  close(event.score, -0.5 / (0.1 * 1.4826))
})

test('ordinary rest, sustained deviations, duplicates, dead band and recovery', () => {
  const { p, run } = trained()
  const saved = p.serialize()
  assert.equal(run(10, 0).events.length, 0)
  run(10)
  const first = run(20, 0).events
  assert.deepEqual(
    first.map((e) => e.type),
    ['movement', 'stillSeconds'],
  )
  assert.equal(first[0].startMs, 50000)
  assert.equal(first[0].endMs, 70000)
  assert.equal(first[0].review, 'unreviewed')
  assert.equal(run(20, 0).suppressed, 4)
  run(20, 0.4)
  assert.ok(!run(20, 0).events.some((e) => e.type === 'movement'))
  run(20)
  const again = run(20, 0).events
  assert.equal(again.length, 2)
  assert.notEqual(first[0].id, again[0].id)
  assert.equal(p.serialize(), saved)
})

test('variability and orientation changes measured independently', () => {
  const { run } = trained()
  const result = run(20, variable, { angle: (t) => (t % 10000 >= 5000 ? 90 : 0) })
  assert.deepEqual(
    result.events.map((e) => e.type),
    ['variability', 'transitions'],
  )
  close(result.snapshot.long.orientationSeconds.horizontal, 5)
  close(result.snapshot.long.values.transitions, 12)
  close(result.snapshot.long.values.variability, 0.4)
})

test('gradual synthetic days stay below threshold, time buckets independent', () => {
  const p = createProfile('a', { ...config, bucketHours: 6 })
  for (const rate of gradualDays) assert.equal(trajectory(p.session(7))(30, rate).events.length, 0)
  assert.equal(trajectory(p.session(19))(10, 0).snapshot.count, 1)
})

test('outage breaks pending evidence and cannot teach an established profile', () => {
  const { run, p } = trained()
  const before = p.serialize()
  run(10, 0)
  run(20, 0, { missing: () => true })
  assert.equal(run(10, 0).events.length, 0)
  assert.equal(p.serialize(), before)
})

test('fractional boundaries split duration and distant jumps clear chart history', () => {
  const s = profile().session()
  s.push(25, pose())
  s.push(425, pose(0.04))
  s.push(825, pose(0.08))
  const result = s.push(1225, pose(0.12))
  close(result.snapshot.long.values.movement, 0.5)
  close(result.snapshot.long.active, 1)
  const after = s.push(3600025, pose())
  assert.equal(after.snapshot.history.length, 60)
  assert.ok(after.snapshot.history.every((v) => v === null))
})

test('wall-clock stall interrupts motion even when media clock barely advances', () => {
  const s = profile().session()
  s.push(0, pose())
  s.push(500, pose())
  s.interrupt()
  const result = s.push(1000, pose(1))
  close(result.snapshot.long.missing, 0.5)
  close(result.snapshot.long.inactive, 0.5)
  close(result.snapshot.long.values.movement, 0)
})

test('optional EWMA summarizes accepted training data and freezes at maturity', () => {
  const p = createProfile('subject', { ...config, ewmaAlpha: 0.5 })
  const run = trajectory(p.session())
  assert.equal(p.progress().ewma, null)
  run(10, 0.2)
  run(10, 0.4)
  run(10, 0.7)
  run(30, 0)
  close(p.progress().ewma, 0.5)
})
