import { z } from 'zod'

const bool = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1')

const csv = z
  .string()
  .transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean))

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    /** Containers set 0.0.0.0; the local default only listens on loopback. */
    HOST: z.string().default('127.0.0.1'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
    DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
    DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(200).default(10),

    /** Comma-separated browser origins allowed by CORS. Empty disables CORS. */
    CORS_ORIGINS: csv.default([]),
    /** Number of trusted reverse proxies in front of the API (ALB = 1). */
    TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),
    DOCS_ENABLED: bool.default(true),

    SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(24 * 30).default(24 * 7),
    SESSION_IDLE_TIMEOUT_MINUTES: z.coerce.number().int().min(5).max(60 * 24 * 30).default(60 * 24),
    ARGON2_MEMORY_KIB: z.coerce.number().int().min(8192).max(1 << 20).default(19456),
    ARGON2_ITERATIONS: z.coerce.number().int().min(1).max(10).default(2),

    RATE_LIMIT_GLOBAL_PER_MINUTE: z.coerce.number().int().min(1).default(600),
    RATE_LIMIT_AUTH_PER_MINUTE: z.coerce.number().int().min(1).default(10),
    RATE_LIMIT_DEVICE_PER_MINUTE: z.coerce.number().int().min(1).default(240),
    /** WebSocket ticket issuance per client; upgrades are allowed at twice this rate. */
    RATE_LIMIT_REALTIME_PER_MINUTE: z.coerce.number().int().min(1).default(30),

    DEVICE_HEARTBEAT_SECONDS: z.coerce.number().int().min(5).max(3600).default(15),
    /** A device is unavailable after this many missed heartbeat intervals. */
    DEVICE_MISSED_HEARTBEATS: z.coerce.number().int().min(2).max(20).default(3),
    AVAILABILITY_SWEEP_SECONDS: z.coerce.number().int().min(1).max(600).default(5),

    /** Accepted clock skew between device and server. */
    CLOCK_SKEW_SECONDS: z.coerce.number().int().min(0).max(3600).default(120),
    /** Buffered observations older than this are rejected as stale. */
    MAX_OBSERVATION_AGE_HOURS: z.coerce.number().int().min(1).max(24 * 14).default(24),
    INGEST_MAX_ITEMS: z.coerce.number().int().min(1).max(5000).default(1000),
    BODY_LIMIT_BYTES: z.coerce.number().int().min(1024).max(16 * 1024 * 1024).default(1024 * 1024),

    REALTIME_TICKET_SECONDS: z.coerce.number().int().min(5).max(300).default(30),
    REALTIME_MAX_CONNECTIONS_PER_ACCOUNT: z.coerce.number().int().min(1).max(100).default(5),
    REALTIME_MAX_SUBSCRIPTIONS: z.coerce.number().int().min(1).max(100).default(20),
    REALTIME_MAX_BUFFERED_BYTES: z.coerce.number().int().min(16 * 1024).default(1024 * 1024),
    REALTIME_PING_SECONDS: z.coerce.number().int().min(5).max(300).default(30),
    /** local: in-process fan-out. postgres: LISTEN/NOTIFY across instances. */
    REALTIME_BUS: z.enum(['local', 'postgres']).default('local'),

    RETENTION_SWEEP_MINUTES: z.coerce.number().int().min(0).max(24 * 60).default(60),
    AUDIT_RETENTION_DAYS: z.coerce.number().int().min(30).max(3650).default(365),
    BACKGROUND_JOBS: bool.default(true),
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV === 'production' && env.ARGON2_MEMORY_KIB < 19456)
      ctx.addIssue({ code: 'custom', path: ['ARGON2_MEMORY_KIB'], message: 'Must be at least 19456 in production' })
  })

export type Config = z.infer<typeof schema>

export class ConfigError extends Error {
  override name = 'ConfigError'
}

/** Parses and validates configuration, failing fast with readable messages. */
export function loadConfig(source: NodeJS.ProcessEnv = process.env): Config {
  const result = schema.safeParse(source)
  if (!result.success) {
    const lines = result.error.issues.map((i) => `  ${i.path.join('.') || '(root)'}: ${i.message}`)
    throw new ConfigError(`Invalid environment configuration:\n${lines.join('\n')}`)
  }
  return Object.freeze(result.data)
}
