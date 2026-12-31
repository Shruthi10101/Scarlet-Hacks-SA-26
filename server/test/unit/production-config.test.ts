import { describe, expect, it } from 'vitest'
import { ConfigError, loadConfig } from '../../src/config/env.js'

/** A production configuration that passes every check; each test breaks one rule. */
const production = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgresql://app:secret@db.internal:5432/signalcare?sslmode=verify-full&sslrootcert=/etc/ssl/rds-ca.pem',
  REALTIME_BUS: 'postgres',
  TRUST_PROXY_HOPS: '1',
  CORS_ORIGINS: 'https://app.example.org',
}

const problemsOf = (overrides: Record<string, string | undefined>) => {
  try {
    loadConfig({ ...production, ...overrides } as NodeJS.ProcessEnv)
    return ''
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError)
    return String(error)
  }
}

describe('production configuration validation', () => {
  it('accepts a complete production configuration with safe defaults', () => {
    const c = loadConfig(production)
    expect(c.DOCS_ENABLED).toBe(false)
    expect(c.REGISTRATION_MODE).toBe('invite')
    expect(c.EMAIL_TRANSPORT).toBe('none')
    expect(c.REQUIRE_VERIFIED_EMAIL).toBe(false)
    expect(c.ALLOW_OWNER_INVITATIONS).toBe(false)
  })

  it('allows required verification without an email relay only when registration is invite-only or closed', () => {
    // Email-bound registration invites are then the way addresses are verified.
    expect(problemsOf({ REQUIRE_VERIFIED_EMAIL: 'true' })).toBe('')
    expect(problemsOf({ REQUIRE_VERIFIED_EMAIL: 'true', REGISTRATION_MODE: 'closed' })).toBe('')
    expect(problemsOf({ REQUIRE_VERIFIED_EMAIL: 'true', REGISTRATION_MODE: 'open' })).toMatch(/REQUIRE_VERIFIED_EMAIL=true with REGISTRATION_MODE=open/)
  })

  it('keeps development defaults convenient', () => {
    const c = loadConfig({ DATABASE_URL: 'postgresql://u:p@localhost:5432/db' })
    expect(c.DOCS_ENABLED).toBe(true)
    expect(c.REGISTRATION_MODE).toBe('open')
  })

  it('requires verified TLS to the database unless plaintext is explicitly allowed', () => {
    expect(problemsOf({ DATABASE_URL: 'postgresql://app:secret@db.internal:5432/signalcare' })).toMatch(/sslmode=verify-full/)
    expect(problemsOf({ DATABASE_URL: 'postgresql://app:secret@db.internal:5432/signalcare?sslmode=require' })).toMatch(/sslmode=verify-full/)
    expect(problemsOf({ DATABASE_URL: 'postgresql://a:b@h/db?sslmode=verify-full&uselibpqcompat=true' })).toMatch(/uselibpqcompat/)
    expect(problemsOf({ DATABASE_URL: 'postgresql://app:secret@db:5432/signalcare', ALLOW_PLAINTEXT_DATABASE: 'true' })).toBe('')
  })

  it('requires the realtime bus and proxy trust to be chosen explicitly', () => {
    expect(problemsOf({ REALTIME_BUS: undefined })).toMatch(/REALTIME_BUS/)
    expect(problemsOf({ TRUST_PROXY_HOPS: undefined })).toMatch(/TRUST_PROXY_HOPS/)
    expect(problemsOf({ TRUST_PROXY_HOPS: '0', REALTIME_BUS: 'local' })).toBe('')
  })

  it('refuses development email, insecure URLs and open registration without verification', () => {
    expect(problemsOf({ EMAIL_TRANSPORT: 'console', APP_BASE_URL: 'https://app.example.org' })).toMatch(/console/)
    expect(problemsOf({ CORS_ORIGINS: 'http://app.example.org' })).toMatch(/https/)
    expect(problemsOf({ CORS_ORIGINS: 'http://localhost:5173' })).toBe('')
    expect(
      problemsOf({ EMAIL_TRANSPORT: 'webhook', EMAIL_WEBHOOK_URL: 'http://relay.internal/send', EMAIL_WEBHOOK_SECRET: 'x'.repeat(32), APP_BASE_URL: 'https://app.example.org' }),
    ).toMatch(/EMAIL_WEBHOOK_URL/)
    expect(problemsOf({ REGISTRATION_MODE: 'open' })).toMatch(/REGISTRATION_MODE=open/)
    expect(
      problemsOf({
        REGISTRATION_MODE: 'open',
        REQUIRE_VERIFIED_EMAIL: 'true',
        EMAIL_TRANSPORT: 'webhook',
        EMAIL_WEBHOOK_URL: 'https://relay.internal/send',
        EMAIL_WEBHOOK_SECRET: 'x'.repeat(32),
        APP_BASE_URL: 'https://app.example.org',
      }),
    ).toBe('')
  })

  it('checks email settings in every environment', () => {
    const dev = { DATABASE_URL: 'postgresql://u:p@localhost:5432/db' }
    expect(() => loadConfig({ ...dev, EMAIL_TRANSPORT: 'webhook' })).toThrow(/EMAIL_WEBHOOK_URL/)
    expect(() => loadConfig({ ...dev, EMAIL_TRANSPORT: 'console' })).toThrow(/APP_BASE_URL/)
    expect(() => loadConfig({ ...dev, REQUIRE_VERIFIED_EMAIL: 'true' })).toThrow(/REQUIRE_VERIFIED_EMAIL/)
    expect(() => loadConfig({ ...dev, AUTH_LOCKOUT_BASE_SECONDS: '600', AUTH_LOCKOUT_MAX_SECONDS: '60' })).toThrow(/AUTH_LOCKOUT_MAX_SECONDS/)
  })

  it('allows enabling the docs explicitly', () => {
    expect(loadConfig({ ...production, DOCS_ENABLED: 'true' }).DOCS_ENABLED).toBe(true)
  })
})
