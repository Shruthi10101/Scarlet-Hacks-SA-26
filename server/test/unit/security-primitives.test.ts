import { createHmac } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, expect, it } from 'vitest'
import { loadConfig } from '../../src/config/env.js'
import { boundedHasher, type PasswordHasher } from '../../src/lib/crypto.js'
import { AppError } from '../../src/lib/errors.js'
import { createMailer, emailLink } from '../../src/lib/mailer.js'
import { silentLog } from '../support/hooks.js'

function slowHasher(): PasswordHasher & { running: number; peak: number; release(): void } {
  const gates: (() => void)[] = []
  const state = {
    running: 0,
    peak: 0,
    release() {
      gates.splice(0).forEach((g) => g())
    },
    async hash() {
      state.running++
      state.peak = Math.max(state.peak, state.running)
      await new Promise<void>((r) => gates.push(r))
      state.running--
      return 'hash'
    },
    async verify() {
      await state.hash()
      return true
    },
    async dummyVerify() {
      await state.hash()
    },
  }
  return state
}

describe('bounded password hashing', () => {
  it('never runs more than the configured number of hashes and refuses past the queue with 503', async () => {
    const inner = slowHasher()
    const hasher = boundedHasher(inner, { concurrency: 2, queue: 3 })
    const accepted = Array.from({ length: 5 }, () => hasher.hash('x'))
    await new Promise((r) => setImmediate(r))
    expect(inner.running).toBe(2)
    expect(hasher.stats()).toEqual({ active: 2, waiting: 3 })
    const refused = await hasher.verify('h', 'x').catch((e: unknown) => e)
    expect(refused).toBeInstanceOf(AppError)
    expect((refused as AppError).statusCode).toBe(503)
    expect((refused as AppError).code).toBe('server_busy')
    for (let i = 0; i < 5 && inner.running + hasher.stats().waiting > 0; i++) {
      inner.release()
      await new Promise((r) => setImmediate(r))
    }
    await Promise.all(accepted)
    expect(inner.peak).toBe(2)
    expect(hasher.stats()).toEqual({ active: 0, waiting: 0 })
  })
})

describe('account email transports', () => {
  const base = { DATABASE_URL: 'postgresql://u:p@localhost:5432/db', APP_BASE_URL: 'https://app.example.org' }
  const message = { to: 'person@example.test', template: 'reset_password' as const, link: 'https://app.example.org/reset-password#token=spr_x', expiresAt: new Date() }

  it('puts the token in the URL fragment so it never reaches web server logs', () => {
    const link = emailLink(loadConfig(base), 'verify_email', 'sev_abc')
    expect(link).toBe('https://app.example.org/verify-email#token=sev_abc')
  })

  it('reports not_configured rather than pretending to deliver', async () => {
    expect(await createMailer(loadConfig({ DATABASE_URL: base.DATABASE_URL }), silentLog).send(message)).toBe('not_configured')
  })

  it('signs webhook requests and reports only what the relay answered', async () => {
    const secret = 's'.repeat(40)
    const received: { headers: Record<string, unknown>; body: string }[] = []
    let status = 202
    const server = createServer((req, res) => {
      let body = ''
      req.on('data', (c) => (body += c))
      req.on('end', () => {
        received.push({ headers: req.headers, body })
        res.writeHead(status).end()
      })
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/send`
    try {
      const mailer = createMailer(loadConfig({ ...base, EMAIL_TRANSPORT: 'webhook', EMAIL_WEBHOOK_URL: url, EMAIL_WEBHOOK_SECRET: secret }), silentLog)
      expect(await mailer.send(message)).toBe('accepted_by_relay')
      const [first] = received
      const timestamp = String(first!.headers['x-signalcare-timestamp'])
      const expected = createHmac('sha256', secret).update(`${timestamp}.${first!.body}`).digest('hex')
      expect(first!.headers['x-signalcare-signature']).toBe(`sha256=${expected}`)
      expect(JSON.parse(first!.body)).toMatchObject({ to: message.to, template: 'reset_password', link: message.link })
      status = 500
      expect(await mailer.send(message)).toBe('relay_failed')
    } finally {
      server.close()
    }
    const unreachable = createMailer(loadConfig({ ...base, EMAIL_TRANSPORT: 'webhook', EMAIL_WEBHOOK_URL: url, EMAIL_WEBHOOK_SECRET: secret }), silentLog)
    expect(await unreachable.send(message)).toBe('relay_failed')
  })
})
