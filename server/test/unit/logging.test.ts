import { Writable } from 'node:stream'
import pino from 'pino'
import { describe, expect, it } from 'vitest'
import { redactPaths, scrubUrl } from '../../src/lib/logger.js'

describe('log redaction', () => {
  it('removes credentials, tokens and observation content', () => {
    const lines: string[] = []
    const sink = new Writable({ write(chunk, _enc, cb) { lines.push(String(chunk)); cb() } })
    const log = pino({ redact: { paths: redactPaths, censor: '[redacted]' } }, sink)
    log.info({
      req: { headers: { authorization: 'Bearer scs_secret', cookie: 'sid=1' } },
      body: { password: 'hunter2hunter2', email: 'a@b.test', token: 'sci_x' },
      item: { features: { movement: 0.123456 }, evidence: { angle: 81.987654 } },
    })
    const out = lines.join('')
    for (const secret of ['scs_secret', 'sid=1', 'hunter2hunter2', 'a@b.test', 'sci_x', '0.123456', '81.987654']) expect(out).not.toContain(secret)
    expect(out).toContain('[redacted]')
  })

  it('scrubs query values such as WebSocket tickets from URLs', () => {
    expect(scrubUrl('/v1/realtime?ticket=sct_abc&x=1')).toBe('/v1/realtime?ticket=[redacted]&x=[redacted]')
    expect(scrubUrl('/v1/subjects')).toBe('/v1/subjects')
  })
})
