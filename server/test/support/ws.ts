import WebSocket from 'ws'
import type { TestApp } from './app.js'

export interface WsClient {
  socket: WebSocket
  messages: any[]
  closed: Promise<{ code: number; reason: string }>
  send(message: unknown): void
  waitFor(predicate: (m: any) => boolean, timeoutMs?: number): Promise<any>
  close(): void
}

export async function listen(app: TestApp): Promise<string> {
  await app.server.listen({ host: '127.0.0.1', port: 0 })
  const address = app.server.server.address()
  if (!address || typeof address === 'string') throw new Error('no address')
  return `ws://127.0.0.1:${address.port}`
}

export async function ticket(app: TestApp, token: string): Promise<string> {
  const res = await app.request('POST', '/v1/realtime/tickets', { token })
  if (res.status !== 201) throw new Error(`ticket failed ${res.status}`)
  return res.body.ticket
}

export function open(base: string, ticketValue: string): Promise<WsClient> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`${base}/v1/realtime?ticket=${encodeURIComponent(ticketValue)}`)
    const messages: any[] = []
    const waiters: { predicate: (m: any) => boolean; resolve: (m: any) => void }[] = []
    const closed = new Promise<{ code: number; reason: string }>((r) => socket.on('close', (code, reason) => r({ code, reason: reason.toString() })))
    socket.on('message', (data) => {
      const m = JSON.parse(data.toString())
      messages.push(m)
      for (const w of [...waiters]) if (w.predicate(m)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(m) }
    })
    socket.on('unexpected-response', (_req, res) => reject(Object.assign(new Error(`HTTP ${res.statusCode}`), { status: res.statusCode })))
    socket.on('error', reject)
    socket.on('open', () =>
      resolve({
        socket,
        messages,
        closed,
        send: (m) => socket.send(JSON.stringify(m)),
        close: () => socket.close(),
        waitFor(predicate, timeoutMs = 3000) {
          const found = messages.find(predicate)
          if (found) return Promise.resolve(found)
          return new Promise((res, rej) => {
            const timer = setTimeout(() => rej(new Error(`timed out; got ${JSON.stringify(messages.map((x) => x.type))}`)), timeoutMs)
            waiters.push({ predicate, resolve: (m) => { clearTimeout(timer); res(m) } })
          })
        },
      }),
    )
  })
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
