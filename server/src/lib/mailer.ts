import { createHmac } from 'node:crypto'
import type { FastifyBaseLogger } from 'fastify'
import type { Config } from '../config/env.js'

/**
 * Provider-independent account email. The backend never claims an email was
 * delivered: it records what the transport reported.
 *
 *   none     → "not_configured"   nothing is sent (default; hosted beta stays invite-only)
 *   console  → "logged_for_development"  the link is printed to stdout (refused in production)
 *   webhook  → "accepted_by_relay" when an operator-run HTTPS relay answered 2xx, else "relay_failed"
 *
 * Links carry the token in the URL fragment so it is not sent to web servers
 * or written to access logs when the user opens the link.
 */
export type EmailTemplate = 'verify_email' | 'reset_password'
export type DeliveryStatus = 'not_configured' | 'logged_for_development' | 'accepted_by_relay' | 'relay_failed'

export interface AccountEmail {
  to: string
  template: EmailTemplate
  link: string
  expiresAt: Date
}

export interface Mailer {
  readonly transport: Config['EMAIL_TRANSPORT'] | 'memory'
  send(message: AccountEmail): Promise<DeliveryStatus>
}

export function emailLink(config: Config, template: EmailTemplate, token: string): string {
  const base = (config.APP_BASE_URL ?? 'http://localhost').replace(/\/+$/, '')
  const path = template === 'verify_email' ? config.EMAIL_VERIFY_PATH : config.PASSWORD_RESET_PATH
  return `${base}${path}#token=${encodeURIComponent(token)}`
}

export function createMailer(config: Config, log: FastifyBaseLogger): Mailer {
  switch (config.EMAIL_TRANSPORT) {
    case 'none':
      return { transport: 'none', send: async () => 'not_configured' }
    case 'console':
      return {
        transport: 'console',
        async send(message) {
          // Development only (refused in production by configuration validation).
          process.stdout.write(`[signalcare email] ${message.template} for ${message.to}: ${message.link}\n`)
          return 'logged_for_development'
        },
      }
    case 'webhook': {
      const url = config.EMAIL_WEBHOOK_URL!
      const secret = config.EMAIL_WEBHOOK_SECRET!
      return {
        transport: 'webhook',
        async send(message) {
          const body = JSON.stringify({ to: message.to, template: message.template, link: message.link, expiresAt: message.expiresAt.toISOString() })
          const timestamp = Math.floor(Date.now() / 1000).toString()
          const signature = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')
          try {
            const res = await fetch(url, {
              method: 'POST',
              headers: { 'content-type': 'application/json', 'x-signalcare-timestamp': timestamp, 'x-signalcare-signature': `sha256=${signature}` },
              body,
              redirect: 'error',
              signal: AbortSignal.timeout(5000),
            })
            if (res.ok) return 'accepted_by_relay'
            log.warn({ status: res.status, template: message.template }, 'email relay rejected message')
            return 'relay_failed'
          } catch (error) {
            log.warn({ err: { message: (error as Error).message }, template: message.template }, 'email relay unreachable')
            return 'relay_failed'
          }
        },
      }
    }
  }
}

/** Test transport that keeps messages in memory. */
export function memoryMailer(status: DeliveryStatus = 'accepted_by_relay'): Mailer & { messages: AccountEmail[]; status: DeliveryStatus } {
  const state = {
    transport: 'memory' as const,
    messages: [] as AccountEmail[],
    status,
    async send(message: AccountEmail) {
      state.messages.push(message)
      return state.status
    },
  }
  return state
}
