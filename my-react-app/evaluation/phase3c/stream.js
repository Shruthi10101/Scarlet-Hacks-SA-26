// Experimental only. No clocks, labels, source-duration hints or global session state.
import { features } from '../phase3b/features.js'

export const MODEL = 'sc-logistic-3b-v1'
export const SCHEMA = 'coco17-motion-21-v1'
export const ONNX_SHA = '03518ca58b9644bf08391bdc9300cac03e6717e945e90a72446b6e1ab1aed77d'
export const MEDIAN_SHA = '53d5738e22c8579b4eabab4d7c73c945f10648ee503394c2e0baad3c5ab692c0'
export const COCO = Object.freeze([0, 2, 5, 7, 8, 11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28])
export const policy = Object.freeze({
  windowMs: 1600,
  minCoverage: 0.8,
  alpha: 0.5,
  enter: 0.7,
  exit: 0.4,
  confirmMs: 200,
  recoverMs: 500,
})

export function adapt({ t, landmarks, width, height }) {
  if (
    !Number.isFinite(t) ||
    t < 0 ||
    t > Number.MAX_SAFE_INTEGER ||
    ![width, height].every((n) => Number.isSafeInteger(n) && n > 0 && n <= 32768)
  )
    throw Error('Invalid media timestamp or dimensions')
  const missing = { t, points: null, score: null }
  if (landmarks === null) return missing
  if (!Array.isArray(landmarks) || landmarks.length !== 33)
    throw Error('Expected 33 MediaPipe landmarks')
  const points = []
  for (const index of COCO) {
    const p = landmarks[index]
    if (
      !p ||
      ![p.x, p.y, p.visibility].every(Number.isFinite) ||
      p.visibility < 0 ||
      p.visibility > 1 ||
      Math.abs(p.x) > 10 ||
      Math.abs(p.y) > 10
    )
      return missing
    points.push([width * p.x, height * p.y])
  }
  const torso = [11, 12, 23, 24].map((i) => landmarks[i])
  const [a, b, c, d] = torso
  const scale = Math.hypot(((c.x + d.x - a.x - b.x) * width) / height, c.y + d.y - a.y - b.y) / 2
  if (
    torso.some((p) => p.visibility < 0.65) ||
    scale < 0.035 ||
    points.every((p) => p[1] === points[0][1])
  )
    return missing
  // Visibility is a gate only. The person detector score has no corresponding field.
  return { t, points, score: null }
}

export function vector(grid, { columns, medians }) {
  const values = features(grid)
  if (
    !values ||
    columns.length !== 21 ||
    medians.length !== 21 ||
    Object.keys(values).some((key, i) => key !== columns[i])
  )
    throw Error('Invalid observation or feature schema')
  const x = Float32Array.from(columns, (k, i) => values[k] ?? medians[i])
  if (!x.every(Number.isFinite)) throw Error('Nonfinite features')
  return x
}

function identity(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,96}$/.test(value)
}

export function createStream({ subjectId, sessionId, metadata, infer, options = {} }) {
  const config = { ...policy, ...options }
  const { windowMs, minCoverage, alpha, enter, exit, confirmMs, recoverMs } = config
  if (
    !identity(subjectId) ||
    !identity(sessionId) ||
    typeof infer !== 'function' ||
    Object.keys(options).some((k) => !Object.hasOwn(policy, k)) ||
    !Object.values(config).every(Number.isFinite) ||
    windowMs < 1200 ||
    windowMs > 10000 ||
    minCoverage <= 0 ||
    minCoverage > 1 ||
    alpha <= 0 ||
    alpha > 1 ||
    exit < 0 ||
    exit >= enter ||
    enter > 1 ||
    confirmMs < 0 ||
    recoverMs < 0
  )
    throw Error('Invalid session or policy')
  let frames = [],
    ema = null,
    above = null,
    below = null,
    active = false,
    closed = false,
    busy = false,
    last = -1
  let epoch = 0,
    first = null
  function breakEvidence() {
    ema = above = below = null
  }
  function interrupt() {
    epoch++
    frames = []
    first = null
    breakEvidence()
    // A tracking outage is not evidence of recovery. Keep the duplicate latch.
  }
  function close() {
    closed = true
    interrupt()
    active = false
  }
  async function push(input) {
    if (closed || busy) throw Error('Session closed or busy')
    if (
      (input.subjectId !== undefined && input.subjectId !== subjectId) ||
      (input.sessionId !== undefined && input.sessionId !== sessionId)
    )
      throw Error('Wrong session')
    const frame = adapt(input)
    const t = frame.t
    if (t <= last) throw Error('Timestamps must increase')
    if (last >= 0 && t - last < 80) throw Error('Downsample to approximately 10 Hz')
    if (last >= 0 && t - last > 200) interrupt()
    first ??= t
    last = t
    frames.push(frame)
    while (frames.length && t - frames[0].t > windowMs) frames.shift()
    const startMs = frames[0].t
    let ms = 0
    for (let i = 1; i < frames.length; i++) {
      if (frames[i - 1].points && frames[i].points) ms += frames[i].t - frames[i - 1].t
    }
    const coverage = ms / windowMs
    const status = {
      startMs,
      endMs: t,
      coverage,
      tracking: frame.points ? 'observed' : 'unavailable',
      event: null,
      score: null,
    }
    if (!frame.points) {
      breakEvidence()
      return { ...status, state: 'unavailable' }
    }
    if (t - first < windowMs || coverage < minCoverage) {
      breakEvidence()
      return { ...status, state: t - first < windowMs ? 'warmup' : 'insufficient-coverage' }
    }
    const token = epoch
    busy = true
    try {
      const raw = await infer(vector(frames, metadata))
      if (token !== epoch) return null
      if (!Number.isFinite(raw) || raw < 0 || raw > 1) throw Error('Invalid model score')
      ema = ema === null ? raw : alpha * raw + (1 - alpha) * ema
      if (!active) {
        above = ema >= enter ? (above ?? t) : null
        if (above !== null && t - above >= confirmMs) {
          active = true
          status.event = {
            schemaVersion: 'experimental-observation/1',
            id: crypto.randomUUID(),
            subjectId,
            sessionId,
            type: 'fall_like_transition',
            experimental: true,
            modelVersion: MODEL,
            featureSchemaVersion: SCHEMA,
            timebase: 'source_media_ms',
            startMs,
            endMs: t,
            evidenceSinceMs: above,
            score: ema,
            scoreSemantics: 'smoothed_uncalibrated_positive_class_score',
            coverage,
            tracking: 'observed',
            qualitySource: 'torso_visibility_gate_person_score_imputed',
            review: 'unreviewed',
          }
          above = null
        }
      } else {
        below = ema <= exit ? (below ?? t) : null
        if (below !== null && t - below >= recoverMs) {
          active = false
          below = null
        }
      }
      return { ...status, state: active ? 'latched' : 'available', score: ema, raw }
    } catch (e) {
      interrupt()
      throw e
    } finally {
      busy = false
    }
  }
  return {
    push,
    interrupt,
    close,
    get size() {
      return frames.length
    },
  }
}
