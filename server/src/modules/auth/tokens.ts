import type { Deps } from '../../app/context.js'
import type { AccountTokenPurpose } from '../../generated/prisma/client.js'
import { hashToken, newToken } from '../../lib/crypto.js'
import type { Tx } from '../../lib/db.js'
import { badRequest } from '../../lib/errors.js'
import { emailLink, type DeliveryStatus, type EmailTemplate } from '../../lib/mailer.js'

const templateFor: Record<AccountTokenPurpose, EmailTemplate> = { VERIFY_EMAIL: 'verify_email', RESET_PASSWORD: 'reset_password' }

export function ttlMs(deps: Deps, purpose: AccountTokenPurpose): number {
  return purpose === 'VERIFY_EMAIL'
    ? deps.config.EMAIL_VERIFICATION_TTL_HOURS * 3_600_000
    : deps.config.PASSWORD_RESET_TTL_MINUTES * 60_000
}

export interface IssuedToken {
  id: string
  token: string
  expiresAt: Date
  purpose: AccountTokenPurpose
}

/**
 * Issues a single-use token inside the caller's transaction. Earlier live
 * tokens for the same purpose are invalidated (a partial unique index allows
 * only one). Only the hash is stored.
 */
export async function issueAccountToken(deps: Deps, tx: Tx, accountId: string, purpose: AccountTokenPurpose): Promise<IssuedToken> {
  const now = deps.clock.now()
  await tx.accountToken.updateMany({
    where: { accountId, purpose, usedAt: null, invalidatedAt: null },
    data: { invalidatedAt: now },
  })
  const token = newToken(purpose === 'VERIFY_EMAIL' ? 'sev' : 'spr')
  const expiresAt = new Date(now.getTime() + ttlMs(deps, purpose))
  const row = await tx.accountToken.create({ data: { accountId, purpose, tokenHash: hashToken(token), expiresAt, createdAt: now } })
  return { id: row.id, token, expiresAt, purpose }
}

/**
 * Sends the email after the issuing transaction committed. Runs in the
 * background so response time does not reveal whether an account exists;
 * the transport's answer is recorded, never assumed.
 */
export function deliverAccountToken(deps: Deps, to: string, issued: IssuedToken): void {
  const message = { to, template: templateFor[issued.purpose], link: emailLink(deps.config, templateFor[issued.purpose], issued.token), expiresAt: issued.expiresAt }
  const task = (async () => {
    let status: DeliveryStatus
    try {
      status = await deps.mailer.send(message)
    } catch {
      status = 'relay_failed'
    }
    await deps.db.accountToken
      .updateMany({ where: { id: issued.id }, data: { deliveryStatus: status, deliveryUpdatedAt: deps.clock.now() } })
      .catch(() => {})
  })()
  deps.pending.add(task)
  void task.finally(() => deps.pending.delete(task))
}

/** Looks up a live token without consuming it. */
export async function findLiveToken(deps: Deps, token: string, purpose: AccountTokenPurpose) {
  const row = await deps.db.accountToken.findUnique({
    where: { tokenHash: hashToken(token) },
    include: { account: { select: { id: true, email: true } } },
  })
  const now = deps.clock.now()
  if (!row || row.purpose !== purpose || row.usedAt || row.invalidatedAt || row.expiresAt <= now) throw invalidToken()
  return row
}

/** Atomically consumes a live token; exactly one caller can succeed. */
export async function consumeAccountToken(deps: Deps, tx: Tx, token: string, purpose: AccountTokenPurpose): Promise<string> {
  const now = deps.clock.now()
  const rows = await tx.$queryRaw<{ account_id: string }[]>`
    UPDATE "account_tokens" SET "used_at" = ${now}::timestamptz
    WHERE "token_hash" = ${hashToken(token)} AND "purpose" = ${purpose}::"AccountTokenPurpose"
      AND "used_at" IS NULL AND "invalidated_at" IS NULL AND "expires_at" > ${now}::timestamptz
    RETURNING "account_id"`
  if (!rows[0]) throw invalidToken()
  return rows[0].account_id
}

const invalidToken = () => badRequest('invalid_token', 'This link is invalid, expired or has already been used')
