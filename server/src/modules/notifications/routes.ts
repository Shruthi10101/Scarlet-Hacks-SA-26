import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { requireSubjectRole } from '../../lib/access.js'
import { account, authenticateAccount } from '../../lib/auth.js'
import { badRequest } from '../../lib/errors.js'
import { errorResponses, subjectParams } from '../../lib/schemas.js'
import { typeTag } from '../ingest/contract.js'
import { timezone } from '../subjects/routes.js'
import { defaultPreference } from './preferences.js'

const minutes = z.number().int().min(0).max(1439)
const prefOut = z.object({
  subjectId: z.uuid(),
  enabled: z.boolean(),
  channels: z.array(z.enum(['in_app', 'email'])),
  eventTypes: z.array(z.string()),
  notifyDeviceUnavailable: z.boolean(),
  quietHoursStart: z.number().int().nullable(),
  quietHoursEnd: z.number().int().nullable(),
  timezone: z.string(),
  updatedAt: z.date().nullable(),
})

export async function notificationRoutes(app: FastifyInstance) {
  app.addHook('onRequest', authenticateAccount)
  const r = app.withTypeProvider<ZodTypeProvider>()
  const { db, bus } = app.deps

  r.get(
    '/v1/subjects/:subjectId/notification-preferences',
    {
      schema: {
        tags: ['notifications'],
        summary: 'Your notification preferences for a subject',
        params: subjectParams,
        response: { 200: prefOut, ...errorResponses },
      },
    },
    async (req) => {
      const { accountId } = account(req)
      await requireSubjectRole(db, accountId, req.params.subjectId, 'VIEWER')
      const row = await db.notificationPreference.findUnique({ where: { accountId_subjectId: { accountId, subjectId: req.params.subjectId } } })
      return row
        ? { ...row, channels: row.channels as ('in_app' | 'email')[] }
        : { subjectId: req.params.subjectId, ...defaultPreference, channels: ['in_app' as const], updatedAt: null }
    },
  )

  r.put(
    '/v1/subjects/:subjectId/notification-preferences',
    {
      schema: {
        tags: ['notifications'],
        summary: 'Replace your notification preferences for a subject',
        description:
          'Preferences filter by event type and quiet hours only; there are no score thresholds. ' +
          'Only in-app (WebSocket) delivery is implemented; "email" is stored for a future delivery worker. ' +
          'Notifications are best-effort and must not be relied on for emergencies.',
        params: subjectParams,
        body: z
          .object({
            enabled: z.boolean(),
            channels: z.array(z.enum(['in_app', 'email'])).min(1).max(2).transform((c) => [...new Set(c)]),
            eventTypes: z.array(typeTag).max(50).default([]),
            notifyDeviceUnavailable: z.boolean().default(true),
            quietHoursStart: minutes.nullable().default(null),
            quietHoursEnd: minutes.nullable().default(null),
            timezone: timezone.default('UTC'),
          })
          .strict(),
        response: { 200: prefOut, ...errorResponses },
      },
    },
    async (req) => {
      const { accountId } = account(req)
      const { subjectId } = req.params
      await requireSubjectRole(db, accountId, subjectId, 'VIEWER')
      if ((req.body.quietHoursStart === null) !== (req.body.quietHoursEnd === null))
        throw badRequest('invalid_quiet_hours', 'Set both quietHoursStart and quietHoursEnd, or neither')
      const row = await db.notificationPreference.upsert({
        where: { accountId_subjectId: { accountId, subjectId } },
        create: { accountId, subjectId, ...req.body },
        update: req.body,
      })
      bus.publish({ kind: 'control', action: 'preferences_updated', accountId, subjectId })
      return { ...row, channels: row.channels as ('in_app' | 'email')[] }
    },
  )
}
