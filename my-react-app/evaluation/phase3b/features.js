// Browser-compatible, pure JS. One feature vector per pre-segmented clip.
// COCO-17 points in image pixels. Never pass labels, IDs, or file names here.
const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1])
const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]
function joint(a, b, c) {
  const denominator = distance(a, b) * distance(b, c)
  if (!denominator) return null
  const cos = ((a[0] - b[0]) * (c[0] - b[0]) + (a[1] - b[1]) * (c[1] - b[1])) / denominator
  return (Math.acos(Math.max(-1, Math.min(1, cos))) * 180) / Math.PI
}

function quantile(values, p) {
  const x = values.filter(Number.isFinite).sort((a, b) => a - b)
  if (!x.length) return null
  const k = (x.length - 1) * p,
    i = Math.floor(k)
  return x[i] + (x[Math.ceil(k)] - x[i]) * (k - i)
}

function describe({ t, points, score }) {
  if (!points) return null
  const hip = mid(points[11], points[12]),
    shoulder = mid(points[5], points[6])
  const scale = distance(hip, shoulder)
  if (!scale) return null
  const extent = (axis) => {
    const v = points.map((p) => p[axis])
    return Math.max(...v) - Math.min(...v)
  }
  const height = extent(1)
  if (!height) return null
  return {
    t,
    hip,
    shoulder,
    scale,
    score,
    center: mid(hip, shoulder),
    height,
    aspect: extent(0) / height,
    angle: (Math.atan2(Math.abs(hip[0] - shoulder[0]), Math.abs(hip[1] - shoulder[1])) * 180) / Math.PI,
    knee: quantile(
      [joint(points[11], points[13], points[15]), joint(points[12], points[14], points[16])],
      0.5,
    ),
    flexion: quantile(
      [joint(points[5], points[11], points[13]), joint(points[6], points[12], points[14])],
      0.5,
    ),
  }
}

export function features(grid, windows = [400, 1200]) {
  if (!grid.length || grid.some(({ t }, i) => !Number.isFinite(t) || (i && t <= grid[i - 1].t)))
    throw Error('Expected strictly increasing timestamps')
  const all = grid.map(describe),
    poses = all.filter(Boolean)
  if (!poses.length) return null
  const f = {}
  const q = (arr, p = 0.9) => quantile(arr, p)
  f.missing = 1 - poses.length / grid.length
  f.trackingScore = q(
    poses.map((p) => p.score),
    0.1,
  )
  f.angle = q(poses.map((p) => p.angle))
  f.aspect = q(poses.map((p) => p.aspect))
  f.knee = q(
    poses.map((p) => p.knee),
    0.1,
  )
  f.flexion = q(
    poses.map((p) => p.flexion),
    0.1,
  )
  f.horizontal = poses.filter((p) => p.angle >= 65).length / poses.length
  let transitions = 0,
    fromUpright = false,
    gap = 0,
    longestGap = 0
  const intensity = [],
    velocities = [],
    acceleration = []
  let lastVelocity = null
  for (let i = 0; i < all.length; i++) {
    const p = all[i],
      prev = all[i - 1]
    if (!p) {
      gap++
      longestGap = Math.max(longestGap, gap)
      fromUpright = false
      lastVelocity = null
      continue
    }
    gap = 0
    if (prev && p.t - prev.t > 200) {
      fromUpright = false
      lastVelocity = null
    }
    if (p.angle <= 35) fromUpright = true
    if (p.angle >= 65 && fromUpright) {
      transitions++
      fromUpright = false
    }
    if (!prev || p.t - prev.t > 200) continue
    const dt = (p.t - prev.t) / 1000,
      scale = (p.scale + prev.scale) / 2
    const v = (p.center[1] - prev.center[1]) / scale / dt
    const t = (p.t + prev.t) / 2
    intensity.push(distance(p.center, prev.center) / scale / dt)
    velocities.push(v)
    if (lastVelocity) acceleration.push(Math.abs(((v - lastVelocity.v) * 1000) / (t - lastVelocity.t)))
    lastVelocity = { v, t }
  }
  f.gapFraction = longestGap / grid.length
  f.transition = Number(transitions > 0)
  f.movement = q(intensity, 0.5)
  f.variability = intensity.length ? q(intensity, 0.75) - q(intensity, 0.25) : null
  f.verticalSpeed = q(velocities)
  f.acceleration = q(acceleration)
  for (const ms of windows) {
    if (!Number.isFinite(ms) || ms < 200) throw Error('Invalid horizon')
    const pairs = []
    let left = 0
    for (let i = 0; i < all.length; i++) {
      const end = all[i]
      if (!end) {
        left = i + 1
        continue
      }
      if (i && end.t - grid[i - 1].t > 200) left = i
      while (left < i && end.t - all[left].t > ms + 50) left++
      const a = all[left]
      if (end.t - a.t < ms - 50) continue
      pairs.push([
        end.angle - a.angle,
        (end.hip[1] - a.hip[1]) / a.scale,
        (end.shoulder[1] - a.shoulder[1]) / a.scale,
        (a.height - end.height) / a.height,
      ])
    }
    for (const [i, key] of ['rotation', 'hipDrop', 'shoulderDrop', 'heightLoss'].entries())
      f[key + ms] = q(
        pairs.map((x) => x[i]),
        0.95,
      )
  }
  return f
}
