import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { requireSubjectRole, requireVerifiedEmail } from '../../lib/access.js'
import { audit } from '../../lib/audit.js'
import { account, authenticateAccount, authenticateDevice, device } from '../../lib/auth.js'
import { hashToken, newToken } from '../../lib/crypto.js'
import type { Tx } from '../../lib/db.js'
import { notFound, quotaExceeded, unauthorized } from '../../lib/errors.js'
import { withSubject } from '../../lib/locks.js'
import { errorResponses, subjectParams, uuid } from '../../lib/schemas.js'
import { deviceRateLimit } from '../ingest/routes.js'
import { availabilityMeaning, effectiveAvailability, recordHeartbeat, staleAfterMs } from './availability.js'

const availability = z.enum(['NEVER_CONNECTED', 'ONLINE', 'UNAVAILABLE', 'REVOKED'])
const tracking = z.enum(['OBSERVED', 'UNAVAILABLE', 'PAUSED', 'IDLE'])

const deviceOut = z.object({
  id: uuid,
  subjectId: uuid,
  name: z.string(),
  platform: z.string(),
  softwareVersion: z.string().nullable(),
  availability,
  meaning: z.string(),
  lastHeartbeatAt: z.date().nullable(),
  trackingState: tracking.nullable(),
  heartbeatIntervalSeconds: z.number().int(),
  credentialExpiresAt: z.date(),
  createdAt: z.date(),
  revokedAt: z.date().nullable(),
})

type DeviceRow = {
  id: string
  subjectId: string
  name: string
  platform: string
  softwareVersion: string | null
  lastHeartbeatAt: Date | null
  lastTrackingState: z.infer<typeof tracking> | null
  heartbeatIntervalSeconds: number
  credentialExpiresAt: Date
  createdAt: Date
  revokedAt: Date | null
}

const credentialOut = z.object({
  credential: z.string().describe('New device credential (scd_…). Shown once.'),
  credentialExpiresAt: z.date(),
})

