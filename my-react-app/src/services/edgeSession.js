import { request } from './api.js'
import { deviceBatch } from './ingest.js'

const uuid = () => crypto.randomUUID()
export function edgeSession({ credential, subjectId, deviceId, scopes }, report, failure) {
  const abort = new AbortController()
  const call = (path, body) => request('device/' + path, credential, body, { signal: abort.signal })
  let closed = false,
    session,
    heartbeat,
    flushTimer,
    zero,
    lastWindow = -1,
    seen = -1,
    baselineKey,
    tracking = 'UNAVAILABLE',
    lastFrame = 0
  let queue = [],
    inFlight = null,
    deliveryError = false
  const permitted = (kind) => scopes.includes(kind)
  async function retry(send) {
    for (let n = 0; n < 3; n++) {
      if (abort.signal.aborted) throw Error('Session closed')
      try {
        return await send()
      } catch (e) {
        if (!e.retry || n === 2) throw e
        if (!closed) report('Connection interrupted · retrying')
        await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** n))
      }
    }
  }
  function fail() {
    if (!closed)
      failure(
        'Sharing interrupted. Monitoring stopped. Check connectivity, device and consent before restarting.',
      )
  }
  async function beat() {
    const state = await retry(() =>
      call('heartbeat', { tracking: performance.now() - lastFrame > 1000 ? 'UNAVAILABLE' : tracking }),
    )
    if (
      state.subjectId !== subjectId ||
      state.deviceId !== deviceId ||
      !state.consent.active ||
      scopes.some((s) => !state.consent.scopes.includes(s)) ||
      (session && session.id !== state.activeSessionId)
    )
      throw Error('Device, session or consent changed.')
    if (!closed && session) {
      report(
        'Connected · ' + (performance.now() - lastFrame > 1000 ? 'unavailable' : tracking.toLowerCase()),
      )
      heartbeat = setTimeout(() => beat().catch(fail), state.heartbeatIntervalSeconds * 1000)
    }
    return state
  }
  async function start(video) {
    const state = await beat()
    if (closed) return
    if (state.activeSessionId)
      throw Error('This device already has an active session. End it in session history.')
    const body = { clientSessionId: uuid(), sourceKind: 'camera' }
    // Always collect the issued ID so cancellation during startup can end it.
    session = await retry(() => request('device/sessions', credential, body))
    if (closed) {
      await end()
      return
    }
    zero = Math.round(Date.parse(session.startedAt) - video.currentTime * 1000)
    await beat()
    if (!closed) flushTimer = setInterval(flush, 3000)
  }
  function enqueue(input) {
    if (closed || !session) return
    if (queue.length >= 60) {
      fail()
      return
    }
    queue.push(input)
  }
  function frame(observed, snapshot, profile) {
    lastFrame = performance.now()
    const next = observed ? 'OBSERVED' : 'UNAVAILABLE'
    if (next !== tracking) {
      tracking = next
      report(
        'Connected · ' + (performance.now() - lastFrame > 1000 ? 'unavailable' : tracking.toLowerCase()),
      )
    }
    const summary = snapshot?.short
    if (!summary || summary.endMs <= seen) return
    seen = summary.endMs
    if (
      permitted('derived_observations') &&
      summary.endMs - summary.startMs >= 4999 &&
      summary.startMs >= lastWindow - 0.01
    ) {
      enqueue({ summary })
      lastWindow = summary.endMs
    }
    if (!permitted('baseline_snapshots')) return
    const baseline = profile.baseline()
    const key = baseline.baselineVersion + ':' + baseline.sampleCount
    if (baseline.sampleCount && baselineKey !== key) {
      baselineKey = key
      enqueue({
        baseline: {
          ...baseline,
          snapshotId: key,
          contractVersion: '1.0',
          sessionId: session.id,
          featureSchemaVersion: 'signalcare.window.v1',
          ruleVersion: 'behavior-1',
          capturedAt: new Date(zero + seen).toISOString(),
        },
      })
    }
  }
  function event(item) {
    if (item.experimental) {
      if (permitted('model_predictions')) enqueue({ research: item })
    } else if (permitted('behavioral_events')) enqueue({ behavior: item })
  }
  async function deliver(items) {
    const batchId = uuid()
    const batch = {
      contractVersion: '1.0',
      sessionId: session.id,
      batchId,
      observations: [],
      events: [],
      predictions: [],
    }
    for (const row of items) {
      if (row.baseline) continue
      const mapped = deviceBatch({ ...row, batchId, serverSessionId: session.id, mediaZeroUtcMs: zero })
      for (const key of ['observations', 'events', 'predictions']) batch[key].push(...mapped[key])
    }
    if (batch.observations.length + batch.events.length + batch.predictions.length) {
      const response = await retry(() => call('ingest', batch))
      if (response.rejected.length) throw Error('Records rejected')
    }
    for (const row of items) if (row.baseline) await retry(() => call('baselines', row.baseline))
    if (!closed) report('Connected · data synchronized')
  }
  function flush() {
    if (!queue.length || inFlight) return
    inFlight = deliver(queue.splice(0))
      .catch(() => {
        deliveryError = true
        fail()
      })
      .finally(() => {
        inFlight = null
      })
  }
  async function end() {
    if (!session) return
    await request('device/sessions/' + session.id + '/end', credential, {}, { keepalive: true })
  }
  async function close(discard = true) {
    if (closed) return
    closed = true
    clearInterval(flushTimer)
    clearTimeout(heartbeat)
    if (discard) {
      queue = []
      abort.abort()
    }
    try {
      if (!discard) {
        await inFlight
        if (deliveryError) throw Error('Delivery failed')
        if (queue.length) await deliver(queue.splice(0))
      }
    } finally {
      abort.abort()
      await end()
    }
  }
  return { start, frame, event, close }
}
