import { createProfile } from './engine.ts'
import { defaults, valid, type Pose } from './windows.ts'

// The monitoring page has no trusted identity signal. Never resume a prior
// person's profile, even if the same camera or file is selected again.
export function createSource(subjectId?: string) {
  let profile = createProfile(subjectId ?? crypto.randomUUID())
  let session = profile.session()
  let last = -1
  let tracked = false
  let paused = false
  let closed = false

  function restart() {
    profile.reset()
    profile = createProfile(subjectId ?? crypto.randomUUID())
    profile.pause(paused)
    session = profile.session()
    tracked = false
  }

  return {
    baseline: () => profile.baseline(),
    pause(value: boolean) {
      paused = value
      profile.pause(value)
    },
    close() {
      closed = true
      profile.reset()
    },
    interrupt() {
      if (tracked) restart()
    },
    push(ms: number, pose: Pose | null) {
      if (closed || ms <= last) return null
      if (!Number.isFinite(ms) || ms < 0 || ms > Number.MAX_SAFE_INTEGER / 2)
        throw new RangeError('Invalid media time')
      const observed = valid(pose)
      const interrupted = tracked && (!observed || ms - last > defaults.gapMs)
      if (interrupted) restart()
      last = ms
      tracked = observed
      return { ...session.push(ms, observed ? pose : null), interrupted }
    },
  }
}
