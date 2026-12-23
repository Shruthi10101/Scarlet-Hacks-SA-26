// Optional loopback-only research runtime. No private assets enter dist or public.
import { readFileSync } from 'node:fs'
import { assets } from './evaluation/phase3c/assets.js'

export function researchAssets(server) {
  const files = new Map(),
    json = new Map()
  try {
    assets(files, json)
    files.set('phase3d/session.js', new URL('./evaluation/phase3d/session.js', import.meta.url))
  } catch {
    server.config.logger.warn('Phase 3C assets unavailable. Behavioral monitoring remains available.')
    return
  }
  server.middlewares.use('/research', (req, res) => {
    if (
      !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) ||
      !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(req.headers.host) ||
      req.headers['sec-fetch-site'] !== 'same-origin' ||
      req.method !== 'GET'
    )
      return res.writeHead(403).end()
    const key = req.url.replace(/^\/(phase3c\/)?/, '')
    const metadata = key === 'metadata.json'
    if (!metadata && !files.has(key)) return res.writeHead(404).end()
    const type = metadata
      ? 'application/json'
      : key.endsWith('js')
        ? 'text/javascript'
        : key.endsWith('.wasm')
          ? 'application/wasm'
          : 'application/octet-stream'
    try {
      const bytes = metadata ? JSON.stringify(json.get(key)) : readFileSync(files.get(key))
      res
        .writeHead(200, {
          'Content-Type': type,
          'Cache-Control': 'no-store',
          'Cross-Origin-Resource-Policy': 'same-origin',
        })
        .end(bytes)
    } catch {
      res.writeHead(503).end()
    }
  })
}
