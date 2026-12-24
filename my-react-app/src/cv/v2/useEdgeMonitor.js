import { useEffect, useRef, useState } from 'react'
import { createDetector, extractPose } from './temporalDetector.js'
import { startResearch } from './research.js'

const missing = { tracking: 'unavailable', posture: 'unknown', movement: null }
export function useEdgeMonitor(videoRef, running, profile, research, onEvent, onFailure, onFrame) {
  const model = useRef(null)
  const epoch = useRef(0)
  const cleanup = useRef(null)
  const [modelStatus, setStatus] = useState('idle')
  const [sample, setSample] = useState({})
  const [researchState, setResearch] = useState('')
  const callbacks = useRef({ onEvent, onFailure, onFrame })
  useEffect(() => {
    callbacks.current = { onEvent, onFailure, onFrame }
  }, [onEvent, onFailure, onFrame])

  function release() {
    epoch.current++
    cleanup.current?.()
    cleanup.current = null
    model.current?.close()
    model.current = null
  }
  function stopModel() {
    release()
    setStatus('idle')
    setResearch('')
    setSample({})
  }
  useEffect(() => () => release(), [])

  async function prepareSource() {
    const token = ++epoch.current
    setStatus('loading')
    try {
      const { loadPoseModel } = await import('./poseModel.js')
      if (token !== epoch.current) return false
      const instance = await loadPoseModel()
      if (token !== epoch.current) {
        instance.close()
        return false
      }
      model.current = instance
      setStatus('ready')
      return true
    } catch {
      if (token === epoch.current) setStatus('error')
      return false
    }
  }

  useEffect(() => {
    if (!running || modelStatus !== 'ready') return
    const detector = createDetector()
    let frame,
      last = -1,
      wall = performance.now(),
      stalled = false,
      failures = 0
    const experiment = research
      ? startResearch((state, event) => {
          setResearch(state)
          if (event) callbacks.current.onEvent(event)
        })
      : null
    function interrupt() {
      profile.interrupt()
      detector.reset()
      setSample({})
      if (experiment) {
        experiment.close()
        setResearch('Tracking interrupted · restart source for research')
      }
    }
    function tick(now) {
      const video = videoRef.current
      if (!video || !model.current) return
      const t = video.currentTime * 1000
      if (video.readyState < 2 || video.paused || video.ended || (t - last < 99 && last >= 0)) {
        if (!stalled && now - wall > 600) {
          stalled = true
          interrupt()
        }
      } else {
        stalled = false
        last = t
        wall = now
        let landmarks = null
        try {
          landmarks = model.current.detectForVideo(video, now).landmarks?.[0] ?? null
          failures = 0
        } catch {
          if (++failures >= 3) {
            callbacks.current.onFailure()
            return
          }
        }
        const pose = extractPose(landmarks, video.videoWidth / video.videoHeight)
        const result = profile.push(t, pose)
        if (result) {
          if (result.interrupted) interrupt()
          const next = detector.update(pose, t)
          callbacks.current.onFrame(!!pose, result.snapshot)
          setSample({ observation: next, snapshot: result.snapshot })
          result.events.forEach((event) => callbacks.current.onEvent(event))
          void experiment?.push({ t, width: video.videoWidth, height: video.videoHeight, landmarks })
        }
      }
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    let disposed = false
    function dispose() {
      if (disposed) return
      disposed = true
      cancelAnimationFrame(frame)
      experiment?.close()
    }
    cleanup.current = dispose
    return dispose
  }, [running, modelStatus, profile, research, videoRef])
  return {
    modelStatus,
    prepareSource,
    stopModel,
    researchState,
    observation: sample.observation ?? missing,
    snapshot: sample.snapshot,
  }
}