export async function deviceRoutes(app: FastifyInstance) {
  const { db, clock, config, bus } = app.deps
  const present = (d: DeviceRow) => {
    const a = effectiveAvailability(d, clock.now(), config.DEVICE_MISSED_HEARTBEATS)
    return { ...d, availability: a, meaning: availabilityMeaning[a], trackingState: a === 'ONLINE' ? d.lastTrackingState : null }
  }

  const credentialExpiry = (now: Date) => new Date(now.getTime() + config.DEVICE_CREDENTIAL_TTL_DAYS * 86_400_000)

  /** Locks a device row for a credential change (after the subject lock). */
  async function lockDevice(tx: Tx, deviceId: string, subjectId: string) {
    const rows = await tx.$queryRaw<{ id: string; revoked_at: Date | null }[]>`
      SELECT "id", "revoked_at" FROM "devices" WHERE "id" = ${deviceId}::uuid AND "subject_id" = ${subjectId}::uuid FOR UPDATE`
    if (!rows[0]) throw notFound('Device')
    return rows[0]
  }

  /** Resolves a device and checks the caller's role on its subject. */
  async function authorizeDevice(accountId: string, deviceId: string, role: 'VIEWER' | 'CAREGIVER') {
    const found = await db.device.findUnique({ where: { id: deviceId } })
    if (!found) throw notFound('Device')
    await requireSubjectRole(db, accountId, found.subjectId, role)
    return found
  }

  // ---- Caregiver-facing device management --------------------------------
  app.register(async (scoped) => {
    scoped.addHook('onRequest', authenticateAccount)
    const r = scoped.withTypeProvider<ZodTypeProvider>()

    r.post(
      '/v1/subjects/:subjectId/devices',
      {
        schema: {
          tags: ['devices'],
          summary: 'Register a device and issue its credential (caregiver)',
          description: 'The credential is returned once. The device sends it as `Authorization: Bearer scd_…`.',
          params: subjectParams,
          body: z.object({ name: z.string().trim().min(1).max(80), platform: z.string().trim().min(1).max(40) }),
          response: { 201: z.object({ device: deviceOut, credential: z.string(), credentialExpiresAt: z.date() }), ...errorResponses },
        },
      },
      async (req, reply) => {
        const actor = account(req).accountId
        await requireVerifiedEmail(db, config.REQUIRE_VERIFIED_EMAIL, actor)
        const credential = newToken('scd')
        // Subject locked FOR UPDATE: role re-checked and device quota enforced atomically.
        const created = await withSubject(db, req.params.subjectId, actor, 'CAREGIVER', 'update', async (tx) => {
          const active = await tx.device.count({ where: { subjectId: req.params.subjectId, revokedAt: null } })
          if (active >= config.QUOTA_DEVICES_PER_SUBJECT)
            throw quotaExceeded('devices_per_subject', config.QUOTA_DEVICES_PER_SUBJECT, 'This subject has the maximum number of active devices; revoke one first')
          const row = await tx.device.create({
            data: {
              subjectId: req.params.subjectId,
              name: req.body.name,
              platform: req.body.platform,
              tokenHash: hashToken(credential),
              credentialExpiresAt: credentialExpiry(clock.now()),
              registeredById: actor,
              heartbeatIntervalSeconds: config.DEVICE_HEARTBEAT_SECONDS,
            },
          })
          await audit(tx, { actorType: 'ACCOUNT', actorId: actor, subjectId: row.subjectId, action: 'device.registered', targetType: 'device', targetId: row.id, requestId: req.id })
          return row
        })
        return reply.code(201).send({ device: present(created), credential, credentialExpiresAt: created.credentialExpiresAt })
      },
    )

    r.get(
      '/v1/subjects/:subjectId/devices',
      {
        schema: {
          tags: ['devices'],
          summary: 'List devices with availability',
          params: subjectParams,
          response: { 200: z.object({ devices: z.array(deviceOut) }), ...errorResponses },
        },
      },
      async (req) => {
        await requireSubjectRole(db, account(req).accountId, req.params.subjectId, 'VIEWER')
        const rows = await db.device.findMany({ where: { subjectId: req.params.subjectId }, orderBy: { createdAt: 'asc' } })
        return { devices: rows.map(present) }
      },
    )

    r.get(
      '/v1/devices/:deviceId/status-history',
      {
        schema: {
          tags: ['devices'],
          summary: 'Availability transitions (observation gaps)',
          params: z.object({ deviceId: uuid }),
          querystring: z.object({ limit: z.coerce.number().int().min(1).max(500).default(100) }),
          response: {
            200: z.object({ changes: z.array(z.object({ availability, reason: z.string(), occurredAt: z.date() })) }),
            ...errorResponses,
          },
        },
      },
      async (req) => {
        await authorizeDevice(account(req).accountId, req.params.deviceId, 'VIEWER')
        const changes = await db.deviceStatusChange.findMany({
          where: { deviceId: req.params.deviceId },
          orderBy: { occurredAt: 'desc' },
          take: req.query.limit,
        })
        return { changes }
      },
    )

    r.post(
      '/v1/devices/:deviceId/credential',
      {
        schema: {
          tags: ['devices'],
          summary: 'Replace a device credential (caregiver)',
          description:
            'Use when a credential may be compromised or has expired. The old credential, and any credential still in its ' +
            'rotation grace period, stop working immediately. Devices renew routinely with POST /v1/device/credential.',
          params: z.object({ deviceId: uuid }),
          response: { 200: credentialOut, ...errorResponses },
        },
      },
      async (req) => {
        const actor = account(req).accountId
        const found = await authorizeDevice(actor, req.params.deviceId, 'CAREGIVER')
        const credential = newToken('scd')
        const now = clock.now()
        const credentialExpiresAt = credentialExpiry(now)
        await withSubject(db, found.subjectId, actor, 'CAREGIVER', 'share', async (tx) => {
          const locked = await lockDevice(tx, found.id, found.subjectId)
          if (locked.revoked_at) throw notFound('Active device')
          await tx.device.update({
            where: { id: found.id },
            data: { tokenHash: hashToken(credential), credentialExpiresAt, credentialRotatedAt: now, previousTokenHash: null, previousTokenValidUntil: null },
          })
          await audit(tx, { actorType: 'ACCOUNT', actorId: actor, subjectId: found.subjectId, action: 'device.credential_replaced', targetType: 'device', targetId: found.id, requestId: req.id })
        })
        return { credential, credentialExpiresAt }
      },
    )

    r.delete(
      '/v1/devices/:deviceId',
      {
        schema: {
          tags: ['devices'],
          summary: 'Revoke a device (caregiver)',
          description: 'Invalidates the credential and ends its active session. History is kept until retention or deletion.',
          params: z.object({ deviceId: uuid }),
          response: { 204: z.null(), ...errorResponses },
        },
      },
      async (req, reply) => {
        const actor = account(req).accountId
        const found = await authorizeDevice(actor, req.params.deviceId, 'CAREGIVER')
        const now = clock.now()
        // The device UPDATE waits for in-flight ingestion (FOR SHARE on the device) to commit.
        const revoked = await withSubject(db, found.subjectId, actor, 'CAREGIVER', 'share', async (tx) => {
          const locked = await lockDevice(tx, found.id, found.subjectId)
          if (locked.revoked_at) return false
          await tx.device.update({ where: { id: found.id }, data: { revokedAt: now, availability: 'REVOKED', previousTokenHash: null, previousTokenValidUntil: null } })
          await tx.monitoringSession.updateMany({
            where: { deviceId: found.id, status: 'ACTIVE' },
            data: { status: 'ENDED', endedAt: now, endReason: 'DEVICE_REVOKED' },
          })
          await tx.deviceStatusChange.create({ data: { deviceId: found.id, availability: 'REVOKED', reason: 'revoked', occurredAt: now } })
          await audit(tx, { actorType: 'ACCOUNT', actorId: actor, subjectId: found.subjectId, action: 'device.revoked', targetType: 'device', targetId: found.id, requestId: req.id })
          return true
        })
        if (revoked) {
          bus.publish({
            kind: 'subject',
            subjectId: found.subjectId,
            topic: 'devices',
            type: 'device.availability',
            occurredAt: now.toISOString(),
            payload: { deviceId: found.id, availability: 'REVOKED', reason: 'revoked', meaning: availabilityMeaning.REVOKED },
          })
        }
        return reply.code(204).send(null)
      },
    )
  })

  // ---- Device-facing endpoints --------------------------------------------
  app.register(async (scoped) => {
    scoped.addHook('onRequest', authenticateDevice)
    const r = scoped.withTypeProvider<ZodTypeProvider>()
    const deviceLimit = deviceRateLimit(config.RATE_LIMIT_DEVICE_PER_MINUTE)
    const deviceState = z.object({
      deviceId: uuid,
      subjectId: uuid,
      serverTime: z.date(),
      heartbeatIntervalSeconds: z.number().int(),
      staleAfterSeconds: z.number().int(),
      consent: z.object({ active: z.boolean(), scopes: z.array(z.string()) }),
      activeSessionId: uuid.nullable(),
      credentialExpiresAt: z.date().describe('Rotate with POST /v1/device/credential well before this time'),
    })

    async function state(deviceId: string) {
      const d = await db.device.findUniqueOrThrow({
        where: { id: deviceId },
        include: {
          sessions: { where: { status: 'ACTIVE' }, take: 1, select: { id: true } },
          subject: { select: { consents: { where: { withdrawnAt: null }, take: 1, select: { scopes: true } } } },
        },
      })
      const consent = d.subject.consents[0]
      return {
        deviceId: d.id,
        subjectId: d.subjectId,
        serverTime: clock.now(),
        heartbeatIntervalSeconds: d.heartbeatIntervalSeconds,
        staleAfterSeconds: staleAfterMs(d, config.DEVICE_MISSED_HEARTBEATS) / 1000,
        consent: { active: !!consent, scopes: consent?.scopes ?? [] },
        activeSessionId: d.sessions[0]?.id ?? null,
        credentialExpiresAt: d.credentialExpiresAt,
      }
    }

    r.post(
      '/v1/device/credential',
      {
        config: deviceLimit,
        schema: {
          tags: ['device api'],
          summary: 'Rotate this device credential',
          description:
            'Returns a new credential with a fresh lifetime. The credential used for this call keeps working for ' +
            'DEVICE_CREDENTIAL_ROTATION_GRACE_SECONDS so a lost response can be retried; it can be used to rotate again ' +
            'within that period. Store the new credential before discarding the old one.',
          response: { 200: credentialOut.extend({ previousCredentialValidUntil: z.date().nullable() }), ...errorResponses },
        },
      },
      async (req) => {
        const principal = device(req)
        const now = clock.now()
        const credential = newToken('scd')
        const credentialExpiresAt = credentialExpiry(now)
        const grace = config.DEVICE_CREDENTIAL_ROTATION_GRACE_SECONDS
        const previousValidUntil = await db.$transaction(async (tx) => {
          const rows = await tx.$queryRaw<{ token_hash: string; previous_token_hash: string | null; previous_token_valid_until: Date | null; revoked_at: Date | null }[]>`
            SELECT "token_hash", "previous_token_hash", "previous_token_valid_until", "revoked_at" FROM "devices" WHERE "id" = ${principal.deviceId}::uuid FOR UPDATE`
          const row = rows[0]
          if (!row || row.revoked_at) throw unauthorized('Device credential is invalid or revoked')
          // Retrying with the previous credential replaces the unreceived new one;
          // the previous credential keeps its original grace deadline.
          const keepPrevious = principal.credential === 'previous'
          const previousTokenHash = keepPrevious ? row.previous_token_hash : grace > 0 ? row.token_hash : null
          const previousTokenValidUntil = keepPrevious ? row.previous_token_valid_until : grace > 0 ? new Date(now.getTime() + grace * 1000) : null
          await tx.device.update({
            where: { id: principal.deviceId },
            data: { tokenHash: hashToken(credential), credentialExpiresAt, credentialRotatedAt: now, previousTokenHash, previousTokenValidUntil },
          })
          await audit(tx, { actorType: 'DEVICE', actorId: principal.deviceId, subjectId: principal.subjectId, action: 'device.credential_rotated', targetType: 'device', targetId: principal.deviceId, requestId: req.id })
          return previousTokenValidUntil
        })
        return { credential, credentialExpiresAt, previousCredentialValidUntil: previousValidUntil }
      },
    )

    r.get(
      '/v1/device/me',
      { config: deviceLimit, schema: { tags: ['device api'], summary: 'Device configuration and consent state', response: { 200: deviceState, ...errorResponses } } },
      async (req) => state(device(req).deviceId),
    )

    r.post(
      '/v1/device/heartbeat',
      {
        config: deviceLimit,
        schema: {
          tags: ['device api'],
          summary: 'Report liveness and tracking state',
          description:
            'Server time is recorded, not the device clock. Missing heartbeats mark the device UNAVAILABLE. ' +
            'The response tells the device whether consent is active and which session the server considers active.',
          body: z.object({
            tracking,
            softwareVersion: z.string().trim().min(1).max(40).optional(),
            sentAt: z.iso.datetime({ offset: true }).optional(),
          }),
          response: { 200: deviceState, ...errorResponses },
        },
      },
      async (req) => {
        const principal = device(req)
        const result = await recordHeartbeat(app.deps, principal.deviceId, req.body.tracking, req.body.softwareVersion)
        if (!result) throw notFound('Active device')
        const current = await state(principal.deviceId)
        const now = current.serverTime.toISOString()
        if (result.previous !== 'ONLINE')
          bus.publish({
            kind: 'subject',
            subjectId: principal.subjectId,
            topic: 'devices',
            type: 'device.availability',
            occurredAt: now,
            payload: { deviceId: principal.deviceId, availability: 'ONLINE', previous: result.previous, reason: 'heartbeat', meaning: availabilityMeaning.ONLINE },
          })
        if (result.previous !== 'ONLINE' || result.previousTracking !== req.body.tracking)
          bus.publish({
            kind: 'subject',
            subjectId: principal.subjectId,
            topic: 'status',
            type: 'monitoring.tracking',
            occurredAt: now,
            payload: { deviceId: principal.deviceId, trackingState: req.body.tracking, activeSessionId: current.activeSessionId },
          })
        return current
      },
    )
  })
}
