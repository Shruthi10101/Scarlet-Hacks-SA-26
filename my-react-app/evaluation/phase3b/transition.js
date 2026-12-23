// Offline sequence experiment only. Never issue live alerts from this module.
export const version = 'experimental-transition-v1'

export const variants = Object.freeze({
  candidate: Object.freeze({ gapMs: 300, holdMs: 200, shortening: true }),
  noBridge: Object.freeze({ gapMs: 100, holdMs: 200, shortening: true }),
  angleOnlyPosture: Object.freeze({ gapMs: 300, holdMs: 200, shortening: false }),
  longerHold: Object.freeze({ gapMs: 300, holdMs: 750, shortening: true }),
})

function features(anchor, pose, t) {
  const dt = t - anchor.t
  const drop = (pose.centerY - anchor.centerY) / anchor.torso
  return {
    dt,
    drop,
    speed: (drop * 1000) / dt,
    hipDrop: (pose.hipY - anchor.hipY) / anchor.torso,
    rotation: pose.angle - anchor.angle,
    lengthRatio: pose.torso / anchor.torso,
  }
}

function lowPosture(f, pose, config) {
  const rotated = pose.angle >= 55 && f.rotation >= 30
  // Foreshortening can mimic a change in posture. Test it separately.
  const shortened = config.shortening && f.lengthRatio <= 0.5
  return (rotated || shortened) && f.drop >= 0.8 && f.hipDrop >= 0.35
}

// Input is the validated 100 ms UR export grid after production extractPose.
// State is local to one sequence. Null samples cannot count toward a hold.
export function predict(samples, config = variants.candidate) {
  let anchors = []
  let pending = null
  let lastValid = null
  let previousObserved = false
  let seen = false
  for (let i = 0; i < samples.length; i++) {
    const [t, pose] = samples[i]
    if (t !== 100 * i) throw Error('Expected a complete 100 ms grid')
    if (lastValid !== null && t - lastValid > config.gapMs) {
      anchors = []
      pending = null
    }
    if (!pose) {
      previousObserved = false
      continue
    }
    seen = true
    if (pending) {
      const f = features(pending.anchor, pose, t)
      if (!lowPosture(f, pose, config) || t - pending.start > config.holdMs + 300) {
        pending = null
      } else {
        if (previousObserved) pending.observedMs += t - lastValid
        if (pending.observedMs >= config.holdMs) return true
      }
    }
    anchors = anchors.filter((a) => t - a.t <= 1200)
    if (!pending) {
      const anchor = anchors.find((a) => {
        const f = features(a, pose, t)
        return f.dt >= 300 && f.speed >= 1.25 && lowPosture(f, pose, config)
      })
      if (anchor) pending = { anchor, start: t, observedMs: 0 }
    }
    if (pose.angle <= 35) anchors.push({ ...pose, t })
    lastValid = t
    previousObserved = true
  }
  return seen ? false : null
}
