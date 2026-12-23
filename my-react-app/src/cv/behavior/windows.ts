export type Pose = {
  centerX: number
  centerY: number
  angle: number
  quality: number
  torso: number
}

export const defaults = {
  shortSeconds: 5,
  seconds: 30,
  gapMs: 550,
  activeSpeed: 0.15,
  coverage: 0.9,
  quality: 0.75,
  samples: 6,
  ewmaAlpha: 0,
  bucketHours: 24,
  enter: 3,
  exit: 1.5,
  sustain: 2,
  recovery: 2,
  floors: { movement: 0.05, variability: 0.05, stillSeconds: 2, transitions: 1 },
}
export type Config = typeof defaults
export type Metric = keyof Config['floors']

export function configure(options: Partial<Config>): Config {
  const c = { ...defaults, ...options, floors: { ...defaults.floors, ...options.floors } }
  const integers = [c.shortSeconds, c.seconds, c.samples, c.bucketHours, c.sustain, c.recovery]
  if (
    integers.some((n) => !Number.isSafeInteger(n) || n < 1) ||
    c.seconds > 3600 ||
    c.shortSeconds > c.seconds ||
    c.samples < 3 ||
    c.samples > 1000 ||
    24 % c.bucketHours ||
    c.sustain < 2 ||
    c.exit >= c.enter ||
    !Number.isFinite(c.ewmaAlpha) || c.ewmaAlpha < 0 || c.ewmaAlpha > 1 ||
    c.quality > 1 ||
    c.coverage > 1 ||
    c.gapMs > 1000 ||
    [c.enter, c.exit, c.activeSpeed, c.quality, c.coverage, c.gapMs, ...Object.values(c.floors)].some(
      (n) => !Number.isFinite(n) || n <= 0,
    )
  )
    throw new RangeError('Invalid behavior configuration')
  Object.freeze(c.floors)
  return Object.freeze(c)
}

export function valid(p: Pose | null): p is Pose {
  return (
    !!p &&
    [p.centerX, p.centerY, p.angle, p.quality, p.torso].every(Number.isFinite) &&
    p.quality >= 0.65 &&
    p.quality <= 1 &&
    p.torso >= 0.035 &&
    p.torso <= 10 &&
    Math.abs(p.centerX) <= 10 &&
    Math.abs(p.centerY) <= 10 &&
    p.angle >= 0 &&
    p.angle <= 90
  )
}

function bin() {
  return {
    valid: 0,
    active: 0,
    distance: 0,
    squares: 0,
    quality: 0,
    changes: 0,
    upright: 0,
    inclined: 0,
    horizontal: 0,
    prefix: 0,
    suffix: 0,
    longest: 0,
    continuous: true,
  }
}
type Bin = ReturnType<typeof bin>

function summarize(bins: Bin[], endMs: number) {
  const total = bin()
  for (const b of bins) {
    for (const key of [
      'valid',
      'active',
      'distance',
      'squares',
      'quality',
      'changes',
      'upright',
      'inclined',
      'horizontal',
    ] as const)
      total[key] += b[key]
    total.longest = Math.max(total.longest, b.longest, total.suffix + b.prefix)
    total.suffix = b.continuous ? total.suffix + b.suffix : b.suffix
  }
  const { valid, active, upright, inclined, horizontal } = total
  const movement = valid ? total.distance / valid : null
  return {
    startMs: endMs - bins.length * 1000,
    endMs,
    active,
    inactive: valid - active,
    missing: Math.max(0, bins.length - valid),
    coverage: Math.min(1, valid / bins.length),
    quality: valid ? total.quality / valid : null,
    orientationSeconds: valid ? { upright, inclined, horizontal } : null,
    values:
      movement === null
        ? null
        : {
            movement,
            variability: Math.sqrt(Math.max(0, total.squares / valid - movement ** 2)),
            stillSeconds: total.longest,
            transitions: (total.changes * 60) / valid,
          },
  }
}
export type Summary = ReturnType<typeof summarize>

export function windows(
  c: Config,
  complete: (short: Summary, long: Summary, decision: boolean) => void,
) {
  let last = -1,
    next = 0,
    count = 0,
    current = bin()
  let previous: Pose | null = null
  let upright: boolean | null = null
  const bins: Bin[] = []

  function interrupt() {
    previous = null
    upright = null
  }

  function push(t: number, input: Pose | null) {
    if (!Number.isFinite(t) || t < 0 || t > Number.MAX_SAFE_INTEGER / 2)
      throw new RangeError('Invalid media time')
    if (t <= last) return
    const p = valid(input) ? { ...input } : null
    if (last < 0) {
      last = t
      next = t + 1000
    }
    // Skip fully missing history outside the retention horizon in constant time.
    const retain = Math.max(60, c.seconds)
    if (t - last > (retain + 1) * 1000) {
      bins.length = 0
      current = bin()
      const skipped = Math.floor((t - next) / 1000) + 1 - retain
      next += skipped * 1000
      count += skipped
      last = next - 1000
      interrupt()
    }
    const a = previous
    const speed =
      a && p && t - last >= 0.001 && t - last <= c.gapMs
        ? ((Math.hypot(p.centerX - a.centerX, p.centerY - a.centerY) / ((p.torso + a.torso) / 2)) *
            1000) /
          (t - last)
        : null
    if (speed === null) upright = null
    const posture = p && (p.angle <= 35 || p.angle >= 65) ? p.angle <= 35 : null
    const changed = upright !== null && posture !== null && posture !== upright
    upright = posture ?? upright
    while (last < t) {
      const end = Math.min(t, next)
      const dt = (end - last) / 1000
      const b = current
      const active = speed !== null && speed + 1e-10 >= c.activeSpeed
      if (speed !== null && a && p) {
        b.valid += dt
        b.quality += dt * Math.min(a.quality, p.quality)
        b.distance += dt * speed
        b.squares += dt * speed ** 2
        if (active) b.active += dt
        b[a.angle <= 35 ? 'upright' : a.angle >= 65 ? 'horizontal' : 'inclined'] += dt
        if (changed && end === t) b.changes++
      }
      if (speed !== null && !active) {
        if (b.continuous) b.prefix += dt
        b.suffix += dt
        b.longest = Math.max(b.longest, b.suffix)
      } else {
        b.continuous = false
        b.suffix = 0
      }
      last = end
      if (end === next) {
        bins.push(b)
        if (bins.length > c.seconds) bins.shift()
        current = bin()
        next += 1000
        count++
        complete(
          summarize(bins.slice(-c.shortSeconds), end),
          summarize(bins, end),
          bins.length === c.seconds && count % c.seconds === 0,
        )
      }
    }
    previous = p
  }
  return { push, interrupt }
}
