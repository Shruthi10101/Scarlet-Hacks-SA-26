async function measure() {
  const ort = globalThis.ort
  ort.env.wasm.numThreads = 1
  const { x, model, expected, offlineError } = await (await fetch('./parity.json')).json()
  const bytes = await (await fetch('./model.onnx')).arrayBuffer()
  const heap = () => performance.memory?.usedJSHeapSize ?? null
  const startHeap = heap()
  const session = await ort.InferenceSession.create(bytes, { executionProviders: ['wasm'] })
  const inputs = x.map((v) => ({
    [session.inputNames[0]]: new ort.Tensor('float32', Float32Array.from(v), [1, v.length]),
  }))
  async function predict(i) {
    const result = await session.run(inputs[i % inputs.length])
    const value = result[session.outputNames[1]].data[1]
    for (const tensor of Object.values(result)) tensor.dispose()
    return value
  }
  let maxError = 0
  for (let i = 0; i < x.length; i++)
    maxError = Math.max(maxError, Math.abs((await predict(i)) - expected[i]))
  if (!Number.isFinite(maxError)) throw Error('Invalid probabilities')
  for (let i = 0; i < 200; i++) await predict(i)
  const batchSize = 100
  const times = new Float64Array(100)
  const warmHeap = heap()
  let peakHeap = warmHeap
  for (let i = 0; i < times.length; i++) {
    const start = performance.now()
    for (let j = 0; j < batchSize; j++) await predict(j)
    times[i] = (performance.now() - start) / batchSize
    if (warmHeap !== null) peakHeap = Math.max(peakHeap, heap())
  }
  const endHeap = heap()
  times.sort()
  await session.release()
  return {
    model,
    bytes: bytes.byteLength,
    validationCount: x.length,
    offlineError,
    maxError,
    batches: times.length,
    batchSize,
    medianMs: times[49],
    p95Ms: times[94],
    startHeap,
    warmHeap,
    peakHeap,
    endHeap,
    browser: navigator.userAgent,
    runtime: ort.env.versions.web,
  }
}
let report
try {
  report = await measure()
} catch (e) {
  report = { error: String(e) }
}
await fetch('./report', { method: 'POST', body: JSON.stringify(report) })
