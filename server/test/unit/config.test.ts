import { describe, expect, it } from 'vitest'
import { ConfigError, loadConfig } from '../../src/config/env.js'

describe('environment configuration', () => {
  it('applies defaults', () => {
    const c = loadConfig({ DATABASE_URL: 'postgresql://u:p@localhost:5432/db' })
    expect(c.PORT).toBe(3000)
    expect(c.ARGON2_MEMORY_KIB).toBe(19456)
    expect(c.CORS_ORIGINS).toEqual([])
    expect(Object.isFrozen(c)).toBe(true)
  })

  it('fails fast with readable messages', () => {
    expect(() => loadConfig({ DATABASE_URL: 'mysql://x', PORT: 'abc' })).toThrow(ConfigError)
    try {
      loadConfig({ PORT: '70000' })
    } catch (error) {
      expect(String(error)).toMatch(/DATABASE_URL/)
      expect(String(error)).toMatch(/PORT/)
    }
  })

  it('enforces production password-hashing minimums', () => {
    expect(() => loadConfig({ NODE_ENV: 'production', DATABASE_URL: 'postgres://h/db', ARGON2_MEMORY_KIB: '8192' })).toThrow(/ARGON2_MEMORY_KIB/)
  })

  it('parses lists and booleans', () => {
    const c = loadConfig({ DATABASE_URL: 'postgres://h/db', CORS_ORIGINS: 'https://a.test, https://b.test', DOCS_ENABLED: 'false' })
    expect(c.CORS_ORIGINS).toEqual(['https://a.test', 'https://b.test'])
    expect(c.DOCS_ENABLED).toBe(false)
  })
})
