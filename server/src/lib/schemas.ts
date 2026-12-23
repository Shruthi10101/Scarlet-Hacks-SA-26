import { z } from 'zod'

export const uuid = z.uuid()
export const errorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    requestId: z.string().optional(),
    details: z.unknown().optional(),
  }),
})

export const subjectParams = z.object({ subjectId: uuid })
export const limit = z.coerce.number().int().min(1).max(200).default(50)

/** Keyset cursor over (timestamp, id), newest first. */
export const cursorSchema = z
  .string()
  .max(200)
  .transform((value, ctx) => {
    try {
      const [time, id] = Buffer.from(value, 'base64url').toString('utf8').split('|')
      const date = new Date(time ?? '')
      if (Number.isNaN(date.getTime()) || !z.uuid().safeParse(id).success) throw new Error()
      return { time: date, id: id as string }
    } catch {
      ctx.addIssue({ code: 'custom', message: 'Invalid cursor' })
      return z.NEVER
    }
  })

export function encodeCursor(time: Date, id: string): string {
  return Buffer.from(`${time.toISOString()}|${id}`, 'utf8').toString('base64url')
}

export const timeRange = {
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
}

export const errorResponses = {
  400: errorSchema,
  401: errorSchema,
  403: errorSchema,
  404: errorSchema,
  409: errorSchema,
  422: errorSchema,
  429: errorSchema,
}
