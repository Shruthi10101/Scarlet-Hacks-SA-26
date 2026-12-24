import { configure, windows, type Config, type Metric, type Summary } from './windows.ts'

type Values = NonNullable<Summary['values']>
const rules = {
  movement: 'Low movement',
  variability: 'High movement variability',
  stillSeconds: 'Prolonged inactivity',
  transitions: 'Changed posture transition rate',
}
const keys = Object.keys(rules) as Metric[]
export type BehaviorEvent = {
  id: string
  subjectId: string
  sessionId: string
  type: Metric
  startMs: number
  endMs: number
  observed: number
  reference: number
  score: number
  coverage: number
  baselineVersion: string
  ruleVersion: string
  evidence: string
  review: 'unreviewed' | 'observed' | 'dismissed' | 'uncertain'
}

export function median(input: number[]) {
  if (!input.length || !input.every(Number.isFinite)) throw new RangeError('Invalid sample')
  const x = [...input].sort((a, b) => a - b)
  return (x[Math.floor(x.length / 2)] + x[Math.floor((x.length - 1) / 2)]) / 2
}

function statistics(rows: Values[], c: Config) {
  return keys.map((key) => {
    const data = rows.map((row) => row[key])
    const reference = median(data)
    const mad = median(data.map((value) => Math.abs(value - reference)))
    return { key, reference, scale: Math.max(c.floors[key], 1.4826 * mad) }
  })
}

function latch() {
  return { active: false, streak: 0, direction: 0, recovered: 0, start: 0, coverage: 1 }
}

