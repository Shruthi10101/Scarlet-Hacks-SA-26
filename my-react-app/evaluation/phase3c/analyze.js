// Aggregate after the replay. Only this consumer sees activity labels.
import { readFileSync, writeFileSync } from 'node:fs'
import { deepStrictEqual, ok } from 'node:assert'
import { load, local } from '../ur/data.js'
import { activity, metrics, validate } from '../ur/compare.js'
import { features } from '../phase3b/features.js'
import { adapt, policy, MODEL, SCHEMA, ONNX_SHA } from './stream.js'

const root = local + 'phase3c/'
const read = (file) => JSON.parse(readFileSync(file))
const replay = read(root + 'replay.json')
const bench = read(root + 'bench.json')
const { columns, medians } = read(local + 'phase3b/parity.json')
const training = read(local + 'phase3b/features.json').rows.filter((r) => r.split === 'train')
const clips = load().clips
const gridData = [],
  windows = [],
  rows = [],
  states = {},
  parity = [],
  errors = {}
const legacy = { samples: 0, identical: 0, missing: 0, trackingDisagreement: 0, maxSharedDelta: 0 }
let highWindows = 0,
  events = 0
function quantile(input, p) {
  const x = input.filter(Number.isFinite).sort((a, b) => a - b)
  return x.length ? x[Math.max(0, Math.ceil(p * x.length) - 1)] : null
}
function summary(x) {
  return { n: x.length, p50: quantile(x, 0.5), p95: quantile(x, 0.95) }
}
function describe(x) {
  const valid = x.filter(Number.isFinite)
  return {
    n: valid.length,
    median: quantile(valid, 0.5),
    q1: quantile(valid, 0.25),
    q3: quantile(valid, 0.75),
  }
}
deepStrictEqual(replay.report.map((d) => d.id).sort(), clips.map((c) => c.id).sort())
for (const clip of clips) {
  const old = read(local + clip.id + '.json')
  validate(old, clip)
  const frames = read(root + clip.id + '.json').frames
  const { results } = replay.report.find((d) => d.id === clip.id)
  ok(frames.length === old.frames.length && frames.length === results.length)
  const grid = frames.map(([t, points], i) => {
    const [time, previous] = old.frames[i]
    ok(time === t && results[i].endMs === t)
    const projection = points
      ? [11, 12, 23, 24].flatMap((k) => points[k]).concat(points[25][1], points[26][1])
      : null
    legacy.samples++
    if (!previous) legacy.missing++
    if (!!projection !== !!previous) legacy.trackingDisagreement++
    else if (projection) {
      const delta = Math.max(...previous.map((v, k) => Math.abs(projection[k] - v)))
      legacy.maxSharedDelta = Math.max(legacy.maxSharedDelta, delta)
      if (delta === 0) legacy.identical++
    } else legacy.identical++
    return adapt({
      t,
      width: 320,
      height: 240,
      landmarks: points?.map(([x, y, visibility]) => ({ x, y, visibility })) ?? null,
    })
  })
  const f = features(grid)
  if (f) gridData.push(f)
  const valid = results.filter((r) => r.raw !== undefined)
  const emitted = results.filter((r) => r.event)
  const above = valid.filter((r) => r.raw >= policy.enter).length
  const truth = clip.label
  const prediction = valid.length ? emitted.length > 0 : null
  const reason =
    prediction === null ? 'abstained' : prediction ? 'triggered' : above ? 'aboveWithoutEvent' : 'below'
  const group = activity(clip.id)
  errors[group] ??= { triggered: 0, abstained: 0, aboveWithoutEvent: 0, below: 0 }
  errors[group][reason]++
  rows.push({
    truth,
    prediction,
    frames: grid.length,
    predictionValid: grid.filter((p) => p.points).length,
  })
  highWindows += above
  events += emitted.length
  for (const r of results) {
    states[r.state] = (states[r.state] ?? 0) + 1
    if (r.raw === undefined) continue
    // Independent batch slicing reconstructs each equivalent trailing window.
    const slice = grid.filter((p) => p.t >= r.endMs - policy.windowMs && p.t <= r.endMs)
    ok(slice[0].t === r.startMs)
    const offline = features(slice)
    windows.push(offline)
    parity.push({ x: columns.map((k, i) => offline[k] ?? medians[i]), score: r.raw })
  }
}
writeFileSync(root + 'parity.json', JSON.stringify(parity))
const distribution = {}
for (const [i, key] of columns.entries()) {
  distribution[key] = {
    sourceTrainingClips: describe(training.map((r) => r.x[i])),
    urClips: describe(gridData.map((f) => f[key])),
    urEligibleWindows: describe(windows.map((f) => f[key])),
  }
}
const offload = read(root + 'offload.json')
function scores(run) {
  return run.report.flatMap((d) => d.results.map((x) => [d.id, x.t, x.raw]))
}
const reference = scores(bench)
const alternate = scores(offload)
deepStrictEqual(
  reference.map(([id, t, r]) => [id, t, r === null]),
  alternate.map(([id, t, r]) => [id, t, r === null]),
)
const maxWorkerDelta = Math.max(...reference.map((row, i) => Math.abs(row[2] - alternate[i][2])))
function timing(set) {
  return Object.fromEntries(
    ['pose', 'dispatch', 'total', 'includingSeek'].map((key) => [key, summary(set.map((x) => x[key]))]),
  )
}
ok(read(root + 'fault.json').report.corruptModelRejected)
const aggregate = {
  purpose: 'URFD development only',
  model: MODEL,
  modelDigest: ONNX_SHA,
  schema: SCHEMA,
  policy,
  chrome: replay.version,
  legacy,
  metrics: metrics(rows, 'prediction'),
  states,
  events,
  highWindows,
  errors,
  distribution,
  benchmark: measure(bench),
  offload: measure(offload),
  maxWorkerDelta,
}
function measure(bench) {
  const samples = bench.report.flatMap((d) => d.results)
  return {
    chrome: bench.version,
    modelLoadMs: bench.report.map((d) => d.loadMs),
    all: timing(samples),
    scored: timing(samples.filter((x) => x.scored)),
    afterFirstPerClip: timing(bench.report.flatMap((d) => d.results.slice(1))),
    above100ms: samples.filter((x) => x.total > 100).length,
    pageHeapBytes: {
      before: bench.report[0].initialHeap,
      highestSample: Math.max(...samples.map((x) => x.heap)),
      after: bench.report.at(-1).endHeap,
    },
  }
}
writeFileSync(root + 'aggregate.json', JSON.stringify(aggregate, null, 2))
