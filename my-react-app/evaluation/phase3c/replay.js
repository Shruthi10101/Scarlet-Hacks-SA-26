import { connect } from './client.js'
import { capture } from './capture.js'

const heap = () => performance.memory?.usedJSHeapSize ?? null
function unpack(points) {
  return points?.map(([x, y, visibility]) => ({ x, y, visibility })) ?? null
}
const settings = () => ({ subjectId: crypto.randomUUID(), sessionId: crypto.randomUUID() })

export async function run(mode, ids) {
  if (mode === 'fault') {
    try {
      const session = await connect(settings())
      await session.close()
    } catch (e) {
      if (String(e).includes('Model integrity failure')) return { corruptModelRejected: true }
      throw e
    }
    throw Error('Corrupt model accepted')
  }
  const output = []
  for (const id of ids) {
    const initialHeap = heap()
    const before = performance.now()
    const session = await connect(settings())
    const loadMs = performance.now() - before
    const results = []
    try {
      if (mode === 'bench' || mode === 'offload') {
        await capture(
          './' + id + '.mp4',
          async ({ t, points, request, start, poseEnd }) => {
            const next = await session.push({ t, landmarks: points, width: 320, height: 240 })
            const end = performance.now()
            results.push({
              t,
              pose: poseEnd - start,
              dispatch: end - poseEnd,
              total: end - start,
              includingSeek: end - request,
              scored: next.raw !== undefined,
              heap: heap(),
              raw: next.raw ?? null,
            })
          },
          mode === 'offload',
        )
      } else {
        const samples = await (await fetch('./' + id + '.json')).json()
        for (const [t, points] of samples) {
          results.push(await session.push({ t, landmarks: unpack(points), width: 320, height: 240 }))
        }
      }
    } finally {
      await session.close()
    }
    output.push({ id, loadMs, initialHeap, endHeap: heap(), results })
  }
  return output
}
