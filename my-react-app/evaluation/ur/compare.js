import { getBodyOrientation } from '../../src/cv/types/poseMath.js'
import { createDetector, extractPose } from '../../src/cv/v2/temporalDetector.js'
import { label, modelHash } from './data.js'

export function validate(record, clip) {
  if (
    record.schema !== 1 ||
    record.id !== clip.id ||
    record.sha256 !== clip.sha256 ||
    record.modelHash !== modelHash ||
    record.tasks !== '0.10.34'
  )
    throw Error('Export mismatch')
  if (record.error && !record.frames) return
  const { width, height, durationMs, frames, panels } = record
  if (
    width !== 320 ||
    height !== 240 ||
    !(panels[0] <= 0.1 && panels[1] >= 0.1) ||
    !Number.isFinite(durationMs) ||
    durationMs <= 0 ||
    frames.length !== Math.ceil(durationMs / 100)
  )
    throw Error('Incomplete RGB export')
  frames.forEach(([t, p, err], i) => {
    if (
      t !== i * 100 ||
      (err !== undefined && (p !== null || err !== 'inference')) ||
      (p !== null && (!Array.isArray(p) || p.length !== 14 || !p.every(Number.isFinite)))
    )
      throw Error('Malformed frame')
  })
}

// Rehydrate only landmarks used in the two historical code paths.
function unpack(p) {
  if (!p) return null
  const points = []
  for (const [i, index] of [11, 12, 23, 24].entries()) {
    const [x, y, visibility] = p.slice(i * 3, i * 3 + 3)
    points[index] = { x, y, visibility }
  }
  points[25] = { y: p[12] }
  points[26] = { y: p[13] }
  return points
}

// Table I, https://annals-csis.org/Volume_11/drp/pdf/405.pdf
// Secondary descriptions only. Never used for labels or predictions.
export function activity(id) {
  if (label(id) === 'fall') return 'fall'
  const n = Number(id.slice(-2))
  if ([4, 15, 16].includes(n)) return 'bend'
  if ([7, 8, 9, 18, 19, 20, 25, 27, 29].includes(n)) return 'sit'
  if ([10, 11, 21, 22, 23].includes(n)) return 'lieBed'
  if (n >= 30) return 'lieFloor'
  return 'squat'
}

export function compare({ id, frames = [], width, height, error }) {
  const detector = createDetector()
  const row = {
    id,
    truth: label(id),
    activity: activity(id),
    frames: frames.length,
    unusable: !!error,
    errors: 0,
    original: null,
    temporal: null,
    originalValid: 0,
    temporalValid: 0,
    upright: false,
    horizontal: false,
    candidate: false,
    longestHorizontalMs: 0,
    internalGap: false,
    largeAngleStep: false,
    lowVisibility: 0,
    smallTorso: 0,
    delayed: false,
  }
  let start = null,
    previous = null,
    gap = false,
    lastUpright = null
  for (const [t, p, err] of frames) {
    const points = unpack(p)
    if (err) row.errors++
    if (points) {
      const orientation = getBodyOrientation({
        leftShoulder: points[11],
        rightShoulder: points[12],
        leftHip: points[23],
        rightHip: points[24],
        leftKnee: points[25],
        rightKnee: points[26],
      })
      if (orientation !== 'unknown') {
        row.originalValid++
        row.original ||= orientation === 'lying'
      }
    }
    const pose = extractPose(points, width / height)
    const next = detector.update(pose, t)
    if (!pose) {
      if (p && Math.min(p[2], p[5], p[8], p[11]) < 0.65) row.lowVisibility++
      else if (p) row.smallTorso++
      gap ||= previous !== null
      previous = start = lastUpright = null
      continue
    }
    row.temporalValid++
    row.temporal ||= !!next.event
    row.internalGap ||= gap
    row.largeAngleStep ||= !!previous && Math.abs(pose.angle - previous.angle) >= 45
    if (next.posture === 'upright torso') {
      row.upright = true
      lastUpright = t
    }
    if (next.posture === 'horizontal torso') {
      row.horizontal = true
      start ??= t
      row.longestHorizontalMs = Math.max(row.longestHorizontalMs, t - start)
      if (lastUpright !== null && t - lastUpright > 1300) row.delayed = true
      lastUpright = null
    } else start = null
    row.candidate ||= next.phase === 'observing transition' || !!next.event
    previous = pose
  }
  row.endsHorizontal = start !== null
  return row
}

const ratio = (a, b) => (b ? a / b : null)
export function wilson(k, n) {
  if (!n) return null
  const z = 1.959963984540054,
    p = k / n,
    denom = 1 + (z * z) / n
  const mid = (p + (z * z) / (2 * n)) / denom
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denom
  return [Math.max(0, mid - half), Math.min(1, mid + half)]
}

export function metrics(rows, key) {
  let tp = 0,
    tn = 0,
    fp = 0,
    fn = 0,
    fallAbstain = 0,
    adlAbstain = 0
  for (const row of rows) {
    const value = row[key]
    if (!['fall', 'adl'].includes(row.truth) || ![true, false, null].includes(value))
      throw Error('Invalid outcome')
    if (row.truth === 'fall') {
      if (value === null) fallAbstain++
      else if (value) tp++
      else fn++
    } else {
      if (value === null) adlAbstain++
      else if (value) fp++
      else tn++
    }
  }
  const valid = rows.reduce((n, r) => n + r[key + 'Valid'], 0)
  const frames = rows.reduce((n, r) => n + r.frames, 0)
  return {
    tp,
    tn,
    fp,
    fn,
    evaluated: tp + tn + fp + fn,
    fallAbstain,
    adlAbstain,
    precision: ratio(tp, tp + fp),
    recall: ratio(tp, tp + fn),
    f1: ratio(2 * tp, 2 * tp + fp + fn),
    specificity: ratio(tn, tn + fp),
    fpr: ratio(fp, tn + fp),
    positiveFractionAllFalls: ratio(tp, tp + fn + fallAbstain),
    positiveFractionAllADLs: ratio(fp, tn + fp + adlAbstain),
    wilson95: {
      precision: wilson(tp, tp + fp),
      recall: wilson(tp, tp + fn),
      specificity: wilson(tn, tn + fp),
      fpr: wilson(fp, tn + fp),
    },
    frames,
    valid,
    missing: frames - valid,
    availability: ratio(valid, frames),
  }
}
