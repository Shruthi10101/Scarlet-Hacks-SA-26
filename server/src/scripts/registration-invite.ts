// Creates a single-use registration invite (REGISTRATION_MODE=invite).
//   npm run invite:create -- --email person@example.org --days 7 --note "pilot"
//   node dist/scripts/registration-invite.js --email person@example.org --days 3   (in the container)
// Prints the token once; only its hash is stored.
//
// Tester enrollment (docs/phase-4b-security-hardening.md §5): bind the invite
// with --email and send the token only to that address. Registering with it
// then marks the address verified, because only someone who received that
// email can redeem it. An invite without --email verifies nothing.
import { parseArgs } from 'node:util'
import { loadConfig } from '../config/env.js'
import { createDb } from '../lib/db.js'
import { createRegistrationInvite } from '../modules/auth/invites.js'

const { values } = parseArgs({
  options: {
    email: { type: 'string' },
    days: { type: 'string', default: '7' },
    note: { type: 'string' },
    json: { type: 'boolean', default: false },
  },
})
const days = Number(values.days)
if (!Number.isFinite(days) || days <= 0 || days > 90) {
  console.error('--days must be between 1 and 90')
  process.exit(64)
}
if (values.note && values.note.length > 80) {
  console.error('--note must be at most 80 characters')
  process.exit(64)
}

if (!values.email)
  console.error('Note: no --email given. The account created with this invite will not have a verified email address.')

const config = loadConfig()
const db = createDb(config.DATABASE_URL, 1)
try {
  const invite = await createRegistrationInvite(db, { email: values.email ?? null, days, note: values.note ?? null }, new Date())
  if (values.json) console.log(JSON.stringify({ inviteToken: invite.token, expiresAt: invite.expiresAt, email: invite.email }))
  else {
    console.log(`Registration invite (expires ${invite.expiresAt.toISOString()}${invite.email ? `, only for ${invite.email}` : ''}):`)
    console.log(invite.token)
  }
} finally {
  await db.$disconnect()
}
