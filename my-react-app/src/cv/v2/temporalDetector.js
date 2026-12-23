// Experimental observation rules, not a calibrated medical model.
export const DEFAULT_CONFIG = Object.freeze({
  minVisibility: 0.65, minTorso: 0.035, maxGapMs: 550,
  uprightAngle: 35, horizontalAngle: 65, minDropTorso: 0.6,
  transitionMs: 1300, horizontalMs: 750, recoveryMs: 600,
});

const indices = [11, 12, 23, 24];
const midpoint = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

export function extractPose(landmarks, aspect = 1, config = DEFAULT_CONFIG) {
  if (!Array.isArray(landmarks) || !Number.isFinite(aspect) || aspect <= 0) return null;
  const points = indices.map(i => landmarks[i]);
  if (points.some(p => !p || !Number.isFinite(p.x) || !Number.isFinite(p.y) ||
    !Number.isFinite(p.visibility) || p.visibility < config.minVisibility)) return null;
  const shoulder = midpoint(points[0], points[1]);
  const hip = midpoint(points[2], points[3]);
  const dx = (hip.x - shoulder.x) * aspect;
  const dy = hip.y - shoulder.y;
  const torso = Math.hypot(dx, dy);
  if (torso < config.minTorso) return null;
  return {
    torso, hipY: hip.y, centerX: (shoulder.x + hip.x) * aspect / 2,
    centerY: (shoulder.y + hip.y) / 2,
    angle: Math.atan2(Math.abs(dx), Math.abs(dy)) * 180 / Math.PI,
    quality: Math.min(...points.map(p => p.visibility)),
  };
}

export function createDetector(overrides = {}) {
  const config = { ...DEFAULT_CONFIG, ...overrides };
  let last = null, history = [], candidate = null, horizontalSince = null;
  let uprightSince = null, latched = false, sequence = 0;

  function clearTracking() {
    last = null; history = []; candidate = null; horizontalSince = null;
    uprightSince = null;
  }

  function reset() {
    clearTracking(); latched = false; sequence = 0;
  }

  function update(pose, timestampMs) {
    if (!Number.isFinite(timestampMs)) throw new TypeError('Finite media timestamp required');
    if (!pose || !['angle','hipY','torso','centerX','centerY','quality'].every(k => Number.isFinite(pose[k])) ||
        pose.quality < config.minVisibility || pose.torso < config.minTorso) {
      clearTracking();
      return { tracking: 'unavailable', posture: 'unknown', movement: null, phase: 'unavailable', event: null };
    }
    if (last && (timestampMs <= last.t || timestampMs - last.t > config.maxGapMs)) clearTracking();
    const posture = pose.angle <= config.uprightAngle ? 'upright torso' :
      pose.angle >= config.horizontalAngle ? 'horizontal torso' : 'inclined torso';
    const movement = last ? Math.hypot(pose.centerX-last.pose.centerX, pose.centerY-last.pose.centerY) /
      ((pose.torso+last.pose.torso)/2) / ((timestampMs-last.t)/1000) : null;
    history = history.filter(s => timestampMs - s.t <= config.transitionMs);
    let event = null;

    if (posture === 'upright torso') {
      candidate = null; horizontalSince = null;
      uprightSince ??= timestampMs;
      if (timestampMs - uprightSince >= config.recoveryMs) latched = false;
    } else {
      uprightSince = null;
      if (candidate && timestampMs - candidate.t > config.transitionMs + config.horizontalMs) candidate = null;
      if (!candidate && !latched) {
        const anchor = history.find(s => s.pose.angle <= config.uprightAngle &&
          (pose.hipY - s.pose.hipY) / s.pose.torso >= config.minDropTorso);
        if (anchor) candidate = { t: timestampMs, anchor };
      }
      if (candidate && posture === 'horizontal torso') {
        horizontalSince ??= timestampMs;
        if (!latched && timestampMs - horizontalSince >= config.horizontalMs) {
          const a = candidate.anchor;
          event = { id: ++sequence, type: 'possible_fall', timestampMs,
            evidence: { descentTorsoLengths: (pose.hipY-a.pose.hipY)/a.pose.torso,
              initialTorsoAngle: a.pose.angle, currentTorsoAngle: pose.angle,
              horizontalDurationMs: timestampMs-horizontalSince } };
          latched = true; candidate = null;
        }
      } else horizontalSince = null;
    }
    history.push({ pose, t: timestampMs });
    last = { pose, t: timestampMs };
    return { tracking: 'observed', posture, movement, quality: pose.quality,
      phase: latched ? 'review requested' : candidate ? 'observing transition' : 'observing', event };
  }

  return { update, reset };
}
