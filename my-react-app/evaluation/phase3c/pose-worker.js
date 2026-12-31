// Classic worker for the MediaPipe WASM loader's importScripts path.
let tracker
self.onmessage = async ({ data: { type, body } }) => {
  try {
    let value
    if (type === 'load') {
      const { FilesetResolver, PoseLandmarker } = await import('./vision_bundle.mjs')
      const vision = await FilesetResolver.forVisionTasks(new URL('./wasm', self.location.href).href)
      tracker = await PoseLandmarker.createFromOptions(vision, {
        baseOptions: { modelAssetPath: new URL('./lite.task', self.location.href).href },
        runningMode: 'VIDEO',
        numPoses: 1,
      })
      value = 'ready'
    } else if (type === 'sample') {
      try {
        value = tracker.detectForVideo(body.bitmap, body.t).landmarks[0] ?? null
      } finally {
        body.bitmap.close()
      }
    } else if (type === 'close') {
      tracker?.close()
      tracker = null
    } else throw Error('Unsupported pose operation')
    self.postMessage({ value })
  } catch (e) {
    self.postMessage({ error: String(e) })
  }
}
