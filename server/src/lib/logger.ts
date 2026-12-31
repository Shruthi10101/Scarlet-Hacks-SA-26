import type { FastifyServerOptions } from 'fastify'
import type { Config } from '../config/env.js'

/**
 * Paths removed from every log line. Fastify never logs bodies by default;
 * these cover headers, error details and any object logged explicitly.
 */
export const redactPaths = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-device-token"]',
  'res.headers["set-cookie"]',
  '*.password',
  '*.currentPassword',
  '*.newPassword',
  '*.token',
  '*.inviteToken',
  '*.ticket',
  '*.credential',
  '*.link',
  '*.passwordHash',
  '*.tokenHash',
  '*.features',
  '*.evidence',
  '*.email',
  'err.details',
]

/** Strips query values (e.g. WebSocket tickets) from logged URLs. */
export function scrubUrl(url: string): string {
  const q = url.indexOf('?')
  if (q < 0) return url
  const params = new URLSearchParams(url.slice(q + 1))
  const keys = [...new Set(params.keys())]
  return `${url.slice(0, q)}?${keys.map((k) => `${encodeURIComponent(k)}=[redacted]`).join('&')}`
}

export function loggerOptions(config: Config): FastifyServerOptions['logger'] {
  return {
    level: config.LOG_LEVEL,
    redact: { paths: redactPaths, censor: '[redacted]' },
    serializers: {
      req(req) {
        return {
          method: req.method,
          url: scrubUrl(req.url),
          remoteAddress: req.ip,
        }
      },
    },
  }
}
