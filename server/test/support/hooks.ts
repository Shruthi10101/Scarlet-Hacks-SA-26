import type { FastifyBaseLogger } from 'fastify'
import { createDb, type Db } from '../../src/lib/db.js'

/**
 * Deterministic race windows. A hook fires once, before or after the first
 * query whose label matches: model operations are labelled
 * `model.operation` (e.g. `account.findUnique`), raw SQL by its text.
 * Hooks run on the request's own connection/transaction path, so a hook that
 * awaits a competing request reproduces exactly "B happens between A's
 * check and A's write".
 */
export interface QueryHook {
  match: RegExp
  when: 'before' | 'after'
  run: () => Promise<void>
}

export class Hooks {
  private pending: QueryHook[] = []
  readonly seen: string[] = []
  record = false

  on(when: 'before' | 'after', match: RegExp, run: () => Promise<void>) {
    this.pending.push({ when, match, run })
  }

  clear() {
    this.pending = []
  }

  get armed(): number {
    return this.pending.length
  }

  async fire(when: 'before' | 'after', label: string) {
    if (this.record && when === 'before') this.seen.push(label)
    const index = this.pending.findIndex((h) => h.when === when && h.match.test(label))
    if (index < 0) return
    const [hook] = this.pending.splice(index, 1)
    await hook!.run()
  }
}

function sqlText(args: unknown): string {
  const a = args as { sql?: string; strings?: string[] } | [string[] | string, ...unknown[]] | undefined
  if (!a) return ''
  if (Array.isArray(a)) return Array.isArray(a[0]) ? a[0].join('?') : String(a[0])
  return a.sql ?? a.strings?.join('?') ?? ''
}

export function hookedDb(url: string, hooks: Hooks, poolMax = 20): Db {
  const base = createDb(url, poolMax)
  const raw = async ({ args, query }: { args: unknown; query: (a: unknown) => Promise<unknown> }) => {
    const label = sqlText(args).replace(/\s+/g, ' ')
    await hooks.fire('before', label)
    const result = await query(args)
    await hooks.fire('after', label)
    return result
  }
  return base.$extends({
    query: {
      $queryRaw: raw,
      $executeRaw: raw,
      $allModels: {
        async $allOperations({ model, operation, args, query }) {
          const label = `${model.charAt(0).toLowerCase()}${model.slice(1)}.${operation}`
          await hooks.fire('before', label)
          const result = await query(args)
          await hooks.fire('after', label)
          return result
        },
      },
    },
  }) as unknown as Db
}

/** Settles after `ms` with a flag telling whether `promise` finished first. */
export async function finishedWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let done = false
  void promise.then(
    () => (done = true),
    () => (done = true),
  )
  await new Promise((r) => setTimeout(r, ms))
  return done
}

export const silentLog = (() => {
  const log: Record<string, unknown> = { level: 'silent' }
  for (const k of ['info', 'warn', 'error', 'debug', 'fatal', 'trace', 'silent']) log[k] = () => {}
  log.child = () => log
  return log as unknown as FastifyBaseLogger
})()
