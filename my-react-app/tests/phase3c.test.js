import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  adapt,
  createStream,
  COCO,
  policy,
  vector,
  MEDIAN_SHA,
  ONNX_SHA,
} from '../evaluation/phase3c/stream.js'
import { features } from '../evaluation/phase3b/features.js'
import { connect } from '../evaluation/phase3c/client.js'

function sample(t, missing = false) {
  const landmarks = Array.from({ length: 33 }, (_, i) => ({
    x: 0.1 + i / 100,
    y: 0.1 + i / 50 + t / 100000,
    visibility: 0.93,
  }))
  return { t, width: 640, height: 480, landmarks: missing ? null : landmarks }
}
const columns = Object.keys(features([adapt(sample(0))]))
const metadata = { columns, medians: columns.map(() => 0.52) }
function session(infer = () => 0.9, options = {}, subjectId = 'person', sessionId = 'camera') {
  return createStream({ subjectId, sessionId, metadata, infer, options })
}
async function feed(s, start, end) {
  const results = []
  for (let i = start; i <= end; i += 100) results.push(await s.push(sample(i)))
  return results
}

test('correct bilateral 33 to 17 mapping, aspect correction, quality and missing semantics', () => {
  const s = sample(0)
  assert.deepEqual(COCO, [0, 2, 5, 7, 8, 11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28])
  const a = adapt(s)
  for (const [i, j] of COCO.entries())
    assert.deepEqual(a.points[i], [s.landmarks[j].x * 640, s.landmarks[j].y * 480])
  assert.equal(a.score, null)
  assert.equal(vector([a], metadata)[columns.indexOf('trackingScore')], Math.fround(0.52))
  s.landmarks[11].visibility = 0.64
  assert.equal(adapt(s).points, null)
  s.landmarks[11].visibility = 0.9
  s.landmarks[2].y = NaN
  assert.equal(adapt(s).points, null)
  const tiny = sample(0)
  tiny.landmarks[23] = tiny.landmarks[11]
  tiny.landmarks[24] = tiny.landmarks[12]
  assert.equal(adapt(tiny).points, null)
})

test('policy and hashes match the predeclared evaluation manifest', () => {
  const lock = JSON.parse(
    readFileSync(new URL('../evaluation/phase3c/up-manifest.json', import.meta.url)),
  )
  assert.deepEqual(lock.policy, policy)
  assert.equal(lock.modelSha256, ONNX_SHA)
  assert.equal(lock.preprocessSha256, MEDIAN_SHA)
  assert.equal(new Set(lock.records.map((r) => r.urlSha256)).size, 8)
  assert.ok(lock.records.every((r) => r.subject >= 6 && r.subject <= 17))
})

test('equivalent trailing windows match the frozen offline extractor at irregular times', async () => {
  const grid = []
  let calls = 0
  const s = session(
    (x) => {
      const t = grid.at(-1).t
      const offline = features(grid.filter((p) => p.t >= t - 1300))
      const expected = Float32Array.from(columns, (k, i) => offline[k] ?? metadata.medians[i])
      assert.deepEqual(x, expected)
      calls++
      return 0.2
    },
    { windowMs: 1300 },
  )
  for (let i = 0; i < 200; i++) {
    const f = sample(i * 100 + (i % 2) * 10, i === 60)
    grid.push(adapt(f))
    await s.push(f)
    assert.ok(s.size <= 17)
  }
  assert.ok(calls > 160)
})

test('causal outputs depend only on the observed prefix and no IDs or labels', async () => {
  const a = session(),
    b = session()
  const left = [],
    right = []
  for (let i = 0; i <= 17; i++) {
    left.push(await a.push({ ...sample(100 * i), label: 0, duration: 2000 }))
    right.push(await b.push({ ...sample(100 * i), label: 1, duration: 8000 }))
  }
  await a.push(sample(1800, true))
  await b.push(sample(1800))
  assert.deepEqual(left, right)
  assert.equal(left[15].state, 'warmup')
  assert.equal(left[16].state, 'available')
})

test('smoothed thresholds, rearming and deduplication with outage', async () => {
  let score = 0.9
  const s = session(() => score)
  const events = (await feed(s, 0, 3200)).flatMap((r) => (r.event ? [r.event] : []))
  assert.equal(events.length, 1)
  const [e] = events
  assert.deepEqual([e.startMs, e.evidenceSinceMs, e.endMs], [200, 1600, 1800])
  assert.equal(e.experimental, true)
  assert.equal(e.coverage, 1)
  assert.ok(!('points' in e))
  assert.equal((await s.push(sample(3300, true))).state, 'unavailable')
  assert.ok((await feed(s, 3400, 4100)).every((r) => !r.event))
  score = 0.55
  assert.equal((await s.push(sample(4200))).state, 'latched')
  score = 0
  await feed(s, 4300, 5200)
  score = 0.95
  const next = (await feed(s, 5300, 6700)).filter((r) => r.event)
  assert.equal(next.length, 1)
  assert.notEqual(next[0].event.id, e.id)
})

