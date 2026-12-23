import test from 'node:test'
import assert from 'node:assert/strict'
import { features } from '../evaluation/phase3b/features.js'
import { predict, variants } from '../evaluation/phase3b/transition.js'

function frame(t, scale = 1) {
  const points = Array.from({ length: 17 }, (_, i) => [
    scale * (i % 2 ? 10 : 20),
    scale * ((i < 5 ? 0 : i < 11 ? 10 : i < 13 ? 20 : i < 15 ? 30 : 40) + t / 100),
  ])
  return { t, points, score: 0.95 }
}
test('temporal features use torso lengths and elapsed time across scales', () => {
  for (const size of [1, 3]) {
    const track = Array.from({ length: 16 }, (_, i) => frame(i * 100, size))
    const f = features(track)
    assert.equal(Object.keys(f).length, 21)
    assert.equal(f.missing, 0)
    assert.equal(f.knee, 180)
    assert.equal(f.aspect, 0.25)
    assert.equal(f.verticalSpeed, 1)
    assert.equal(f.acceleration, 0)
    assert.equal(f.shoulderDrop400, 0.4)
    assert.equal(f.hipDrop1200, 1.2)
    assert.equal(f.variability, 0)
    assert.equal(features(track, [300]).hipDrop300, 0.3)
  }
})

test('features do not bridge unavailable observations or expose targets', () => {
  const t = [frame(0), frame(100), { t: 200, points: null }, frame(300), frame(400)]
  const f = features(t)
  assert.equal(f.hipDrop400, null)
  assert.equal(f.gapFraction, 0.2)
  assert.deepEqual(features(t.map((r) => ({ ...r, label: 1, subject: 3, action: 'Fall' }))), f)
  assert.equal(features([{ t: 0, points: null }]), null)
  assert.throws(() => features([frame(500), frame(100)]))
})

test('posture transition resets after a missing pose', () => {
  const horizontal = frame(100)
  horizontal.points[5] = [0, 21]
  horizontal.points[6] = [10, 21]
  assert.equal(features([frame(0), horizontal]).transition, 1)
  assert.equal(features([frame(0), { t: 50, points: null }, horizontal]).transition, 0)
})

test('development rule requires a sustained transition and excludes missing hold time', () => {
  const high = { torso: 1, centerY: 0, hipY: 0, angle: 0 }
  const low = { torso: 1, centerY: 1, hipY: 1, angle: 80 }
  const run = (poses, config) =>
    predict(
      poses.map((p, i) => [100 * i, p]),
      config,
    )
  assert.equal(run([null, null]), null)
  assert.equal(run([low, low, low]), false)
  assert.equal(run([high, high, high, low, null, low, low]), false)
  assert.equal(run([high, high, high, low, null, low, low, low]), true)
  assert.equal(run([high, high, high, low, null, low, low, low], variants.noBridge), false)
  assert.equal(run([high, high, high, low, null, null, null, low, low, low]), false)
})
