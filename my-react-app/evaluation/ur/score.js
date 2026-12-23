import { readFileSync, writeFileSync } from 'node:fs'
import { load, local, sha, modelHash } from './data.js'
import { validate, compare, metrics } from './compare.js'
import process from 'node:process'
import os from 'node:os'

const protocol = readFileSync(new URL('protocol.md', import.meta.url), 'utf8')
for (const path of ['types/poseMath', 'types/usePoseMonitor', 'v2/temporalDetector']) {
  const code = readFileSync(new URL('../../src/cv/' + path + '.js', import.meta.url))
  if (!protocol.includes(sha(code))) throw Error('Frozen source changed: ' + path)
}
const m = load()
const versions = new Set()
const rows = m.clips.map((clip) => {
  const record = JSON.parse(readFileSync(local + clip.id + '.json'))
  validate(record, clip)
  versions.add(record.version)
  return compare(record)
})
if (versions.size !== 1) throw Error('Multiple browser versions')
const count = (set, fn) => set.filter(fn).length
const common = rows.filter((r) => r.original !== null && r.temporal !== null)
const methods = (set) => ({ original: metrics(set, 'original'), temporal: metrics(set, 'temporal') })
const groups = {}
for (const name of new Set(rows.map((r) => r.activity))) {
  const set = rows.filter((r) => r.activity === name)
  groups[name] = {
    n: set.length,
    originalPositive: count(set, (r) => r.original),
    temporalPositive: count(set, (r) => r.temporal),
    originalAbstain: count(set, (r) => r.original === null),
    temporalAbstain: count(set, (r) => r.temporal === null),
  }
}
const paired = {}
for (const truth of ['fall', 'adl']) {
  const set = common.filter((r) => r.truth === truth)
  paired[truth] = {
    both: count(set, (r) => r.original && r.temporal),
    originalOnly: count(set, (r) => r.original && !r.temporal),
    temporalOnly: count(set, (r) => !r.original && r.temporal),
    neither: count(set, (r) => !r.original && !r.temporal),
  }
}
function diagnostics(set) {
  return {
    n: set.length,
    missingPose: count(set, (r) => r.originalValid < r.frames),
    smallTorso: count(set, (r) => r.smallTorso > 0),
    completeTemporalTracking: count(set, (r) => r.temporalValid === r.frames),
    shortHoldAtEnd: count(set, (r) => r.horizontal && r.longestHorizontalMs < 750 && r.endsHorizontal),
    noUpright: count(set, (r) => !r.upright),
    noHorizontal: count(set, (r) => !r.horizontal),
    noCandidate: count(set, (r) => !r.candidate),
    shortHold: count(set, (r) => r.horizontal && r.longestHorizontalMs < 750),
    internalGap: count(set, (r) => r.internalGap),
    largeAngleStep: count(set, (r) => r.largeAngleStep),
    delayed: count(set, (r) => r.delayed),
    underHalfTracked: count(set, (r) => r.temporalValid < r.frames / 2),
  }
}
const report = {
  schema: 1,
  dataset: 'URFD cam0 RGB preview',
  source: m.source,
  license: m.license,
  sha256Inventory: sha(JSON.stringify(m.clips.map((c) => [c.id, c.sha256]))),
  runtime: {
    chrome: [...versions][0],
    node: process.version,
    platform: os.platform(),
    cpu: os.cpus()[0].model,
    tasksVision: '0.10.34',
    modelHash,
    stepMs: 100,
  },
  sequences: rows.length,
  unusable: count(rows, (r) => r.unusable),
  inferenceErrors: rows.reduce((s, r) => s + r.errors, 0),
  lowVisibility: rows.reduce((s, r) => s + r.lowVisibility, 0),
  smallTorso: rows.reduce((s, r) => s + r.smallTorso, 0),
  all: methods(rows),
  common: methods(common),
  paired,
  groups,
  diagnostics: {
    temporalFN: diagnostics(rows.filter((r) => r.truth === 'fall' && r.temporal === false)),
    temporalTP: diagnostics(rows.filter((r) => r.truth === 'fall' && r.temporal)),
    temporalFP: diagnostics(rows.filter((r) => r.truth === 'adl' && r.temporal)),
    originalFP: diagnostics(rows.filter((r) => r.truth === 'adl' && r.original)),
  },
}
writeFileSync(local + 'decisions.json', JSON.stringify(rows, null, 2))
writeFileSync(local + 'aggregate.json', JSON.stringify(report, null, 2) + '\n')
console.log(JSON.stringify(report, null, 2))
