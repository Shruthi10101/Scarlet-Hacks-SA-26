import test from 'node:test';
import assert from 'node:assert/strict';
import { createDetector, extractPose } from '../src/cv/v2/temporalDetector.js';
const p = (angle=0, hipY=.35, q=1) => ({angle, hipY, torso:.2, centerX:.5, centerY:hipY-.1, quality:q});
function replay(detector, samples) {
  return samples.map(([t, pose]) => detector.update(pose,t)).filter(s=>s.event).map(s=>s.event);
}
const fall = [[0,p()], [300,p(40,.45)], [500,p(75,.55)], [750,p(80,.55)], [1000,p(80,.55)], [1250,p(80,.55)]];
test('stationary horizontal posture never triggers', () => {
  assert.equal(replay(createDetector(), Array.from({length:12},(_,i)=>[i*250,p(90,.55)])).length,0);
});
test('rapid descent and sustained horizontal posture emits one event', () => {
  const events=replay(createDetector(), [...fall,[1500,p(80,.55)],[1750,p(80,.55)]]);
  assert.equal(events.length,1);
  assert.equal(events[0].type,'possible_fall');
  assert.ok(events[0].evidence.horizontalDurationMs>=750);
});
test('ordinary sit with inclined torso does not trigger', () => {
  assert.equal(replay(createDetector(),[[0,p()],[250,p(20,.5)],[500,p(30,.55)],[750,p(30,.55)]]).length,0);
});
test('slow controlled transition without recent rapid descent does not trigger', () => {
  const samples=Array.from({length:14},(_,i)=>[i*250,p(Math.min(90,i*7),.35+i*.012)]);
  assert.equal(replay(createDetector(),samples).length,0);
});
test('tracking loss breaks candidate evidence', () => {
  const samples=[[0,p()],[250,p(80,.55)],[500,null],[750,p(80,.55)],[1000,p(80,.55)],[1250,p(80,.55)],[1500,p(80,.55)]];
  assert.equal(replay(createDetector(),samples).length,0);
});
test('tracking gap cancels candidate', () => {
  assert.equal(replay(createDetector(),[[0,p()],[250,p(80,.55)],[1000,p(80,.55)],[1250,p(80,.55)],[1500,p(80,.55)],[1750,p(80,.55)]]).length,0);
});
test('low visibility is unavailable rather than zero movement', () => {
  const s=createDetector().update(p(0,.35,.2),0);
  assert.equal(s.tracking,'unavailable'); assert.equal(s.movement,null);
});
test('movement uses elapsed media time and torso scale', () => {
  const d=createDetector(); d.update(p(),0);
  assert.ok(Math.abs(d.update(p(0,.45),250).movement-2)<1e-9);
});
test('seek backwards cancels transition rather than reusing stale evidence', () => {
  const d=createDetector(); d.update(p(),1000); d.update(p(80,.55),1250);
  assert.equal(replay(d,[[0,p(80,.55)],[250,p(80,.55)],[500,p(80,.55)],[750,p(80,.55)]]).length,0);
});
test('new event requires upright recovery', () => {
  const d=createDetector(); assert.equal(replay(d,fall).length,1);
  const recovery=[[1500,p()],[1750,p()],[2000,p()],[2250,p()]];
  assert.equal(replay(d,[...recovery,...fall.slice(1).map(([t,s])=>[2250+t,s])]).length,1);
});
test('extract requires visible torso landmarks', () => {
  const points=Array.from({length:33},()=>({x:.5,y:.2,visibility:1}));
  points[23].y=points[24].y=.4;
  assert.equal(extractPose(points).angle,0);
  points[23].visibility=.1;
  assert.equal(extractPose(points),null);
});
test('reset clears latch and prior history', () => {
  const d=createDetector(); assert.equal(replay(d,fall).length,1);
  d.reset(); assert.equal(replay(d,fall).length,1);
});