export function createProfile(subjectId: string, options: Partial<Config> = {}, saved?: string) {
  if (typeof subjectId !== 'string' || !subjectId.trim()) throw new Error('Subject required')
  const c = configure(options)
  const groups = Array.from({ length: 24 / c.bucketHours }, (): Values[] => [])
  let version = crypto.randomUUID()
  let paused = false
  let epoch = 0
  if (saved !== undefined) {
    const state = JSON.parse(saved)
    if (
      state?.schema !== 1 ||
      state.subjectId !== subjectId ||
      JSON.stringify(state.config) !== JSON.stringify(c) ||
      typeof state.paused !== 'boolean' ||
      typeof state.version !== 'string' ||
      !/^[a-f0-9-]{36}$/.test(state.version) ||
      !Array.isArray(state.groups) ||
      state.groups.length !== groups.length
    )
      throw new Error('Incompatible profile')
    groups.forEach((rows, i) => {
      const data = state.groups[i]
      if (
        !Array.isArray(data) ||
        data.length > c.samples ||
        data.some(
          (row: Values) =>
            !row ||
            Object.keys(row).length !== keys.length ||
            keys.some(
              (k) => !Number.isFinite(row[k]) || row[k] < 0 || row[k] > Number.MAX_SAFE_INTEGER,
            ) ||
            row.stillSeconds > c.seconds + 1e-6,
        )
      )
        throw new Error('Invalid samples')
      rows.push(...data)
    })
    version = state.version
    paused = state.paused
  }

  function session(startHour = 0) {
    if (!Number.isFinite(startHour) || startHour < 0 || startHour >= 24)
      throw new RangeError('Invalid local hour')
    const token = ++epoch
    const sessionId = crypto.randomUUID()
    let bucket = -1,
      suppressed = 0
    let states = keys.map(latch)
    let snapshot: {
      short: Summary
      long: Summary
      count: number
      required: number
      mature: boolean
      unusual: boolean
      sufficient: boolean
      history: (number | null)[]
    } | null = null
    const events: BehaviorEvent[] = []
    function breakEvidence() {
      states = states.map((s) => ({ ...latch(), active: s.active }))
    }
    const stream = windows(c, (short, long, decision) => {
      const group = (ms: number) => Math.floor(((startHour + ms / 3600000) % 24) / c.bucketHours)
      const index = group(long.endMs - 0.001)
      if (bucket !== index) {
        states = keys.map(latch)
        bucket = index
      }
      const rows = groups[index]
      const sufficient =
        long.endMs - long.startMs >= c.seconds * 1000 - 0.001 &&
        long.coverage + 1e-9 >= c.coverage &&
        (long.quality ?? 0) >= c.quality &&
        group(long.startMs) === index
      const values = long.values
      if (decision) {
        if (!sufficient || !values) breakEvidence()
        else if (rows.length < c.samples) {
          if (!paused) rows.push({ ...values })
        } else {
          statistics(rows, c).forEach(({ key, reference, scale }, i) => {
            const s = states[i]
            const observed = values[key]
            const score = (observed - reference) / scale
            const severity =
              key === 'movement' ? -score : key === 'transitions' ? Math.abs(score) : score
            if (s.active) {
              if (severity >= c.enter) suppressed++
              s.recovered = severity <= c.exit ? s.recovered + 1 : 0
              if (s.recovered >= c.recovery) states[i] = latch()
              return
            }
            if (severity < c.enter) {
              states[i] = latch()
              return
            }
            if (s.direction !== Math.sign(score)) {
              s.direction = Math.sign(score)
              s.start = long.startMs
              s.streak = 0
              s.coverage = 1
            }
            s.coverage = Math.min(s.coverage, long.coverage)
            if (++s.streak < c.sustain) return
            s.active = true
            events.push({
              id: crypto.randomUUID(),
              subjectId,
              sessionId,
              type: key,
              startMs: s.start,
              endMs: long.endMs,
              observed,
              reference,
              score,
              coverage: s.coverage,
              baselineVersion: version + '/' + index,
              ruleVersion: 'behavior-1',
              evidence: rules[key] + ' across ' + s.streak + ' consecutive ' + c.seconds + 's windows',
              review: 'unreviewed',
            })
          })
        }
      }
      const history: (number | null)[] = snapshot?.history.slice(-59) ?? []
      history.push(short.coverage + 1e-9 >= c.coverage ? (short.values?.movement ?? null) : null)
      snapshot = {
        short,
        long,
        count: rows.length,
        required: c.samples,
        mature: rows.length === c.samples,
        unusual: states.some((s) => s.active),
        sufficient,
        history,
      }
    })
    return {
      interrupt() {
        stream.interrupt()
        breakEvidence()
      },
      push(ms: number, pose: Parameters<typeof stream.push>[1]) {
        if (token !== epoch) throw new Error('Session expired')
        stream.push(ms, pose)
        return { snapshot, events: events.splice(0), suppressed }
      },
    }
  }
  return {
    baseline(hour = 0) {
      const bucketIndex = Math.floor(hour / c.bucketHours)
      const rows = groups[bucketIndex]
      return {
        baselineVersion: version + '/' + bucketIndex,
        bucketIndex, bucketHours: c.bucketHours, sampleCount: rows.length,
        requiredSamples: c.samples, mature: rows.length === c.samples,
        statistics: rows.length ? Object.fromEntries(statistics(rows, c).map(({ key, reference, scale }) =>
          [key, { reference, scale }])) : {},
      }
    },
    progress(hour = 0) {
      if (!Number.isFinite(hour) || hour < 0 || hour >= 24) throw new RangeError('Invalid local hour')
      const rows = groups[Math.floor(hour / c.bucketHours)]
      const movement = rows.map(row => row.movement)
      const ewma = c.ewmaAlpha && rows.length
        ? movement.reduce((mean, x) => mean + c.ewmaAlpha * (x - mean))
        : null
      return { count: rows.length, required: c.samples, mature: rows.length === c.samples, ewma }
    },
    session,
    pause(value: boolean) {
      paused = value
    },
    reset() {
      epoch++
      groups.forEach((rows) => (rows.length = 0))
      version = crypto.randomUUID()
    },
    serialize: () => JSON.stringify({ schema: 1, subjectId, config: c, version, paused, groups }),
  }
}
