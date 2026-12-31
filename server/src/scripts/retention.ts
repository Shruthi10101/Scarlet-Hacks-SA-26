// Runs the retention purge once (e.g. from a scheduled ECS task).
import { buildApp } from '../app/build.js'
import { loadConfig } from '../config/env.js'
import { purgeExpired } from '../modules/privacy/service.js'

const app = await buildApp({ config: loadConfig(), backgroundJobs: false })
try {
  console.log(JSON.stringify(await purgeExpired(app.deps)))
} finally {
  await app.close()
}
