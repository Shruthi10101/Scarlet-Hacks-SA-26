import { readFileSync } from 'node:fs'
import { local, sha } from '../ur/data.js'
import { MEDIAN_SHA, ONNX_SHA } from './stream.js'

export function assets(files, json) {
  const base = local + 'phase3b/'
  const dist = base + 'edge/node_modules/onnxruntime-web/dist/'
  const { columns, medians } = JSON.parse(readFileSync(base + 'parity.json'))
  if (
    sha(JSON.stringify([columns, medians])) !== MEDIAN_SHA ||
    sha(readFileSync(base + 'model.onnx')) !== ONNX_SHA
  )
    throw Error('Unexpected classifier or preprocessing')
  if (JSON.parse(readFileSync(dist + '../package.json')).version !== '1.23.2')
    throw Error('Unexpected ORT version')
  for (const file of ['ort.wasm.min.mjs', 'ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.wasm'])
    files.set(file, dist + file)
  for (const name of ['stream', 'worker', 'client', 'replay'])
    files.set(name + '.js', new URL(name + '.js', import.meta.url))
  files.set('phase3b/features.js', new URL('../phase3b/features.js', import.meta.url))
  files.set('model.onnx', base + 'model.onnx')
  json.set('metadata.json', { columns, medians })
}
