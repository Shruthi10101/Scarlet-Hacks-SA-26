/** Error with a stable machine-readable code that is safe to show clients. */
export class AppError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message)
    this.name = 'AppError'
  }
}

export const badRequest = (code: string, message: string, details?: unknown) =>
  new AppError(400, code, message, details)
export const unauthorized = (message = 'Authentication required') =>
  new AppError(401, 'unauthorized', message)
export const forbidden = (message = 'You do not have permission for this action') =>
  new AppError(403, 'forbidden', message)
/** Also used when a caller lacks access, so resource existence is not revealed. */
export const notFound = (resource = 'Resource') => new AppError(404, 'not_found', `${resource} not found`)
export const conflict = (code: string, message: string, details?: unknown) =>
  new AppError(409, code, message, details)
export const unprocessable = (code: string, message: string, details?: unknown) =>
  new AppError(422, code, message, details)
/** 429 with a Retry-After hint in seconds. */
export const tooManyRequests = (code: string, message: string, retryAfterSeconds: number) =>
  new AppError(429, code, message, { retryAfterSeconds: Math.max(1, Math.ceil(retryAfterSeconds)) })
export const serviceUnavailable = (code: string, message: string, retryAfterSeconds = 1) =>
  new AppError(503, code, message, { retryAfterSeconds })
/** A configured limit was reached (subjects, devices, members, daily ingestion). */
export const quotaExceeded = (quota: string, limit: number, message: string) =>
  new AppError(409, 'quota_exceeded', message, { quota, limit })

/** Prisma / PostgreSQL unique violation. */
export function isUniqueViolation(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const e = error as { code?: unknown; cause?: { code?: unknown }; message?: unknown }
  return (
    e.code === 'P2002' ||
    e.code === '23505' ||
    e.cause?.code === '23505' ||
    (typeof e.message === 'string' && e.message.includes('23505'))
  )
}

/** PostgreSQL foreign-key violation: the parent row disappeared concurrently. */
export function isForeignKeyViolation(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const e = error as { code?: unknown; cause?: { code?: unknown; originalCode?: unknown }; message?: unknown }
  return (
    e.code === 'P2003' ||
    e.code === '23503' ||
    e.cause?.code === '23503' ||
    e.cause?.originalCode === '23503' ||
    (typeof e.message === 'string' && e.message.includes('23503'))
  )
}

/** Deadlock or serialization failure: safe for the client to retry. */
export function isRetryableTransactionError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const e = error as { code?: unknown; cause?: { code?: unknown; originalCode?: unknown }; message?: unknown }
  const codes = ['40P01', '40001']
  return (
    e.code === 'P2034' ||
    codes.includes(String(e.code)) ||
    codes.includes(String(e.cause?.code)) ||
    codes.includes(String(e.cause?.originalCode)) ||
    (typeof e.message === 'string' && codes.some((c) => (e.message as string).includes(c)))
  )
}
