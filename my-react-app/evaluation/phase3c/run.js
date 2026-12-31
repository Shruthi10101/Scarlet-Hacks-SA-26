// Local, opt-in development runner. Never import this entry point in the app.
import { createServer } from 'node:http'
import {
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  renameSync,
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import { spawn, execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import process from 'node:process'
import { local, load, modelHash } from '../ur/data.js'
const root = local + 'phase3c/'
mkdirSync(root, { recursive: true })
const mode = process.argv[2]
if (!['capture', 'bench', 'replay', 'fault', 'offload'].includes(mode))
  throw Error('Choose capture, bench, replay, offload or fault')
const chrome = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const version = execFileSync(chrome, ['--version'], { encoding: 'utf8' }).trim()
const vision = new URL('../../node_modules/@mediapipe/tasks-vision/', import.meta.url)
if (JSON.parse(readFileSync(new URL('package.json', vision))).version !== '0.10.34')
  throw Error('Unexpected MediaPipe')
const clips = load().clips.filter((c) =>
  mode === 'capture'
    ? !existsSync(root + c.id + '.json')
    : ['bench', 'offload'].includes(mode)
      ? ['adl-01', 'fall-01'].includes(c.id)
      : true,
)
const n = mode === 'capture' ? 4 : 1
await Promise.all(Array.from({ length: n }, (_, i) => serve(clips.filter((_, j) => j % n === i))))

async function serve(queue) {
  if (!queue.length) return
  const prefix = '/' + randomUUID() + '/'
  const files = new Map()
  const json = new Map([['queue', { mode, ids: queue.map((c) => c.id) }]])
  for (const name of ['page', 'capture', 'pose-worker', 'client'])
    files.set(name + '.js', new URL(name + '.js', import.meta.url))
  for (const c of queue) {
    if (mode !== 'replay') files.set(c.id + '.mp4', local + c.file)
    else if (mode === 'replay') {
      const record = JSON.parse(readFileSync(root + c.id + '.json'))
      if (record.sha256 !== c.sha256 || record.modelHash !== modelHash || record.version !== version)
        throw Error('Re-extract with consistent input versions')
      json.set(c.id + '.json', record.frames)
    }
  }
  files.set('lite.task', local + 'lite.task')
  for (const name of [
    'vision_bundle.mjs',
    ...['', '_module', '_nosimd'].flatMap((s) =>
      ['js', 'wasm'].map((ext) => 'wasm/vision_wasm' + s + '_internal.' + ext),
    ),
  ])
    files.set(name, new URL(name, vision))
  if (mode !== 'capture') {
    const { assets } = await import('./assets.js')
    assets(files, json)
    if (mode === 'fault') files.set('model.onnx', new URL('./page.js', import.meta.url))
  }
  let completed = false
  const server = createServer(async (req, res) => {
    if (!req.url.startsWith(prefix)) return res.writeHead(404).end()
    const route = req.url.slice(prefix.length)
    const name = route.startsWith('phase3c/') ? route.slice(8) : route
    res.setHeader('Cache-Control', 'no-store')
    if (!name)
      return res
        .writeHead(200, {
          'Content-Type': 'text/html',
          'Referrer-Policy': 'no-referrer',
          'Content-Security-Policy':
            "default-src 'self'; worker-src 'self'; script-src 'self' 'wasm-unsafe-eval'; media-src blob:",
        })
        .end('<script type="module" src="./page.js"></script>')
    if (json.has(name)) return res.end(JSON.stringify(json.get(name)))
    if (files.has(name))
      return res
        .writeHead(200, {
          'Content-Type': name.endsWith('js')
            ? 'text/javascript'
            : name.endsWith('wasm')
              ? 'application/wasm'
              : 'application/octet-stream',
        })
        .end(readFileSync(files.get(name)))
    if (name !== 'result' || req.method !== 'POST') return res.writeHead(404).end()
    let body = ''
    for await (const chunk of req) body += chunk
    const { id, frames, done, report, fatal } = JSON.parse(body)
    if (done || fatal) {
      completed = !!done && (mode === 'capture' ? !queue.length : !!report)
      if (fatal) console.error(fatal)
      if (completed && report) writeFileSync(root + mode + '.json', JSON.stringify({ version, report }))
      res.end()
      browser.kill()
      return
    }
    if (mode !== 'capture' || !queue.length || queue[0].id !== id || !frames?.length)
      return res.writeHead(400).end()
    const { sha256 } = queue.shift()
    const dest = root + id + '.json'
    writeFileSync(dest + '.tmp', JSON.stringify({ version, sha256, modelHash, frames }))
    renameSync(dest + '.tmp', dest)
    console.log(id, frames.length)
    res.end()
  })
  server.listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  const profile = mkdtempSync(tmpdir() + '/sc-edge-')
  const browser = spawn(
    chrome,
    [
      '--headless',
      '--enable-precise-memory-info',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--no-first-run',
      '--disable-background-networking',
      '--user-data-dir=' + profile,
      'http://127.0.0.1:' + server.address().port + prefix + 'phase3c/',
    ],
    { stdio: 'ignore' },
  )
  const timer = setTimeout(() => browser.kill(), 30 * 60 * 1000)
  await new Promise((resolve) => browser.once('exit', resolve))
  clearTimeout(timer)
  server.close()
  rmSync(profile, { recursive: true, force: true, maxRetries: 3 })
  if (!completed) process.exitCode = 1
}
