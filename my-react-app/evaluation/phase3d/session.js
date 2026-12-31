// Opt-in host boundary. No camera ownership, network writes or alarm actions.
import { connect } from '../phase3c/client.js'
import { MODEL, SCHEMA } from '../phase3c/stream.js'

export async function openExperiment({ subjectId, sourceId, consent, makeWorker }) {
  if (
    consent !== true ||
    ![subjectId, sourceId].every((v) => typeof v === 'string' && /^[A-Za-z0-9_-]{1,96}$/.test(v))
  )
    throw Error('Explicit consent and opaque subject and source IDs required')
  const sessionId = crypto.randomUUID()
  const worker = await connect({ subjectId, sessionId }, makeWorker)
  let closed = false
  async function close() {
    closed = true
    await worker.close()
  }
  async function observe(frame) {
    if (closed) throw Error('Closed experiment')
    if (
      frame.consent !== true ||
      frame.subjectId !== subjectId ||
      frame.sourceId !== sourceId ||
      frame.sessionId !== sessionId
    ) {
      await close()
      throw Error('Consent or identity changed')
    }
    const { t, width, height, landmarks } = frame
    try {
      const result = await worker.push({ t, width, height, landmarks, subjectId, sessionId })
      if (closed) return null
      const { state, tracking, coverage, score, event } = result
      if (
        event &&
        (event.experimental !== true ||
          event.schemaVersion !== 'experimental-observation/1' ||
          event.subjectId !== subjectId ||
          event.sessionId !== sessionId ||
          event.endMs !== t ||
          event.modelVersion !== MODEL ||
          event.featureSchemaVersion !== SCHEMA ||
          event.review !== 'unreviewed')
      )
        throw Error('Unexpected experimental observation')
      return { display: { state, tracking, coverage, score, experimental: true }, observation: event }
    } catch (error) {
      await close()
      throw error
    }
  }
  return { sessionId, observe, close }
}
