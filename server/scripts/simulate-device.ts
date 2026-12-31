// Streams SYNTHETIC heartbeats and Phase 2-shaped window observations to a
// running API, so the realtime UI can be demonstrated without a camera.
//   SIGNALCARE_DEVICE_TOKEN=scd_... npx tsx scripts/simulate-device.ts [baseUrl]
// Use only with demo/test subjects that have active consent.
import { randomUUID } from 'node:crypto'

const base = process.argv[2] ?? 'http://127.0.0.1:3000'
const token = process.env.SIGNALCARE_DEVICE_TOKEN
if (!token) throw new Error('Set SIGNALCARE_DEVICE_TOKEN to a device credential')
const windowSeconds = Number(process.env.WINDOW_SECONDS ?? 5)

async function call(path: string, body: unknown): Promise<any> {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const json = await res.json()
  if (!res.ok) throw new Error(`${path} ${res.status} ${JSON.stringify(json)}`)
  return json
}

await call('/v1/device/heartbeat', { tracking: 'OBSERVED', softwareVersion: 'simulator-0.4.0' })
const session = await call('/v1/device/sessions', { clientSessionId: randomUUID(), sourceKind: 'synthetic' })
console.log(`session ${session.id}; sending a ${windowSeconds}s window every ${windowSeconds}s (Ctrl-C to stop)`)
let i = 0
const timer = setInterval(async () => {
  const endedAt = new Date()
  const movement = Math.max(0, 0.2 + Math.sin(i++ / 10) * 0.15)
  try {
    await call('/v1/device/heartbeat', { tracking: 'OBSERVED' })
    const result = await call('/v1/device/ingest', {
      contractVersion: '1.0',
      batchId: randomUUID(),
      sessionId: session.id,
      observations: [
        {
          observationId: randomUUID(),
          featureSchemaVersion: 'signalcare.window.v1',
          startedAt: new Date(endedAt.getTime() - windowSeconds * 1000).toISOString(),
          endedAt: endedAt.toISOString(),
          coverage: 0.95,
          trackingQuality: 0.85,
          features: {
            windowSeconds,
            activeSeconds: windowSeconds * 0.4,
            inactiveSeconds: windowSeconds * 0.55,
            missingSeconds: windowSeconds * 0.05,
            orientationSeconds: { upright: windowSeconds * 0.9, inclined: windowSeconds * 0.05, horizontal: 0 },
            movement,
            variability: movement * 0.4,
            stillSeconds: 1,
            transitions: 1,
          },
        },
      ],
    })
    console.log(`window ${i}: movement=${movement.toFixed(3)} accepted=${result.counts.observations.accepted}`)
  } catch (error) {
    console.error(String(error))
  }
}, windowSeconds * 1000)

process.on('SIGINT', async () => {
  clearInterval(timer)
  await call(`/v1/device/sessions/${session.id}/end`, {}).catch(() => {})
  process.exit(0)
})
