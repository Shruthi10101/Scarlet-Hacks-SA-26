// The controlled development replay uses the same source times as Phase 3.
// No label, source name or video duration enters the predictor.
import { connect } from './client.js'
import { FilesetResolver, PoseLandmarker } from './vision_bundle.mjs'

function wait(video, event, start) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Media timeout')), 15000)
    video.onerror = () => {
      clearTimeout(timer)
      reject(Error('Decode failure'))
    }
    video.addEventListener(
      event,
      () => {
        clearTimeout(timer)
        resolve()
      },
      { once: true },
    )
    start()
  })
}

export async function capture(url, onFrame, offload = false) {
  const video = document.createElement('video')
  const src = URL.createObjectURL(await (await fetch(url)).blob())
  let tracker
  const frames = []
  try {
    if (offload) {
      tracker = await connect({}, () => new Worker(new URL('./pose-worker.js', import.meta.url)))
    } else {
      const vision = await FilesetResolver.forVisionTasks(new URL('./wasm', location.href).href)
      tracker = await PoseLandmarker.createFromOptions(vision, {
        baseOptions: { modelAssetPath: new URL('./lite.task', location.href).href },
        runningMode: 'VIDEO',
        numPoses: 1,
      })
    }
    await wait(video, 'loadeddata', () => {
      video.src = src
    })
    if (video.videoWidth !== 640 || video.videoHeight !== 240 || !Number.isFinite(video.duration))
      throw Error('Unexpected UR preview')
    await wait(video, 'seeked', () => {
      video.currentTime = 1
    })
    const canvas = document.createElement('canvas')
    canvas.width = 320
    canvas.height = 240
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    for (let t = 0; t < video.duration * 1000; t += 100) {
      const request = performance.now()
      await wait(video, 'seeked', () => {
        video.currentTime = t / 1000
      })
      const start = performance.now()
      ctx.drawImage(video, 320, 0, 320, 240, 0, 0, 320, 240)
      let points
      if (offload) {
        const bitmap = await createImageBitmap(canvas)
        points = await tracker.push({ t, bitmap }, [bitmap])
      } else points = tracker.detectForVideo(canvas, t).landmarks[0] ?? null
      const poseEnd = performance.now()
      if (onFrame) await onFrame({ t, points, start, request, poseEnd })
      else frames.push([t, points?.map(({ x, y, visibility }) => [x, y, visibility]) ?? null])
    }
    return frames
  } finally {
    await tracker?.close()
    URL.revokeObjectURL(src)
  }
}
