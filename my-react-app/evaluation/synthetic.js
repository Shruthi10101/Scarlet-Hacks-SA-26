// Synthetic torso trajectories only. One direction reversal per second.
export const normal = 0.5
export const variable = (second) => (second % 2 ? 0.9 : 0.1)
export const gradualDays = [0.5, 0.47, 0.44, 0.41, 0.38]
export const pose = (x = 0, angle = 0) => ({
  centerX: 0.5 + x,
  centerY: 0.5,
  torso: 0.2,
  quality: 0.95,
  angle,
})

export function trajectory(session, hz = 10) {
  let frame = 0,
    x = 0
  session.push(0, pose())
  return (seconds, speed = normal, options = {}) => {
    const events = []
    let result
    for (let i = 0; i < hz * seconds; i++) {
      const second = Math.floor(frame / hz)
      const rate = typeof speed === 'function' ? speed(second) : speed
      x += ((second % 2 ? -1 : 1) * rate * 0.2) / hz
      const t = (++frame * 1000) / hz
      result = session.push(t, options.missing?.(t) ? null : pose(x, options.angle?.(t)))
      events.push(...result.events)
    }
    return { ...result, events }
  }
}
