import assert from 'node:assert/strict'
import process from 'node:process'
import { resolve } from 'node:path'
import { chromium } from 'playwright-core'
import { preview } from 'vite'

const provisioned = process.env.TEST_RESEARCH === '1'
const server = await preview({
  mode: provisioned ? 'research' : 'production',
  preview: { host: '127.0.0.1', port: 0 },
})
let browser
try {
  browser = await chromium.launch({
    channel: 'chrome',
    headless: true,
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
  })
  const page = await browser.newPage()
  page.setDefaultTimeout(9000)
  const origin = server.resolvedUrls.local[0]
  const violations = [],
    errors = []
  let poses = 0,
    research = 0
  page.on('pageerror', (e) => errors.push(e.message))
  await page.route('**/*', (route) => {
    const req = route.request(),
      url = req.url()
    if (url.startsWith('blob:')) return route.continue()
    if (!url.startsWith(origin) || req.method() !== 'GET') {
      violations.push(req.method())
      return route.abort()
    }
    if (url.includes('/research/')) research++
    if (url.includes('/poseModel-')) {
      poses++
      return route.fulfill({
        contentType: 'text/javascript',
        body: `
     export async function loadPoseModel(){
       if(window.failModel)throw Error('injected failure')
       return {close(){window.closedModels++},detectForVideo(){
       if(window.failInference)throw Error('inference')
       return {landmarks:window.missing?[]:[Array.from({length:33},(_,i)=>({x:.3+i/100+(window.shiftX||0),y:.1+i/50,visibility:.97}))]}
       }}
     }`,
      })
    }
    return route.continue()
  })
  await page.addInitScript(() => {
    window.closedModels = 0
    window.tracks = []
    const open = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
    navigator.mediaDevices.getUserMedia = async (options) => {
      const stream = await open(options)
      window.tracks.push(...stream.getTracks())
      if (window.hold)
        await new Promise((resolve) => {
          window.resumeCamera = resolve
        })
      return stream
    }
  })
  const text = (s) => page.getByText(s, { exact: true }).first()
  const camera = page.getByRole('button', { name: 'Connect camera' })
  const consent = page.getByRole('checkbox', { name: /Everyone/ })
  const opt = page.getByRole('checkbox', { name: /Opt in/ })
  const stopped = () => page.waitForFunction(() => window.tracks.every((t) => t.readyState === 'ended'))
  await page.goto(origin + 'alerts')
  await text('Try monitoring').click()
  await camera.waitFor()
  assert.ok(await camera.isDisabled())
  assert.equal(poses, 0)
  await consent.check()
  await page.evaluate(() => (window.failModel = true))
  await camera.click()
  await page.getByRole('alert').waitFor()
  await page.evaluate(() => (window.failModel = false))
  await camera.click()
  await text('Observed').waitFor()
  await page.getByText(/Last completed seconds/).waitFor()
  assert.equal(research, 0)
  await text('Pause learning').click()
  await text('Resume learning').click()
  await page.evaluate(() => (window.missing = true))
  await text('Unavailable').waitFor()
  await page.evaluate(() => (window.missing = false))
  await text('Observed').waitFor()
  // Accelerate the media clock only. Six moving windows then two still windows.
  await page.evaluate(() => {
    const video = document.querySelector('video')
    let t = video.currentTime
    const start = t
    Object.defineProperty(video, 'currentTime', {
      configurable: true,
      get() {
        t += 0.5
        window.shiftX = t - start < 180 ? (window.shiftX ? 0 : 0.08) : 0
        return t
      },
    })
  })
  await page.getByText(/6\/6 qualifying/).waitFor({ timeout: 30000 })
  await page.getByText(/Prolonged inactivity across/).waitFor({ timeout: 20000 })
  await page.getByRole('button', { name: 'uncertain' }).first().click()
  await text('Review: uncertain').waitFor()
  await page.evaluate(() => {
    delete document.querySelector('video').currentTime
  })
  await consent.uncheck()
  await page.getByText(/No events recorded/).waitFor()
  console.log('PASS accelerated six-window baseline, sustained change, review and withdrawal')
  await stopped()
  assert.equal(await page.evaluate(() => window.closedModels), 1)
  assert.ok(await camera.isDisabled())
  console.log('PASS consent, lazy loading, retry, tracking loss, real summaries, pause and teardown')
  await consent.check()
  await opt.check()
  await camera.click()
  await text('Observed').waitFor()
  if (provisioned) await page.getByText(/Phase 3C research · available/).waitFor()
  else await page.getByText(/Unavailable · behavioral/).waitFor()
  await page.evaluate(() => window.tracks.at(-1).dispatchEvent(new Event('ended')))
  await text('Camera disconnected.').waitFor()
  await stopped()
  assert.ok(!(await opt.isChecked()))
  await page.waitForFunction(() => !document.querySelector('video').srcObject)
  if (provisioned)
    await Promise.all(page.workers().map((worker) => worker.waitForEvent('close', { timeout: 5500 })))
  console.log(
    'PASS research opt-in, ' + (provisioned ? 'ONNX worker' : 'missing assets') + ' and disconnect',
  )
  await page.evaluate(() => (window.hold = true))
  await camera.click()
  await page.waitForFunction(() => window.resumeCamera)
  await text('Stop & release source').click()
  await page.evaluate(() => {
    window.resumeCamera()
    window.hold = false
  })
  await stopped()
  await camera.click()
  await text('Observed').waitFor()
  await page.evaluate(() => (window.failInference = true))
  await page.getByText(/Pose processing failed/).waitFor()
  await stopped()
  await page.evaluate(() => (window.failInference = false))
  await camera.click()
  await text('Observed').waitFor()
  await text('Getting started').click()
  await stopped()
  await text('Try monitoring').click()
  await consent.check()
  await page.evaluate(async () => {
    const canvas = document.createElement('canvas')
    const ctx = canvas.getContext('2d')
    const stream = canvas.captureStream(12)
    const recorder = new MediaRecorder(stream, { mimeType: 'video/webm' })
    const data = new Promise((resolve) => (recorder.ondataavailable = (e) => resolve(e.data)))
    recorder.start()
    for (let i = 0; i < 15; i++) {
      ctx.fillRect(i, 0, 12, 12)
      await new Promise((done) => setTimeout(done, 90))
    }
    recorder.stop()
    const file = new File([await data], 'synthetic.webm', { type: 'video/webm' })
    stream.getTracks().forEach((t) => t.stop())
    const transfer = new DataTransfer()
    transfer.items.add(file)
    const input = document.querySelector('input[type=file]')
    input.files = transfer.files
    input.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await text('Observed').waitFor()
  await text('Disconnected').waitFor()
  assert.equal(await page.evaluate(() => document.querySelector('video').hasAttribute('src')), false)
  console.log('PASS synthetic local file playback and end-of-file cleanup')
  if (provisioned) {
    // Load the real production pose chunk with local, pinned WASM and model bytes.
    await page.unrouteAll()
    await page.route('**/*', (route) => {
      const url = route.request().url()
      if (route.request().method() === 'GET') {
        if (url.startsWith(origin)) return route.continue()
        if (url.startsWith('https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.34/wasm/')) {
          return route.fulfill({
            path: resolve('node_modules/@mediapipe/tasks-vision/wasm', url.split('/').at(-1)),
            headers: { 'Access-Control-Allow-Origin': '*' },
          })
        }
        if (url.endsWith('/pose_landmarker_lite.task'))
          return route.fulfill({
            path: resolve('evaluation/.local/lite.task'),
            headers: { 'Access-Control-Allow-Origin': '*' },
          })
      }
      violations.push('unexpected request')
      return route.abort()
    })
    await page.reload()
    await consent.check()
    await camera.click()
    await text('Model ready').waitFor({ timeout: 30000 })
    await page.getByText(/Last completed seconds/).waitFor()
    await text('Stop & release source').click()
    await stopped()
    console.log('PASS production MediaPipe model and WASM with fake camera')
  }
  assert.deepEqual(violations, [])
  assert.deepEqual(errors, [])
  console.log('PASS pending cancellation, inference failure, route cleanup and local-only requests')
} finally {
  await browser?.close()
  await server.close()
}
