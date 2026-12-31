import * as ort from './ort.wasm.min.mjs'
import { createStream, MEDIAN_SHA, ONNX_SHA } from './stream.js'

let model, stream
async function sha(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(digest)].map((v) => v.toString(16).padStart(2, '0')).join('')
}
async function get(name) {
  const r = await fetch('./' + name)
  if (!r.ok) throw Error('Missing local model asset')
  return r
}
async function load() {
  const metadata = await (await get('metadata.json')).json()
  const bytes = await (await get('model.onnx')).arrayBuffer()
  const encoded = new TextEncoder().encode(JSON.stringify([metadata.columns, metadata.medians]))
  if ((await sha(bytes)) !== ONNX_SHA || (await sha(encoded)) !== MEDIAN_SHA)
    throw Error('Model integrity failure')
  ort.env.wasm.numThreads = 1
  model = await ort.InferenceSession.create(bytes, { executionProviders: ['wasm'] })
  return metadata
}

async function infer(x) {
  const input = new ort.Tensor('float32', x, [1, x.length])
  let result
  try {
    result = await model.run({ [model.inputNames[0]]: input })
    return result[model.outputNames[1]].data[1]
  } finally {
    input.dispose()
    if (result) for (const tensor of Object.values(result)) tensor.dispose()
  }
}

self.onmessage = async ({ data: { type, body } }) => {
  try {
    let value
    switch (type) {
      case 'load': {
        if (model) throw Error('Model already loaded')
        const metadata = await load()
        stream = createStream({
          subjectId: body.subjectId,
          sessionId: body.sessionId,
          options: body.options,
          metadata,
          infer,
        })
        value = 'ready'
        break
      }
      case 'sample':
        value = await stream.push(body)
        break
      case 'interrupt':
        stream.interrupt()
        break
      case 'close':
        stream?.close()
        await model?.release()
        model = null
        stream = null
        break
      default:
        throw Error('Unknown operation')
    }
    self.postMessage({ value })
  } catch (e) {
    self.postMessage({ error: String(e) })
  }
}
