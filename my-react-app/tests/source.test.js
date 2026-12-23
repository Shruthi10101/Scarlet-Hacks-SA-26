import test from 'node:test'
import assert from 'node:assert/strict'
import { createSource } from '../src/cv/behavior/source.ts'
import { pose, trajectory } from '../evaluation/synthetic.js'

function activeSource() {
  const source = createSource()
  const run = trajectory(source)
  assert.equal(run(179).snapshot.mature, false)
  assert.equal(run(1).snapshot.mature, true)
  const result = run(60, 0)
  assert.equal(result.snapshot.unusual, true)
  return { source, event: result.events[0] }
}

test('replacement starts a distinct subject, session and baseline even for identical input', () => {
  const first = activeSource()
  first.source.close()
  assert.equal(first.source.push(240100, pose()), null)
  const second = activeSource()
  for (const key of ['subjectId', 'sessionId', 'baselineVersion', 'id'])
    assert.notEqual(first.event[key], second.event[key])
})

test('closing for consent withdrawal or reset discards pending evidence and ignores late frames', () => {
  const source = createSource()
  const run = trajectory(source)
  run(180)
  assert.equal(run(30, 0).events.length, 0)
  source.close()
  assert.equal(source.push(240000, pose()), null)
  const fresh = trajectory(createSource())(30, 0)
  assert.equal(fresh.snapshot.count, 1)
  assert.equal(fresh.snapshot.unusual, false)
  assert.equal(fresh.events.length, 0)
})

for (const [name, interrupt] of [
  ['missing pose', s => s.push(240100, null)],
  ['invalid landmark', s => s.push(240100, pose(NaN))],
  ['wall-clock stall', s => s.interrupt()],
  ['media gap', s => s.push(241000, pose())],
]) {
  test(name + ' clears learned history, movement continuity and active anomaly state', () => {
    const { source } = activeSource()
    interrupt(source)
    let result
    for (let t = 241100; t <= 243000; t += 100) result = source.push(t, pose())
    assert.equal(result.snapshot.count, 0)
    assert.equal(result.snapshot.mature, false)
    assert.equal(result.snapshot.unusual, false)
    assert.ok(result.snapshot.history.length <= 2)
    assert.equal(result.snapshot.long.values.movement, 0)
    assert.equal(result.suppressed, 0)
    assert.deepEqual(result.events, [])
  })
}

test('late missing samples cannot reset a current session and pause survives tracking loss', () => {
  const source = createSource()
  const run = trajectory(source)
  run(30)
  assert.equal(source.push(29000, null), null)
  assert.equal(run(1).snapshot.count, 1)
  source.pause(true)
  source.interrupt()
  assert.equal(run(60).snapshot.count, 0)
})
