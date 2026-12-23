import { useEffect, useRef, useState } from 'react';
import { FilesetResolver, PoseLandmarker } from '@mediapipe/tasks-vision';
import { createDetector, extractPose } from './temporalDetector.js';

const missing = { tracking: 'unavailable', posture: 'unknown', movement: null, phase: 'unavailable', event: null };

export function useEdgeMonitor(videoRef, running, generation, onEvent) {
  const model = useRef(null);
  const [modelStatus, setModelStatus] = useState('loading');
  const [sample, setSample] = useState({ generation: -1, observation: missing });
  const callback = useRef(onEvent);
  useEffect(() => { callback.current = onEvent; }, [onEvent]);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const vision = await FilesetResolver.forVisionTasks('https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.34/wasm');
        const instance = await PoseLandmarker.createFromOptions(vision, {
          baseOptions: { modelAssetPath: 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/latest/pose_landmarker_lite.task' },
          runningMode: 'VIDEO', numPoses: 1,
        });
        if (cancelled) instance.close();
        else { model.current = instance; setModelStatus('ready'); }
      } catch {
        if (!cancelled) setModelStatus('error');
      }
    }
    load();
    return () => { cancelled = true; model.current?.close(); model.current = null; };
  }, []);

  useEffect(() => {
    if (!running || modelStatus !== 'ready') return;
    let frame, lastMedia = -1, lastFrameWall = performance.now(), lastInferenceWall = -Infinity;
    const detector = createDetector();
    function tick(now) {
      const video = videoRef.current;
      if (!video || !model.current) return;
      if (video.readyState < 2 || video.paused || video.ended || video.currentTime === lastMedia) {
        if (now - lastFrameWall > 600) {
          detector.update(null, video.currentTime * 1000);
          setSample({ generation, observation: missing });
        }
      } else if (now - lastInferenceWall >= 100) {
        lastInferenceWall = now;
        lastFrameWall = now;
        lastMedia = video.currentTime;
        try {
          // MediaPipe requires its own monotonically increasing clock; detection rules use source time.
          const result = model.current.detectForVideo(video, now);
          const pose = extractPose(result.landmarks?.[0], video.videoWidth / video.videoHeight);
          const next = detector.update(pose, lastMedia * 1000);
          setSample({ generation, observation: next });
          if (next.event) callback.current(next.event);
        } catch {
          detector.update(null, lastMedia * 1000);
          setSample({ generation, observation: missing });
        }
      }
      frame = requestAnimationFrame(tick);
    }
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [running, generation, modelStatus, videoRef]);

  return { modelStatus, observation: running && modelStatus === 'ready' && sample.generation === generation ? sample.observation : missing };
}
