import { randomUUID } from 'node:crypto'
import { inject } from 'vitest'
import { buildApp, type App, type BuildOptions } from '../../src/app/build.js'
import { loadConfig } from '../../src/config/env.js'
import { ManualClock } from '../../src/lib/clock.js'
import { memoryMailer } from '../../src/lib/mailer.js'

export interface TestApp extends App {
  clock: ManualClock
  mailer: ReturnType<typeof memoryMailer>
  request<T = any>(method: string, url: string, options?: { token?: string; body?: unknown; headers?: Record<string, string> }): Promise<{ status: number; body: T; headers: Record<string, unknown> }>
}

export function testConfig(overrides: Record<string, string> = {}) {
  return loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: inject('databaseUrl'),
    DATABASE_POOL_MAX: '20',
    LOG_LEVEL: 'silent',
    ARGON2_MEMORY_KIB: '8192',
    ARGON2_ITERATIONS: '1',
    RATE_LIMIT_GLOBAL_PER_MINUTE: '100000',
    RATE_LIMIT_AUTH_PER_MINUTE: '100000',
    RATE_LIMIT_DEVICE_PER_MINUTE: '100000',
    BACKGROUND_JOBS: 'false',
    DOCS_ENABLED: 'false',
    ...overrides,
  })
}

export async function createTestApp(
  overrides: Record<string, string> = {},
  options: Partial<BuildOptions> = {},
): Promise<TestApp> {
  const clock = new ManualClock(new Date())
  const mailer = memoryMailer()
  const app = await buildApp({ config: testConfig(overrides), clock, mailer, backgroundJobs: false, logger: false, ...options })
  return Object.assign(app, {
    clock,
    mailer,
    async request(method: string, url: string, opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {}) {
      const res = await app.server.inject({
        method: method as 'GET',
        url,
        headers: { ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}), ...opts.headers },
        ...(opts.body === undefined ? {} : { payload: opts.body as object }),
      })
      const text = res.body
      return { status: res.statusCode, body: text ? JSON.parse(text) : null, headers: res.headers }
    },
  })
}

export const uniqueEmail = () => `user-${randomUUID()}@example.test`
export const PASSWORD = 'correct horse battery staple'

export async function registerUser(app: TestApp, name = 'Test Caregiver') {
  const email = uniqueEmail()
  const res = await app.request('POST', '/v1/auth/register', { body: { email, password: PASSWORD, displayName: name } })
  if (res.status !== 201) throw new Error(`register failed: ${res.status} ${JSON.stringify(res.body)}`)
  return { email, token: res.body.session.token as string, accountId: res.body.account.id as string }
}

export const allScopes = ['derived_observations', 'model_predictions', 'behavioral_events', 'baseline_snapshots']

export async function createSubject(app: TestApp, token: string, options: { consent?: boolean; scopes?: string[] } = {}) {
  const subject = await app.request('POST', '/v1/subjects', { token, body: { displayName: 'Resident A' } })
  if (subject.status !== 201) throw new Error(`subject failed: ${JSON.stringify(subject.body)}`)
  let consentId: string | null = null
  if (options.consent !== false) {
    const consent = await app.request('POST', `/v1/subjects/${subject.body.id}/consents`, {
      token,
      body: { basis: 'SELF', policyVersion: 'test-1', scopes: options.scopes ?? allScopes, attestation: true },
    })
    if (consent.status !== 201) throw new Error(`consent failed: ${JSON.stringify(consent.body)}`)
    consentId = consent.body.id
  }
  return { subjectId: subject.body.id as string, consentId }
}

export async function registerDevice(app: TestApp, token: string, subjectId: string) {
  const res = await app.request('POST', `/v1/subjects/${subjectId}/devices`, { token, body: { name: 'Living room tablet', platform: 'web' } })
  if (res.status !== 201) throw new Error(`device failed: ${JSON.stringify(res.body)}`)
  return { deviceId: res.body.device.id as string, credential: res.body.credential as string }
}

export async function startSession(app: TestApp, credential: string, clientSessionId = randomUUID()) {
  const res = await app.request('POST', '/v1/device/sessions', { token: credential, body: { clientSessionId, sourceKind: 'camera' } })
  if (res.status !== 201 && res.status !== 200) throw new Error(`session failed: ${JSON.stringify(res.body)}`)
  return res.body.id as string
}

/** Owner + consented subject + registered device + active session. */
export async function monitoredSubject(app: TestApp, options: { scopes?: string[] } = {}) {
  const owner = await registerUser(app, 'Owner')
  const { subjectId, consentId } = await createSubject(app, owner.token, options)
  const device = await registerDevice(app, owner.token, subjectId)
  await app.request('POST', '/v1/device/heartbeat', { token: device.credential, body: { tracking: 'OBSERVED' } })
  const sessionId = await startSession(app, device.credential)
  return { owner, subjectId, consentId: consentId!, device, sessionId }
}
