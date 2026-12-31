import { buildApp } from './app/build.js'
import { ConfigError, loadConfig } from './config/env.js'

try {
  const config = loadConfig()
  const app = await buildApp({ config })
  await app.server.listen({ host: config.HOST, port: config.PORT })

  let closing = false
  const shutdown = async (signal: string) => {
    if (closing) return
    closing = true
    app.server.log.info({ signal }, 'shutting down')
    const force = setTimeout(() => process.exit(1), 10_000)
    force.unref()
    await app.close()
    process.exit(0)
  }
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  process.on('SIGINT', () => void shutdown('SIGINT'))
} catch (error) {
  if (error instanceof ConfigError) {
    console.error(error.message)
    process.exit(78)
  }
  throw error
}