test('invalid input, dropped observations, explicit interruptions and failed scores fail closed', async () => {
  assert.throws(() => session(undefined, { windowMs: 0 }))
  assert.throws(() => session(undefined, {}, ''))
  const s = session()
  await assert.rejects(s.push({ ...sample(0), landmarks: [] }))
  await assert.rejects(s.push({ ...sample(0), width: 0 }))
  await assert.rejects(s.push(sample(NaN)))
  await feed(s, 0, 1700)
  await assert.rejects(s.push(sample(1600)))
  await assert.rejects(s.push(sample(1700)))
  await assert.rejects(s.push(sample(1730)))
  assert.equal((await s.push(sample(2500))).state, 'warmup')
  s.interrupt()
  assert.equal(s.size, 0)
  const broken = session(() => NaN)
  await assert.rejects(feed(broken, 0, 1600))
  assert.equal(broken.size, 0)
  const failed = session(() => {
    throw Error('Inference failed')
  })
  await assert.rejects(feed(failed, 0, 1600))
  assert.equal(failed.size, 0)
})

test('session teardown discards late inference and isolates new subjects', async () => {
  let resolve
  const s = session(
    () =>
      new Promise((r) => {
        resolve = r
      }),
  )
  await feed(s, 0, 1500)
  const delayed = s.push(sample(1600))
  await assert.rejects(s.push(sample(1700)))
  s.close()
  resolve(0.9)
  assert.equal(await delayed, null)
  await assert.rejects(s.push(sample(1700)))
  const fresh = session(undefined, {}, 'two', 'B')
  const results = await feed(fresh, 0, 1800)
  assert.equal(results[0].state, 'warmup')
  assert.equal(results.at(-1).event.subjectId, 'two')
  assert.equal(results.at(-1).event.sessionId, 'B')
})

test('worker failure, early close and normal shutdown release resources', async () => {
  let stopped = 0
  function fake(fail = false) {
    return {
      terminate() {
        stopped++
      },
      postMessage({ type }) {
        if (type !== 'sample')
          queueMicrotask(() =>
            this.onmessage({ data: fail ? { error: 'bad model' } : { value: 'ready' } }),
          )
      },
    }
  }
  await assert.rejects(
    connect({}, () => fake(true)),
    /bad model/,
  )
  const c = await connect({}, () => fake())
  const late = c.push(sample(0))
  const check = assert.rejects(late, /closed/)
  await c.close()
  await check
  await c.close()
  const d = await connect({}, () => fake())
  await d.close()
  await assert.rejects(d.push(sample(0)))
  assert.equal(stopped, 3)
})

test('interrupting pending worker inference discards the result', async () => {
  let stopped = false
  const c = await connect({}, () => ({
    terminate() {
      stopped = true
    },
    postMessage({ type }) {
      if (type === 'load') queueMicrotask(() => this.onmessage({ data: { value: 'ready' } }))
    },
  }))
  const check = assert.rejects(c.push(sample(0)), /interrupted/)
  assert.equal(await c.interrupt(), 'closed')
  await check
  assert.ok(stopped)
  await assert.rejects(c.push(sample(100)), /closed/)
})

test('contract keys, timestamps and score metadata are explicit', async () => {
  const schema = JSON.parse(
    readFileSync(new URL('../evaluation/phase3c/observation.schema.json', import.meta.url)),
  )
  const event = (await feed(session(), 0, 1800)).at(-1).event
  assert.deepEqual(Object.keys(event).sort(), schema.required.sort())
  for (const [k, rule] of Object.entries(schema.properties)) {
    if (rule.const !== undefined) assert.equal(event[k], rule.const)
    if (rule.type) assert.equal(typeof event[k], rule.type)
    if (rule.minimum !== undefined) assert.ok(event[k] >= rule.minimum)
    if (rule.maximum !== undefined) assert.ok(event[k] <= rule.maximum)
    if (rule.enum) assert.ok(rule.enum.includes(event[k]))
    if (rule.pattern) assert.match(event[k], new RegExp(rule.pattern))
  }
  assert.ok(event.startMs <= event.evidenceSinceMs && event.evidenceSinceMs <= event.endMs)
  assert.match(event.scoreSemantics, /uncalibrated/)
})

test('low coverage blocks prediction and renewed observations start fresh evidence', async () => {
  const s = session()
  await feed(s, 0, 1200)
  for (let t = 1300; t <= 1600; t += 100) assert.equal((await s.push(sample(t, true))).score, null)
  assert.equal((await s.push(sample(1700))).state, 'insufficient-coverage')
  assert.ok((await feed(s, 1800, 3800)).some((r) => r.event))
})

test('mismatched subject and session cannot contribute to warm-up', async () => {
  const s = session()
  await assert.rejects(s.push({ ...sample(0), subjectId: 'other' }), /Wrong session/)
  await assert.rejects(s.push({ ...sample(100), sessionId: 'replacement' }), /Wrong session/)
  assert.equal(s.size, 0)
  assert.equal((await s.push(sample(200))).state, 'warmup')
  s.close()
})
