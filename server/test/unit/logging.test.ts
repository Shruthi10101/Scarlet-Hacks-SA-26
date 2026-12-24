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

  it('removes invitation tokens, email links, device credentials and new passwords', () => {
    const lines: string[] = []
    const sink = new Writable({ write(chunk, _enc, cb) { lines.push(String(chunk)); cb() } })
    const log = pino({ redact: { paths: redactPaths, censor: '[redacted]' } }, sink)
    log.info({
      body: { inviteToken: 'sri_invite', newPassword: 'new-secret-passphrase', currentPassword: 'old-secret-passphrase' },
      message: { link: 'https://app.test/reset-password#token=spr_reset', to: 'x@y.test' },
      result: { credential: 'scd_device', ticket: 'sct_ticket' },
    })
    const out = lines.join('')
    for (const secret of ['sri_invite', 'new-secret-passphrase', 'old-secret-passphrase', 'spr_reset', 'scd_device', 'sct_ticket']) expect(out).not.toContain(secret)
  })

  it('scrubs query values such as WebSocket tickets from URLs', () => {
    expect(scrubUrl('/v1/realtime?ticket=sct_abc&x=1')).toBe('/v1/realtime?ticket=[redacted]&x=[redacted]')
    expect(scrubUrl('/v1/subjects')).toBe('/v1/subjects')
  })
})
