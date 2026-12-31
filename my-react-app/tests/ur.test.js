// Synthetic only. No download or model initialization in CI.
import test from 'node:test'
import assert from 'node:assert/strict'
import { inventory, label, modelHash } from '../evaluation/ur/data.js'
import { activity, compare, metrics, validate, wilson } from '../evaluation/ur/compare.js'

const clip = { id: 'adl-01', sha256: 'a'.repeat(64) }
const upright = [0.4, 0.2, 1, 0.6, 0.2, 1, 0.4, 0.5, 1, 0.6, 0.5, 1, 0.7, 0.7]
const lying = [0.2, 0.8, 1, 0.2, 0.8, 1, 0.5, 0.8, 1, 0.5, 0.8, 1, 0.8, 0.8]
function record(points) {
  return {
    ...clip,
    schema: 1,
    tasks: '0.10.34',
    modelHash,
    width: 320,
    height: 240,
    panels: [0, 1],
    durationMs: 100 * points.length,
    frames: points.map((p, i) => [i * 100, p]),
  }
}

test('UR sequence labels, ID range and secondary activity categories', () => {
  assert.equal(label('fall-30'), 'fall')
  assert.equal(label('adl-40'), 'adl')
  for (const id of ['fall-00', 'fall-31', 'adl-41', 'adl-1', 'negative', '../adl-03'])
    assert.throws(() => label(id))
  assert.equal(activity('adl-21'), 'lieBed')
  assert.equal(activity('adl-30'), 'lieFloor')
  assert.equal(activity('adl-04'), 'bend')
  assert.equal(activity('adl-09'), 'sit')
})

test('inventory requires complete distinct camera-0 files with matching labels', () => {
  const clips = Array.from({ length: 70 }, (_, i) => {
    const id = (i < 40 ? 'adl-' : 'fall-') + String(i < 40 ? i + 1 : i - 39).padStart(2, '0')
    const file = id + '-cam0.mp4'
    return {
      ...clip,
      id,
      label: label(id),
      file,
      url: 'https://fenix.ur.edu.pl/mkepski/ds/data/' + file,
    }
  })
  const m = { schema: 1, model: { file: 'lite.task', sha256: modelHash }, clips }
  inventory(m)
  clips[0].label = 'fall'
  assert.throws(() => inventory(m))
  clips[0] = clips[1]
  assert.throws(() => inventory(m))
  clips.pop()
  assert.throws(() => inventory(m))
})

test('export schema rejects composite, incomplete, reordered or corrupt records', () => {
  const r = record([null, upright])
  validate(r, clip)
  for (const change of [
    { width: 640 },
    { sha256: 'bad' },
    { durationMs: 201 },
    { schema: 2 },
    {
      frames: [
        [0, null],
        [0, null],
      ],
    },
    {
      frames: [
        [0, null],
        [100, [NaN]],
      ],
    },
  ])
    assert.throws(() => validate({ ...r, ...change }, clip))
})

test('both deployed rules see same pose, but only temporal applies visibility gate', () => {
  const low = [...lying]
  low[2] = 0.1
  const poor = compare(record([null, low]))
  assert.equal(poor.original, true)
  assert.equal(poor.temporal, null)
  assert.equal(poor.lowVisibility, 1)
  const none = compare(record([null, null]))
  assert.equal(none.original, null)
  assert.equal(none.temporal, null)
})

test('historical signed Y rule and real temporal hold, interruption and reset', () => {
  const inverted = [...upright]
  inverted[1] = inverted[4] = 0.8
  assert.equal(compare(record([inverted])).original, true)
  const rest = Array(10).fill(lying)
  assert.equal(compare(record([upright, ...rest])).temporal, true)
  assert.equal(compare(record(rest)).temporal, false)
  assert.equal(compare(record([upright, lying, null, ...rest])).temporal, false)
  assert.equal(compare(record([upright, ...rest.slice(0, 8)])).temporal, false)
})

test('confusion counts, abstentions, frame availability and unconditional fractions', () => {
  const rows = [
    ['fall', true],
    ['fall', true],
    ['fall', false],
    ['fall', null],
    ['adl', false],
    ['adl', false],
    ['adl', false],
    ['adl', true],
    ['adl', null],
  ].map(([truth, p]) => ({ truth, p, frames: 2, pValid: p === null ? 0 : 1 }))
  const m = metrics(rows, 'p')
  assert.deepEqual(
    [m.tp, m.tn, m.fp, m.fn, m.evaluated, m.fallAbstain, m.adlAbstain],
    [2, 3, 1, 1, 7, 1, 1],
  )
  assert.deepEqual(
    [m.precision, m.recall, m.f1, m.specificity, m.fpr],
    [2 / 3, 2 / 3, 2 / 3, 3 / 4, 1 / 4],
  )
  assert.equal(m.availability, 7 / 18)
  assert.equal(m.positiveFractionAllFalls, 0.5)
  assert.equal(m.positiveFractionAllADLs, 0.2)
  assert.throws(() => metrics([{ truth: 'unknown', p: false }], 'p'))
})

test('Wilson bounds and undefined denominators', () => {
  const [lo, hi] = wilson(5, 10)
  assert.ok(Math.abs(lo - 0.23659) < 0.00001 && Math.abs(hi - 0.76341) < 0.00001)
  assert.equal(wilson(0, 0), null)
  assert.equal(metrics([], 'p').precision, null)
  assert.equal(metrics([], 'p').f1, null)
})
