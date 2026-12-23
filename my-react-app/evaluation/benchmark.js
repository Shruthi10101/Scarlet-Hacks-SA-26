import os from 'node:os'
import process from 'node:process'
import { performance } from 'node:perf_hooks'
import { createProfile } from '../src/cv/behavior/engine.ts'
import { pose } from './synthetic.js'

const count = 24 * 3600 * 10
const times = new Float64Array(count)
// Repeat 5 minutes of ordinary movement followed by 5 minutes still.
const cycle = Array.from({ length: 6000 }, (_, i) => {
  const phase = (i + 1) % 20
  return pose(i < 3000 ? Math.min(phase, 20 - phase) * 0.01 : 0)
})
function measure(n) {
  const session = createProfile('synthetic').session()
  session.push(0, pose())
  let emitted = 0,
    suppressed = 0
  globalThis.gc()
  const heap = process.memoryUsage().heapUsed
  const start = performance.now()
  for (let i = 0; i < n; i++) {
    const sample = cycle[i % cycle.length]
    const t = performance.now()
    const result = session.push((i + 1) * 100, sample)
    times[i] = (performance.now() - t) * 1000
    emitted += result.events.length
    suppressed = result.suppressed
  }
  const elapsed = performance.now() - start
  globalThis.gc()
  return {
    elapsedMs: elapsed,
    perSecond: (n * 1000) / elapsed,
    heapDeltaBytes: process.memoryUsage().heapUsed - heap,
    emitted,
    suppressed,
  }
}
measure(60000)
const results = measure(count)
times.sort()
console.log({
  cpu: os.cpus()[0].model,
  platform: os.platform(),
  arch: os.arch(),
  node: process.version,
  count,
  medianUs: times[count / 2 - 1],
  p95Us: times[count * 0.95 - 1],
  ...results,
})
