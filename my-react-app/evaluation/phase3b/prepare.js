import { readFileSync, writeFileSync } from 'node:fs'
import { getBodyOrientation } from '../../src/cv/types/poseMath.js'
import { createDetector, extractPose } from '../../src/cv/v2/temporalDetector.js'
import { features } from './features.js'

const root = new URL('../.local/phase3b/', import.meta.url)
const tracks = JSON.parse(readFileSync(new URL('tracks.json', root)))
let names
const rows = tracks.map(({ points, ...row }) => {
  const grid = []
  const detector = createDetector()
  let original = null,
    temporal = null,
    valid = 0,
    accepted = 0
  for (let i = 0; Math.round((i * 23) / 10) < points.length; i++) {
    const index = Math.round((i * 23) / 10)
    const t = (index * 1000) / 23
    const raw = points[index]
    if (!raw) {
      grid.push({ t, points: null })
      detector.update(null, t)
      continue
    }
    const [score, ...coords] = raw
    const pose = Array.from({ length: 17 }, (_, j) => coords.slice(j * 2, j * 2 + 2))
    grid.push({ t, points: pose, score })
    valid++
    // No per-joint confidence in this CSV. The detector score is only
    // a proxy for running the unchanged V2 gate in this domain.
    const landmarks = []
    for (const [j, k] of [
      [5, 11],
      [6, 12],
      [11, 23],
      [12, 24],
      [13, 25],
      [14, 26],
    ]) {
      landmarks[k] = { x: pose[j][0] / 720, y: pose[j][1] / 480, visibility: score }
    }
    original ||=
      getBodyOrientation({
        leftShoulder: landmarks[11],
        rightShoulder: landmarks[12],
        leftHip: landmarks[23],
        rightHip: landmarks[24],
        leftKnee: landmarks[25],
        rightKnee: landmarks[26],
      }) === 'lying'
    const result = detector.update(extractPose(landmarks, 720 / 480), t)
    if (result.tracking === 'observed') {
      accepted++
      temporal ||= !!result.event
    }
  }
  const f = features(grid)
  if (f) names ??= Object.keys(f)
  return {
    ...row,
    original,
    temporal,
    frames: grid.length,
    valid,
    accepted,
    x: f ? names.map((k) => f[k]) : null,
  }
})
writeFileSync(new URL('features.json', root), JSON.stringify({ names, rows }))
console.log(names.length, 'features', rows.length, 'clips')
