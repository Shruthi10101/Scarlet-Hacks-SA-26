// Writes the OpenAPI document to docs/openapi.json without a database.
import { writeFileSync } from 'node:fs'
import { buildApp } from '../app/build.js'
import { loadConfig } from '../config/env.js'
import { createDb } from '../lib/db.js'

const config = loadConfig({
  ...process.env,
  DATABASE_URL: process.env.DATABASE_URL ?? 'postgresql://unused@127.0.0.1:1/unused',
  DOCS_ENABLED: 'true',
  LOG_LEVEL: 'silent',
})
// Prisma connects lazily, so no database is contacted.
const app = await buildApp({ config, db: createDb(config.DATABASE_URL, 1), backgroundJobs: false, logger: false })
const spec = app.server.swagger()
const target = new URL('../../../docs/openapi.json', import.meta.url)
writeFileSync(target, JSON.stringify(spec, null, 2) + '\n')
console.log(`Wrote ${Object.keys(spec.paths ?? {}).length} paths to docs/openapi.json`)
await app.close()
