import { createServer } from 'node:http'
import { readFileSync, writeFileSync, existsSync, mkdtempSync, renameSync } from 'node:fs'
import { spawn, execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import process from 'node:process'
import { randomUUID } from 'node:crypto'
import { load, local, modelHash } from './data.js'

const manifest = load()
const chrome = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const version = execFileSync(chrome, ['--version'], { encoding: 'utf8' }).trim()
const library = new URL('../../node_modules/@mediapipe/tasks-vision/', import.meta.url)
const tasks = JSON.parse(readFileSync(new URL('package.json', library))).version
if (tasks !== '0.10.34') throw Error('Unexpected tasks-vision version')
const workers = Number(process.env.UR_WORKERS ?? 1)
if (![1, 2, 3, 4].includes(workers)) throw Error('Use one to four workers')
const pending = manifest.clips.filter((c) => !existsSync(local + c.id + '.json'))
await Promise.all(
  Array.from({ length: workers }, (_, i) => run(pending.filter((_, index) => index % workers === i))),
)

async function run(queue) {
  if (!queue.length) return
  const prefix = '/' + randomUUID() + '/'
  const files = new Map([
    ['browser.js', new URL('./browser.js', import.meta.url)],
    ['lite.task', local + 'lite.task'],
  ])
  for (const c of queue) files.set(c.id + '.mp4', local + c.file)
  for (const name of [
    'vision_bundle.mjs',
    ...['', '_module', '_nosimd'].flatMap((s) =>
      ['js', 'wasm'].map((ext) => 'wasm/vision_wasm' + s + '_internal.' + ext),
    ),
  ])
    files.set(name, new URL(name, library))

  let completed = false
  const server = createServer(async (req, res) => {
    if (!req.url.startsWith(prefix)) return res.writeHead(404).end()
    const name = req.url.slice(prefix.length)
    if (!name)
      return res
        .writeHead(200, {
          'Content-Type': 'text/html',
          'Referrer-Policy': 'no-referrer',
          'Content-Security-Policy':
            "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; media-src blob:",
        })
        .end('<script type="module" src="./browser.js"></script>')
    if (name === 'queue') return res.end(JSON.stringify(queue.map((c) => c.id)))
    if (files.has(name)) {
      const type = name.endsWith('js')
        ? 'text/javascript'
        : name.endsWith('wasm')
          ? 'application/wasm'
          : 'application/octet-stream'
      return res
        .writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' })
        .end(readFileSync(files.get(name)))
    }
    if (name !== 'result' || req.method !== 'POST') return res.writeHead(404).end()
    let body = ''
    for await (const chunk of req) body += chunk
    const { id, result, done, fatal } = JSON.parse(body)
    if (fatal || done) {
      completed = done && !queue.length
      if (fatal) console.error(fatal)
      res.end()
      browser.kill()
      return
    }
    if (id !== queue[0]?.id) return res.writeHead(400).end()
    const { sha256 } = queue.shift()
    const file = local + id + '.json'
    writeFileSync(
      file + '.tmp',
      JSON.stringify({ schema: 1, id, sha256, modelHash, tasks, version, ...result }),
    )
    renameSync(file + '.tmp', file)
    console.log(id, result.error ?? result.frames.length)
    res.end()
  })
  server.listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  const browser = spawn(
    chrome,
    [
      '--headless',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-background-networking',
      '--no-first-run',
      '--user-data-dir=' + mkdtempSync(tmpdir() + '/signalcare-ur-'),
      'http://127.0.0.1:' + server.address().port + prefix,
    ],
    { stdio: 'ignore' },
  )
  const timer = setTimeout(() => browser.kill(), 30 * 60 * 1000)
  await new Promise((resolve) => browser.once('exit', resolve))
  clearTimeout(timer)
  server.close()
  if (!completed) process.exitCode = 1
}
