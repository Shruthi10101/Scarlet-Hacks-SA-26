// Private stdin/stdout bridge. Replay the unchanged Phase 3C causal state machine.
import { readFileSync } from 'node:fs'
import { deepStrictEqual, ok } from 'node:assert'
import { COCO, createStream } from '../phase3c/stream.js'

const local = new URL('../.local/', import.meta.url)
const read = (p) => JSON.parse(readFileSync(new URL(p, local)))
const { columns, medians } = read('phase3b/parity.json')
const metadata = { columns, medians }
const scores = JSON.parse(readFileSync(0, 'utf8'))
const clips = read('phase3b/tracks.json')
const output = []
function source(points) {
  const frames = []
  for (let t = 0; t * 23 < points.length * 1000; t += 100) {
    const row = points[Math.floor((t * 23) / 1000)]
    const landmarks = row ? Array(33).fill(null) : null
    if (row)
      COCO.forEach((k, i) => {
        landmarks[k] = { x: row[1 + 2 * i] / 720, y: row[2 + 2 * i] / 480, visibility: 1 }
      })
    frames.push({ t, width: 720, height: 480, landmarks })
  }
  return frames
}
async function replay(frames) {
  const windows = []
  const results = []
  const predictions = scores?.[output.length]
  for (const values of predictions ?? [null]) {
    let i = 0,
      firstEvent = null
    const stream = createStream({
      subjectId: 'local',
      sessionId: crypto.randomUUID(),
      metadata,
      infer: (x) => {
        if (!values) windows.push({ x: Array.from(x) })
        return values ? values[i++] : 0
      },
    })
    for (const frame of frames) {
      const result = await stream.push(frame)
      if (result.event) firstEvent ??= frame.t
      if (!values && result.raw !== undefined) windows.at(-1).t = frame.t
    }
    stream.close()
    if (values) {
      deepStrictEqual(i, values.length)
      results.push(firstEvent)
    }
  }
  output.push(predictions ? results : windows)
}
for (const clip of clips) await replay(source(clip.points))
for (const { id } of read('phase3c/replay.json').report) {
  ok(/^(fall|adl)-\d\d$/.test(id))
  await replay(
    read('phase3c/' + id + '.json').frames.map(([t, p]) => ({
      t,
      width: 320,
      height: 240,
      landmarks: p?.map(([x, y, visibility]) => ({ x, y, visibility })) ?? null,
    })),
  )
}
console.log(JSON.stringify(output))
