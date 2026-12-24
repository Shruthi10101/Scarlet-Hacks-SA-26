import { z } from 'zod'

const bool = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1')

const csv = z
  .string()
  .transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean))

const int = (min: number, max: number) => z.coerce.number().int().min(min).max(max)

export const registrationModes = ['closed', 'invite', 'open'] as const
export const emailTransports = ['none', 'console', 'webhook'] as const

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  /** Containers set 0.0.0.0; the local default only listens on loopback. */
  HOST: z.string().default('127.0.0.1'),
  PORT: int(1, 65535).default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  /**
   * PostgreSQL URL. TLS is configured in the URL itself so that the API and
   * `prisma migrate` agree: `?sslmode=verify-full&sslrootcert=/path/ca.pem`.
   */
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  DATABASE_POOL_MAX: int(1, 200).default(10),
  /** Production refuses a DATABASE_URL without sslmode=verify-full unless this is set (local Compose only). */
  ALLOW_PLAINTEXT_DATABASE: bool.default(false),

  /** Comma-separated browser origins allowed by CORS. Empty disables CORS. */
  CORS_ORIGINS: csv.default([]),
  /** Number of trusted reverse proxies in front of the API (ALB = 1). Must be explicit in production. */
  TRUST_PROXY_HOPS: int(0, 5).default(0),
  /** Swagger UI at /docs. Defaults to off in production. */
  DOCS_ENABLED: bool.optional(),

  SESSION_TTL_HOURS: int(1, 24 * 30).default(24 * 7),
  SESSION_IDLE_TIMEOUT_MINUTES: int(5, 60 * 24 * 30).default(60 * 24),
  ARGON2_MEMORY_KIB: int(8192, 1 << 20).default(19456),
  ARGON2_ITERATIONS: int(1, 10).default(2),
  /** Password hashes computed at once; further requests queue. */
  PASSWORD_HASH_CONCURRENCY: int(1, 64).default(4),
  /** Queued password hashes beyond which requests are refused with 503. */
  PASSWORD_HASH_QUEUE: int(0, 10_000).default(32),

  /** Consecutive failed logins for one email before a temporary lock. */
  AUTH_LOCKOUT_THRESHOLD: int(1, 100).default(5),
  AUTH_LOCKOUT_WINDOW_MINUTES: int(1, 24 * 60).default(15),
  /** First lock duration; doubles with each further failure while counting, up to the maximum. */
  AUTH_LOCKOUT_BASE_SECONDS: int(1, 3600).default(60),
  AUTH_LOCKOUT_MAX_SECONDS: int(1, 24 * 3600).default(900),

  /** closed: no sign-ups. invite: a registration or caregiver invitation is required. open: anyone. */
  REGISTRATION_MODE: z.enum(registrationModes).optional(),
  /** Upper bound on accounts for a controlled beta. 0 means unlimited. */
  MAX_ACCOUNTS: int(0, 10_000_000).default(0),
  /**
   * Creating subjects and registering devices require a verified email. An
   * address is verified by a link sent through EMAIL_TRANSPORT or by
   * registering with a registration invite bound to that address.
   */
  REQUIRE_VERIFIED_EMAIL: bool.default(false),
  /**
   * Caregiver invitations are bearer links. When false (the default) they
   * cannot grant OWNER, neither at creation nor at redemption; owners add a
   * member first and then promote that known account.
   */
  ALLOW_OWNER_INVITATIONS: bool.default(false),

  EMAIL_TRANSPORT: z.enum(emailTransports).default('none'),
  /** HTTPS endpoint of an operator-run relay that sends the email (provider-independent). */
  EMAIL_WEBHOOK_URL: z.url({ protocol: /^https?$/ }).optional(),
  /** HMAC-SHA256 key for the X-SignalCare-Signature header sent to the relay. */
  EMAIL_WEBHOOK_SECRET: z.string().min(32).optional(),
  /** Frontend origin used to build links in emails. */
  APP_BASE_URL: z.url({ protocol: /^https?$/ }).optional(),
  EMAIL_VERIFY_PATH: z.string().regex(/^\/[A-Za-z0-9/_-]*$/).default('/verify-email'),
  PASSWORD_RESET_PATH: z.string().regex(/^\/[A-Za-z0-9/_-]*$/).default('/reset-password'),
  EMAIL_VERIFICATION_TTL_HOURS: int(1, 24 * 7).default(24),
  PASSWORD_RESET_TTL_MINUTES: int(5, 24 * 60).default(30),

  QUOTA_SUBJECTS_PER_ACCOUNT: int(1, 100_000).default(10),
  QUOTA_DEVICES_PER_SUBJECT: int(1, 1000).default(5),
  QUOTA_MEMBERS_PER_SUBJECT: int(1, 1000).default(20),
  QUOTA_PENDING_INVITATIONS_PER_SUBJECT: int(1, 1000).default(20),
  /** Accepted observations + predictions + events per device per UTC day. */
  QUOTA_INGEST_RECORDS_PER_DEVICE_PER_DAY: int(1, 100_000_000).default(50_000),

  RATE_LIMIT_GLOBAL_PER_MINUTE: z.coerce.number().int().min(1).default(600),
  RATE_LIMIT_AUTH_PER_MINUTE: z.coerce.number().int().min(1).default(10),
  RATE_LIMIT_DEVICE_PER_MINUTE: z.coerce.number().int().min(1).default(240),
  /** WebSocket ticket issuance per client; upgrades are allowed at twice this rate. */
  RATE_LIMIT_REALTIME_PER_MINUTE: z.coerce.number().int().min(1).default(30),

  DEVICE_HEARTBEAT_SECONDS: int(5, 3600).default(15),
  /** A device is unavailable after this many missed heartbeat intervals. */
  DEVICE_MISSED_HEARTBEATS: int(2, 20).default(3),
  AVAILABILITY_SWEEP_SECONDS: int(1, 600).default(5),
  /** Lifetime of a device credential from issue or rotation. */
  DEVICE_CREDENTIAL_TTL_DAYS: int(1, 365).default(90),
  /** After a device rotates its own credential, the previous one stays valid this long. */
  DEVICE_CREDENTIAL_ROTATION_GRACE_SECONDS: int(0, 3600).default(300),

  /** Accepted clock skew between device and server. */
  CLOCK_SKEW_SECONDS: int(0, 3600).default(120),
  /** Buffered observations older than this are rejected as stale. */
  MAX_OBSERVATION_AGE_HOURS: int(1, 24 * 14).default(24),
  INGEST_MAX_ITEMS: int(1, 5000).default(1000),
  BODY_LIMIT_BYTES: int(1024, 16 * 1024 * 1024).default(1024 * 1024),

  REALTIME_TICKET_SECONDS: int(5, 300).default(30),
  REALTIME_MAX_CONNECTIONS_PER_ACCOUNT: int(1, 100).default(5),
  REALTIME_MAX_SUBSCRIPTIONS: int(1, 100).default(20),
  REALTIME_MAX_BUFFERED_BYTES: z.coerce.number().int().min(16 * 1024).default(1024 * 1024),
  REALTIME_PING_SECONDS: int(5, 300).default(30),
  /** Re-checks sessions and memberships of open WebSockets this often. */
  REALTIME_REVALIDATE_SECONDS: int(5, 600).default(30),
  /** local: in-process fan-out. postgres: LISTEN/NOTIFY across instances. Must be explicit in production. */
  REALTIME_BUS: z.enum(['local', 'postgres']).default('local'),

  RETENTION_SWEEP_MINUTES: int(0, 24 * 60).default(60),
  AUDIT_RETENTION_DAYS: int(30, 3650).default(365),
  BACKGROUND_JOBS: bool.default(true),
})

