import { useCallback, useEffect, useRef, useState } from 'react';
import { FilesetResolver, PoseLandmarker } from '@mediapipe/tasks-vision';
import { createDetector, extractPose } from './temporalDetector.js';

const missing = { tracking: 'unavailable', posture: 'unknown', movement: null, phase: 'unavailable', event: null };

export function useEdgeMonitor(videoRef, running, generation, profile, onEvent) {
  const model = useRef(null);
  const used = useRef(false);
  const loadEpoch = useRef(0);
  const [modelStatus, setModelStatus] = useState('loading');
  const [sample, setSample] = useState({ generation: -1, observation: missing });
  const callback = useRef(onEvent);
  useEffect(() => { callback.current = onEvent; }, [onEvent]);

  const loadModel = useCallback(async () => {
    const epoch = ++loadEpoch.current
    try {
      const vision = await FilesetResolver.forVisionTasks('https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.34/wasm')
      const instance = await PoseLandmarker.createFromOptions(vision, {
        baseOptions: { modelAssetPath: 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/latest/pose_landmarker_lite.task' },
        runningMode: 'VIDEO', numPoses: 1,
      })
      if (epoch !== loadEpoch.current) {
        instance.close()
        return false
      }
      model.current = instance
      used.current = false
      setModelStatus('ready')
      return true
    } catch {
      if (epoch === loadEpoch.current) setModelStatus('error')
      return false
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    queueMicrotask(() => {
      if (!cancelled) loadModel()
    })
    return () => {
      cancelled = true
      loadEpoch.current = loadEpoch.current + 1
      model.current?.close()
      model.current = null
    }
  }, [loadModel])

  // VIDEO mode tracks landmarks internally. Recreate a used tracker before
  // playing another source, including a replay of the same file.
  async function prepareSource() {
    if (!used.current) return !!model.current
    model.current?.close()
    model.current = null
    setModelStatus('loading')
    return loadModel()
  }

  useEffect(() => {
    if (!running || modelStatus !== 'ready') return;
    let frame, lastMedia = -1, lastFrameWall = performance.now(), lastInferenceWall = -Infinity;
    const detector = createDetector();
    let stalled = false
    function observe(pose, time) {
      const result = profile.push(time, pose)
      if (!result) return
      const { snapshot, events, interrupted } = result
      if (interrupted) detector.reset()
      const next = detector.update(pose, time)
      setSample({ generation, observation: next, snapshot })
      if (next.event) callback.current(next.event)
      events.forEach(event => callback.current(event))
    }
    function tick(now) {
      const video = videoRef.current;
      if (!video || !model.current) return;
      if (video.readyState < 2 || video.paused || video.ended || video.currentTime === lastMedia) {
        if (!stalled && now - lastFrameWall > 600) {
          stalled = true
          profile.interrupt()
          detector.reset();
          setSample({ generation, observation: missing });
        }
      } else if (now - lastInferenceWall >= 100) {
        lastInferenceWall = now;
        lastFrameWall = now;
        lastMedia = video.currentTime;
        stalled = false
        let pose = null
        try {
          // MediaPipe requires its own monotonically increasing clock; detection rules use source time.
          used.current = true
          const result = model.current.detectForVideo(video, now);
          pose = extractPose(result.landmarks?.[0], video.videoWidth / video.videoHeight);
        } catch {
          // Failed inference contributes missing time.
        }
        observe(pose, lastMedia * 1000)
      }
      frame = requestAnimationFrame(tick);
    }
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [running, generation, modelStatus, videoRef, profile]);

  return { modelStatus, prepareSource, snapshot: sample.generation === generation ? sample.snapshot : null, observation: running && modelStatus === 'ready' && sample.generation === generation ? sample.observation : missing };
}
