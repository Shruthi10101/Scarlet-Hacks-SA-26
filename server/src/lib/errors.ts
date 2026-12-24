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