type Parsed = z.infer<typeof schema>
export type Config = Omit<Parsed, 'DOCS_ENABLED' | 'REGISTRATION_MODE'> & {
  DOCS_ENABLED: boolean
  REGISTRATION_MODE: (typeof registrationModes)[number]
}

export class ConfigError extends Error {
  override name = 'ConfigError'
}

const isOrigin = (value: string) => {
  try {
    const u = new URL(value)
    return u.origin === value && (u.protocol === 'https:' || u.protocol === 'http:')
  } catch {
    return false
  }
}

/** Rules that depend on several variables or on whether a variable was set explicitly. */
/** http://localhost, 127.0.0.1 or [::1]: pages that can only be served from the user's own machine (local Compose stack). */
function isLoopbackOrigin(origin: string): boolean {
  const { hostname } = new URL(origin)
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
}

function crossChecks(env: Parsed, source: NodeJS.ProcessEnv): string[] {
  const problems: string[] = []
  const production = env.NODE_ENV === 'production'
  const explicit = (name: string) => source[name] !== undefined && source[name] !== ''

  for (const origin of env.CORS_ORIGINS) {
    if (!isOrigin(origin)) problems.push(`CORS_ORIGINS: "${origin}" is not an origin (scheme://host[:port], no path or wildcard)`)
    else if (production && !origin.startsWith('https://') && !isLoopbackOrigin(origin))
      problems.push(`CORS_ORIGINS: "${origin}" must use https in production (http is allowed only for localhost)`)
  }
  if (env.EMAIL_TRANSPORT === 'webhook' && (!env.EMAIL_WEBHOOK_URL || !env.EMAIL_WEBHOOK_SECRET))
    problems.push('EMAIL_TRANSPORT=webhook requires EMAIL_WEBHOOK_URL and EMAIL_WEBHOOK_SECRET')
  if (env.EMAIL_TRANSPORT !== 'none' && !env.APP_BASE_URL) problems.push('APP_BASE_URL is required when EMAIL_TRANSPORT is not none')
  const registrationMode = env.REGISTRATION_MODE ?? (production ? 'invite' : 'open')
  // Without a transport the only way to verify is an email-bound registration
  // invite, which open registration does not use.
  if (env.REQUIRE_VERIFIED_EMAIL && env.EMAIL_TRANSPORT === 'none' && registrationMode === 'open')
    problems.push('REQUIRE_VERIFIED_EMAIL=true with REGISTRATION_MODE=open needs an EMAIL_TRANSPORT that can deliver verification emails')
  if (env.AUTH_LOCKOUT_MAX_SECONDS < env.AUTH_LOCKOUT_BASE_SECONDS)
    problems.push('AUTH_LOCKOUT_MAX_SECONDS must be at least AUTH_LOCKOUT_BASE_SECONDS')

  if (production) {
    if (env.ARGON2_MEMORY_KIB < 19456) problems.push('ARGON2_MEMORY_KIB: must be at least 19456 in production')
    const url = new URL(env.DATABASE_URL)
    const sslmode = url.searchParams.get('sslmode')
    if (sslmode !== 'verify-full' && !env.ALLOW_PLAINTEXT_DATABASE)
      problems.push('DATABASE_URL: production requires sslmode=verify-full (with sslrootcert for a private CA such as Amazon RDS)')
    if (url.searchParams.has('uselibpqcompat')) problems.push('DATABASE_URL: uselibpqcompat is not supported; use sslmode=verify-full')
    if (!explicit('REALTIME_BUS')) problems.push('REALTIME_BUS: must be set explicitly in production (postgres for more than one instance)')
    if (!explicit('TRUST_PROXY_HOPS')) problems.push('TRUST_PROXY_HOPS: must be set explicitly in production (1 behind a single load balancer)')
    if (env.EMAIL_TRANSPORT === 'console') problems.push('EMAIL_TRANSPORT=console prints tokens and is not allowed in production')
    if (env.EMAIL_WEBHOOK_URL && !env.EMAIL_WEBHOOK_URL.startsWith('https://')) problems.push('EMAIL_WEBHOOK_URL: must use https in production')
    if (env.APP_BASE_URL && !env.APP_BASE_URL.startsWith('https://')) problems.push('APP_BASE_URL: must use https in production')
    if (registrationMode === 'open' && (env.EMAIL_TRANSPORT !== 'webhook' || !env.REQUIRE_VERIFIED_EMAIL))
      problems.push('REGISTRATION_MODE=open requires EMAIL_TRANSPORT=webhook and REQUIRE_VERIFIED_EMAIL=true in production')
  }
  return problems
}

/** Parses and validates configuration, failing fast with readable messages. */
export function loadConfig(source: NodeJS.ProcessEnv = process.env): Config {
  const result = schema.safeParse(source)
  if (!result.success) {
    const lines = result.error.issues.map((i) => `  ${i.path.join('.') || '(root)'}: ${i.message}`)
    throw new ConfigError(`Invalid environment configuration:\n${lines.join('\n')}`)
  }
  const env = result.data
  const problems = crossChecks(env, source)
  if (problems.length) throw new ConfigError(`Invalid environment configuration:\n${problems.map((p) => `  ${p}`).join('\n')}`)
  const production = env.NODE_ENV === 'production'
  return Object.freeze({
    ...env,
    DOCS_ENABLED: env.DOCS_ENABLED ?? !production,
    // Hosted releases start invite-only until email delivery and account recovery are verified.
    REGISTRATION_MODE: env.REGISTRATION_MODE ?? (production ? 'invite' : 'open'),
  })
}
