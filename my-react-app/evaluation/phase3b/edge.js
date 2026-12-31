// Serve only the local validation vectors, classifier and pinned ORT Web files.
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import process from 'node:process'
import { randomUUID } from 'node:crypto'

const root = new URL('../.local/phase3b/', import.meta.url)
const dist = new URL('edge/node_modules/onnxruntime-web/dist/', root)
const prefix = '/' + randomUUID() + '/'
const chrome = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const files = new Map([
  ['parity.json', new URL('parity.json', root)],
  ['model.onnx', new URL('model.onnx', root)],
  ['bench.js', new URL('./bench.js', import.meta.url)],
])
for (const file of ['ort.wasm.min.js', 'ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.wasm'])
  files.set(file, new URL(file, dist))
let success = false
const server = createServer(async (req, res) => {
  if (!req.url.startsWith(prefix)) return res.writeHead(404).end()
  const name = req.url.slice(prefix.length)
  if (!name)
    return res
      .writeHead(200, {
        'Content-Type': 'text/html',
        'Content-Security-Policy': "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'",
      })
      .end('<script src="ort.wasm.min.js"></script><script type="module" src="bench.js"></script>')
  if (files.has(name)) {
    const mime = name.endsWith('js')
      ? 'text/javascript'
      : name.endsWith('wasm')
        ? 'application/wasm'
        : 'application/octet-stream'
    return res
      .writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-store' })
      .end(readFileSync(files.get(name)))
  }
  if (name !== 'report' || req.method !== 'POST') return res.writeHead(404).end()
  let body = ''
  for await (const c of req) body += c
  const report = JSON.parse(body)
  console.log(report)
  success = report.maxError <= 1e-5
  if (success) writeFileSync(new URL('edge.json', root), JSON.stringify(report, null, 2))
  res.end()
  browser.kill()
})
server.listen(0, '127.0.0.1')
await new Promise((resolve) => server.once('listening', resolve))
const browser = spawn(
  chrome,
  [
    '--headless',
    '--enable-precise-memory-info',
    '--no-first-run',
    '--disable-background-networking',
    '--user-data-dir=' + mkdtempSync(tmpdir() + '/sc-onnx-'),
    'http://127.0.0.1:' + server.address().port + prefix,
  ],
  { stdio: 'ignore' },
)
const timer = setTimeout(() => browser.kill(), 90000)
await new Promise((resolve) => browser.once('exit', resolve))
clearTimeout(timer)
server.close()
if (!success) process.exitCode = 1
