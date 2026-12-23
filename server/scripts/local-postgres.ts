// Starts a persistent local PostgreSQL for development without Docker.
//   npm run db:local
// Data lives in server/.local/postgres (git-ignored). Ctrl-C stops it.
import { resolve } from 'node:path'
import { migrate, startCluster } from './embedded.js'

const port = Number(process.env.LOCAL_PG_PORT ?? 54329)
const cluster = await startCluster({ dir: resolve('.local/postgres'), port, persistent: true })
for (const name of ['signalcare', 'signalcare_test']) await cluster.createDatabase(name)
await migrate(cluster.url('signalcare'))
console.log(`PostgreSQL ready on 127.0.0.1:${port}`)
console.log(`DATABASE_URL=${cluster.url('signalcare')}`)
console.log(`TEST_DATABASE_URL=${cluster.url('signalcare_test')}`)
const shutdown = async () => {
  await cluster.stop()
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
setInterval(() => {}, 1 << 30)
