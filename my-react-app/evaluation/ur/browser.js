// Executed only inside the isolated loopback evaluation origin.
import { FilesetResolver, PoseLandmarker } from './vision_bundle.mjs'

function waitFor(video, event, start) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('timeout ' + event)), 15000)
    video.onerror = () => {
      clearTimeout(timer)
      reject(Error('decode ' + video.error?.code))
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

async function processClip(vision, id) {
  const video = document.createElement('video')
  video.muted = true
  const url = URL.createObjectURL(await (await fetch('./' + id + '.mp4')).blob())
  const tracker = await PoseLandmarker.createFromOptions(vision, {
    baseOptions: { modelAssetPath: new URL('./lite.task', location.href).href },
    runningMode: 'VIDEO',
    numPoses: 1,
  })
  try {
    await waitFor(video, 'loadeddata', () => {
      video.src = url
    })
    const durationMs = video.duration * 1000
    if (!Number.isFinite(durationMs) || durationMs <= 0 || durationMs > 600000) throw Error('duration')
    if (video.videoWidth !== 640 || video.videoHeight !== 240) throw Error('unexpected dimensions')
    const canvas = document.createElement('canvas')
    canvas.width = 320
    canvas.height = 240
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    function draw(x) {
      ctx.drawImage(video, x, 0, 320, 240, 0, 0, 320, 240)
    }
    function colorFraction(x) {
      draw(x)
      const pixels = ctx.getImageData(0, 0, 320, 240).data
      let color = 0
      for (let i = 0; i < pixels.length; i += 4) {
        const [r, g, b] = pixels.subarray(i, i + 3)
        if (Math.max(r, g, b) - Math.min(r, g, b) > 6) color++
      }
      return color / (320 * 240)
    }
    await waitFor(video, 'seeked', () => {
      video.currentTime = 1
    })
    const panels = [colorFraction(0), colorFraction(320)]
    if (panels[0] > 0.1 || panels[1] < 0.1) throw Error('check panel layout ' + panels)
    const frames = []
    for (let t = 0; t < durationMs; t += 100) {
      await waitFor(video, 'seeked', () => {
        video.currentTime = t / 1000
      })
      draw(320)
      let points
      try {
        points = tracker.detectForVideo(canvas, t).landmarks[0]
      } catch {
        frames.push([t, null, 'inference'])
        continue
      }
      // Only x/y/visibility for torso landmarks and y for each knee.
      frames.push([
        t,
        points
          ? [11, 12, 23, 24]
              .flatMap((i) => [points[i].x, points[i].y, points[i].visibility])
              .concat(points[25].y, points[26].y)
          : null,
      ])
    }
    return { durationMs, width: 320, height: 240, panels, frames }
  } finally {
    tracker.close()
    URL.revokeObjectURL(url)
  }
}

const send = (data) => fetch('./result', { method: 'POST', body: JSON.stringify(data) })
try {
  const vision = await FilesetResolver.forVisionTasks(new URL('./wasm', location.href).href)
  for (const id of await (await fetch('./queue')).json()) {
    let result
    try {
      result = await processClip(vision, id)
    } catch (e) {
      result = { error: String(e) }
    }
    if (!(await send({ id, result })).ok) throw Error('Local write failed')
  }
  await send({ done: true })
} catch (e) {
  await send({ fatal: String(e) })
}
