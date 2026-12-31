import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestProject } from 'vitest/node'
import { freePort, migrate, startCluster, type EmbeddedCluster } from '../../scripts/embedded.js'

declare module 'vitest' {
  export interface ProvidedContext {
    databaseUrl: string
  }
}

let cluster: EmbeddedCluster | undefined
let dir: string | undefined

/**
 * Integration tests run against real PostgreSQL. CI provides TEST_DATABASE_URL
 * (a postgres service container); locally an embedded PostgreSQL 18 cluster is
 * started in a temporary directory and removed afterwards.
 */
export default async function setup(project: TestProject) {
  let url = process.env.TEST_DATABASE_URL
  if (!url) {
    dir = mkdtempSync(join(tmpdir(), 'signalcare-pg-'))
    cluster = await startCluster({ dir, port: await freePort(), persistent: false })
    await cluster.createDatabase('signalcare_test')
    url = cluster.url('signalcare_test')
  }
  await migrate(url)
  project.provide('databaseUrl', url)
  return async () => {
    await cluster?.stop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
}
