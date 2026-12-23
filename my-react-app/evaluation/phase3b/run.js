import { readFileSync } from 'node:fs'
import { deepStrictEqual } from 'node:assert'
import { load, local, sha } from '../ur/data.js'
import { compare, metrics, validate } from '../ur/compare.js'
import { extractPose } from '../../src/cv/v2/temporalDetector.js'
import { predict, variants, version } from './transition.js'

function sample([t, data]) {
  if (!data) return [t, null]
  const landmarks = []
  for (const [i, index] of [11, 12, 23, 24].entries()) {
    const [x, y, visibility] = data.slice(3 * i, 3 * i + 3)
    landmarks[index] = { x, y, visibility }
  }
  return [t, extractPose(landmarks, 320 / 240)]
}

const frozen = JSON.parse(readFileSync(new URL('../ur/aggregate.json', import.meta.url)))
const rows = load().clips.map((clip) => {
  const record = JSON.parse(readFileSync(local + clip.id + '.json'))
  validate(record, clip)
  const {
    truth,
    activity,
    frames: count,
    original,
    temporal,
    originalValid,
    temporalValid,
  } = compare(record)
  const row = { truth, activity, frames: count, original, temporal, originalValid, temporalValid }
  const frames = (record.frames ?? []).map(sample)
  const valid = frames.filter(([, pose]) => pose).length
  deepStrictEqual(valid, row.temporalValid)
  for (const [key, config] of Object.entries(variants)) {
    row[key] = predict(frames, config)
    row[key + 'Valid'] = valid
  }
  return row
})

const results = {}
for (const key of ['original', 'temporal', ...Object.keys(variants)]) {
  const m = metrics(rows, key)
  if (key in frozen.all) deepStrictEqual(m, frozen.all[key])
  const { tp, tn, fp, fn, precision, recall, specificity, f1, evaluated, valid, frames } = m
  results[key] = { tp, tn, fp, fn, precision, recall, specificity, f1, evaluated, valid, frames }
}
const falls = rows.filter((r) => r.truth === 'fall')
const groups = {}
for (const group of Object.keys(frozen.groups)) {
  const subset = rows.filter((r) => r.activity === group)
  groups[group] = { n: subset.length, candidatePositives: subset.filter((r) => r.candidate).length }
}
console.log(
  JSON.stringify(
    {
      version,
      purpose: 'URFD development only. No safety use.',
      inventory: frozen.sha256Inventory,
      sourceHash: sha(readFileSync(new URL('./transition.js', import.meta.url))),
      results,
      groups,
      pairedFalls: {
        gained: falls.filter((r) => r.temporal === false && r.candidate === true).length,
        lost: falls.filter((r) => r.temporal === true && r.candidate === false).length,
        missedByBoth: falls.filter((r) => r.temporal === false && r.candidate === false).length,
      },
    },
    null,
    2,
  ),
)
