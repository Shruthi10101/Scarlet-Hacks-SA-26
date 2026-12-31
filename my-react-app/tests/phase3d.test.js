import test from 'node:test'
import assert from 'node:assert/strict'
import { openExperiment } from '../evaluation/phase3d/session.js'
import { createStream } from '../evaluation/phase3c/stream.js'
import { features } from '../evaluation/phase3b/features.js'
import { readFileSync } from 'node:fs'

const schema = JSON.parse(
  readFileSync(new URL('../evaluation/phase3c/observation.schema.json', import.meta.url)),
)
const identity = { subjectId: 'person', sourceId: 'camera', consent: true }
function fixture() {
  let stream
  const worker = {
    async postMessage({ type, body }) {
      let value
      if (type === 'load') {
        const columns = Object.keys(
          features([{ t: 0, points: Array.from({ length: 17 }, (_, i) => [i, i * i]), score: null }]),
        )
        stream = createStream({
          ...body,
          metadata: { columns, medians: columns.map(() => 0) },
          infer: () => 0.9,
        })
      } else if (type === 'sample') value = await stream.push(body)
      else stream.close()
      this.onmessage({ data: { value } })
    },
    terminate() {
      this.closed = true
    },
  }
  return worker
}
test('experimental host exposes a review event without sending landmarks', async () => {
  const worker = fixture()
  const host = await openExperiment({ ...identity, makeWorker: () => worker })
  const landmarks = Array.from({ length: 33 }, (_, i) => ({ x: i / 50, y: i / 45, visibility: 1 }))
  let result
  for (let t = 0; t <= 1800; t += 100)
    result = await host.observe({
      ...identity,
      sessionId: host.sessionId,
      t,
      width: 640,
      height: 480,
      landmarks,
    })
  assert.equal(result.display.experimental, true)
  assert.deepEqual(Object.keys(result.observation).sort(), schema.required.slice().sort())
  assert.equal(result.observation.review, 'unreviewed')
  assert.equal(JSON.stringify(result).includes('landmarks'), false)
  await host.close()
  assert.ok(worker.closed)
})
test('consent withdrawal and changed identities retire the session', async () => {
  await assert.rejects(openExperiment({ ...identity, consent: false }))
  for (const change of [
    { sourceId: 'other' },
    { subjectId: 'other' },
    { sessionId: 'other' },
    { consent: false },
  ]) {
    const worker = fixture()
    const host = await openExperiment({ ...identity, makeWorker: () => worker })
    await assert.rejects(host.observe({ ...identity, sessionId: host.sessionId, ...change }), /changed/)
    assert.ok(worker.closed)
    await assert.rejects(host.observe({}), /Closed/)
  }
})
