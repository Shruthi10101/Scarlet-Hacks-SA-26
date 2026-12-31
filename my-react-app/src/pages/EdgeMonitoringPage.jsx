import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { Camera, Upload, ShieldCheck, Activity } from 'lucide-react'
import { useEdgeMonitor } from '../cv/v2/useEdgeMonitor.js'
import { createSource } from '../cv/behavior/source.ts'
import { edgeSession } from '../services/edgeSession.js'
import './EdgeMonitoringPage.css'

export default function EdgeMonitoringPage({ sharing }) {
  const remote = useRef(null)
  const [sync, setSync] = useState('Sharing inactive')

  const videoRef = useRef(null)
  const streamRef = useRef(null)
  const urlRef = useRef(null)
  const sourceEpoch = useRef(0)
  const [source, setSource] = useState(null)
  const [running, setRunning] = useState(false)
  const [research, setResearch] = useState(false)
  const [pending, setPending] = useState(false)
  const [consent, setConsent] = useState(false)
  const [error, setError] = useState('')
  const [events, setEvents] = useState([])
  const [profile, setProfile] = useState(() => createSource(sharing?.subjectId))
  const [paused, setPaused] = useState(false)
  const { modelStatus, observation, snapshot, prepareSource, stopModel, researchState } = useEdgeMonitor(
    videoRef,
    running,
    profile,
    research,
    (event) => {
      remote.current?.event(event)
      setEvents((prev) => [event, ...prev].slice(0, 100))
    },
    () => {
      stop()
      setError('Pose processing failed. Reconnect the source to retry.')
    },
    (tracked, snap) => remote.current?.frame(tracked, snap, profile),
  )
  const disabled = !consent || pending || running

  function disposeSource() {
    sourceEpoch.current++
    streamRef.current?.getTracks().forEach((t) => t.stop())
    streamRef.current = null
    if (urlRef.current) URL.revokeObjectURL(urlRef.current)
    urlRef.current = null
    const video = videoRef.current
    if (video) {
      video.pause()
      video.srcObject = null
      video.removeAttribute('src')
      video.load()
    }
  }

  function resetSession(starting = false) {
    stop(starting)
    setProfile(createSource(sharing?.subjectId))
    setError('')
    setEvents([])
  }

  function stop(starting = false, flush = false) {
    const session = remote.current
    remote.current = null
    if (session) {
      const token = sourceEpoch.current + 1
      setSync('Ending session')
      session
        .close(!flush)
        .then(() => {
          if (token === sourceEpoch.current) setSync('Sharing stopped')
        })
        .catch(() => {
          if (token === sourceEpoch.current)
            setSync('Sync or session end unconfirmed. Check session history.')
        })
    }
    if (!starting) setResearch(false)
    stopModel()
    setPaused(false)
    profile.close()
    setPending(false)
    disposeSource()
    setRunning(false)
    setSource(null)
  }

  const endPage = useEffectEvent(() => {
    setConsent(false)
    resetSession()
  })
  const expire = useEffectEvent(() => {
    stop()
    setError('Connection timed out. Check permissions or connectivity and retry.')
  })
  useEffect(() => {
    if (!pending) return
    const timer = setTimeout(() => expire(), 45000)
    return () => clearTimeout(timer)
  }, [pending])
  useEffect(() => {
    const hide = () => endPage()
    window.addEventListener('pagehide', hide)
    return () => window.removeEventListener('pagehide', hide)
  }, [])
  useEffect(
    () => () => {
      void remote.current?.close().catch(() => {})
      remote.current = null
      sourceEpoch.current++
      streamRef.current?.getTracks().forEach((t) => t.stop())
      if (urlRef.current) URL.revokeObjectURL(urlRef.current)
    },
    [],
  )

  async function startCamera() {
    resetSession(true)
    const epoch = sourceEpoch.current
    setPending(true)
    const ready = await prepareSource()
    if (epoch !== sourceEpoch.current) return
    if (!ready) {
      setPending(false)
      return
    }
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('Camera requires HTTPS or localhost.')
      const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false })
      if (epoch !== sourceEpoch.current || !videoRef.current) {
        stream.getTracks().forEach((t) => t.stop())
        return
      }
      streamRef.current = stream
      stream.getVideoTracks().forEach((track) =>
        track.addEventListener(
          'ended',
          () => {
            if (epoch === sourceEpoch.current) {
              stop()
              setError('Camera disconnected.')
            }
          },
          { once: true },
        ),
      )
      videoRef.current.srcObject = stream
      await videoRef.current.play()
      if (epoch === sourceEpoch.current) {
        if (sharing) {
          setSync('Checking device and consent')
          remote.current = edgeSession(sharing, setSync, (message) => {
            if (epoch === sourceEpoch.current) {
              stop()
              setError(message)
            }
          })
          await remote.current.start(videoRef.current)
          if (epoch !== sourceEpoch.current) return
        }
        setSource('camera')
        setPending(false)
        setRunning(true)
      }
    } catch (e) {
      if (epoch === sourceEpoch.current) {
        stop()
        setError(e.message || 'Camera could not be started.')
      }
    }
  }

  async function startFile(file) {
    if (!file) return
    resetSession(true)
    if (!file.type.startsWith('video/')) {
      setError('Choose a supported video file.')
      return
    }
    const epoch = sourceEpoch.current
    setPending(true)
    const ready = await prepareSource()
    if (epoch !== sourceEpoch.current) return
    if (!ready) {
      setPending(false)
      return
    }
    try {
      const url = URL.createObjectURL(file)
      urlRef.current = url
      videoRef.current.src = url
      await videoRef.current.play()
      if (epoch === sourceEpoch.current) {
        setSource('local video')
        setPending(false)
        setRunning(true)
      }
    } catch {
      if (epoch === sourceEpoch.current) {
        stop()
        setError('This file could not be played.')
      }
    }
  }

  const tracking = running && observation.tracking === 'observed'
  const { count, required } = snapshot ?? { count: 0, required: 6 }
  const summary = snapshot?.long
  const status = !running
    ? pending
      ? 'Connecting'
      : 'No active session'
    : !tracking
      ? 'Monitoring unavailable'
      : !snapshot?.sufficient
        ? 'Insufficient observations'
        : !snapshot.mature
          ? paused
            ? 'Learning paused'
            : 'Learning baseline'
          : snapshot.unusual
            ? 'Unusual observed behavior'
            : 'Monitoring available'
  const history = snapshot?.history ?? []
  const peak = Math.max(0.01, ...history.filter((v) => v !== null))
  return (
    <main className="edge-page">
      <header className="edge-header">
        <div>
          <span className="edge-eyebrow">SIGNALCARE / MONITORING LAB</span>
          <h1>Behavioral monitoring</h1>
          <p>Observe movement patterns from a camera or local video. Experimental research prototype.</p>
        </div>
        <span className="edge-pill">
          <ShieldCheck size={16} /> Local video processing
        </span>
      </header>
      <div className="edge-notice">
        {sharing ? sync : 'Local session only · Backend disconnected.'} Automatic fall alerts and
        emergency notifications are disabled. Observations are experimental and require human review.
      </div>
      <section className="edge-panel">
        <div className="edge-panel-heading">
          <h2>Video source</h2>
          <span className="edge-pill" role="status">
            {modelStatus === 'loading'
              ? 'Loading model'
              : modelStatus === 'error'
                ? 'Model unavailable'
                : pending
                  ? 'Connecting source'
                  : running
                    ? 'Model ready'
                    : 'Disconnected'}
          </span>
        </div>
        <p className="edge-muted">
          Use one person per session. Starting a source clears previous reviews. Each source start or
          tracking loss restarts learning. Stop before anyone else enters the frame. The camera cannot
          verify identity.
        </p>
        <div className="edge-actions">
          <button
            className="edge-secondary"
            disabled={!running}
            aria-pressed={paused}
            onClick={() => {
              profile.pause(!paused)
              setPaused(!paused)
            }}
          >
            {paused ? 'Resume learning' : 'Pause learning'}
          </button>
          <button className="edge-secondary" onClick={() => resetSession()}>
            Stop, clear events &amp; reset profile
          </button>
        </div>
        <label className="edge-consent">
          <input
            type="checkbox"
            checked={consent}
            onChange={(e) => {
              setConsent(e.target.checked)
              if (!e.target.checked) {
                setResearch(false)
                resetSession()
              }
            }}
          />{' '}
          Everyone shown has consented to this experimental monitoring.
        </label>
        <label className="edge-consent">
          <input
            type="checkbox"
            disabled={disabled}
            checked={research}
            onChange={(e) => setResearch(e.target.checked)}
          />{' '}
          Opt in to Phase 3C research for this session. Experimental fall-like observations may be wrong
          or missed. Requires a separately provisioned local model.
        </label>
        {research && running && <p role="status">Phase 3C research · {researchState || 'Starting'}</p>}
        <div className="edge-actions">
          <button disabled={disabled} onClick={startCamera}>
            <Camera size={17} /> Connect camera
          </button>
          {!sharing && (
            <label className={`edge-upload ${disabled ? 'disabled' : ''}`}>
              <Upload size={17} /> Open local video
              <input
                type="file"
                accept="video/*"
                disabled={disabled}
                onChange={(e) => {
                  startFile(e.target.files?.[0])
                  e.target.value = ''
                }}
              />
            </label>
          )}
          <button
            className="edge-secondary"
            onClick={() => stop(false, true)}
            disabled={!running && !pending}
          >
            Stop & release source
          </button>
        </div>
        {error && (
          <p role="alert" className="edge-error">
            {error}
          </p>
        )}
        {modelStatus === 'error' && (
          <p role="alert" className="edge-error">
            The pose model failed to load. Check connectivity and retry the source.
          </p>
        )}
        <div className="edge-video">
          <video
            ref={videoRef}
            muted
            playsInline
            onEnded={() => stop()}
            onError={() => {
              if (running) {
                stop()
                setError('Video playback failed.')
              }
            }}
          />
          {!running && (
            <div className="edge-placeholder">
              <Camera size={34} />
              <span>No active source</span>
            </div>
          )}
        </div>
        <p className="edge-muted">
          {source ? `Source: ${source}` : 'No camera or video connected.'} Raw footage is not uploaded by
          this page. Model assets are fetched from third-party hosts.
        </p>
      </section>
      <div className="edge-metrics">
        <section className="edge-panel">
          <span>Tracking</span>
          <strong>{tracking ? 'Observed' : 'Unavailable'}</strong>
        </section>
        <section className="edge-panel">
          <span>Torso orientation</span>
          <strong>{tracking ? observation.posture : '—'}</strong>
        </section>
        <section className="edge-panel">
          <span>Movement (torso lengths/s)</span>
          <strong>
            {tracking && observation.movement !== null ? observation.movement.toFixed(2) : '—'}
          </strong>
        </section>
        <section className="edge-panel">
          <span>Session</span>
          <strong>{running ? 'Active' : pending ? 'Starting' : 'Stopped'}</strong>
        </section>
      </div>
      <section className="edge-panel">
        <div className="edge-panel-heading">
          <h2>Personal activity</h2>
          <span className="edge-pill" role="status">
            {status}
          </span>
        </div>
        <p>
          Experimental baseline ·{' '}
          {!running
            ? 'Inactive'
            : count === required
              ? 'Warm-up complete'
              : paused
                ? 'Learning paused'
                : 'Learning'}{' '}
          · {count}/{required} qualifying 30s windows
        </p>
        <p className="edge-muted">
          Three minutes is the minimum experimental warm-up. It does not establish representative
          long-term behavior.
        </p>
        {summary && (
          <>
            <p className="edge-muted">
              Last completed seconds (up to 30) ending at {(summary.endMs / 1000).toFixed(1)}s ·{' '}
              {(summary.coverage * 100).toFixed(0)}% coverage · mean visibility{' '}
              {summary.quality?.toFixed(2) ?? '—'}
            </p>
            <p>
              {summary.values
                ? `Active ${summary.active.toFixed(1)}s · Inactive ${summary.inactive.toFixed(1)}s · Longest still period ${summary.values.stillSeconds.toFixed(1)}s · `
                : ''}
              Missing {summary.missing.toFixed(1)}s
            </p>
            <div className="edge-history" role="img" aria-label="Rolling movement over the last minute">
              {history.map((v, i) => (
                <span
                  key={i}
                  title={v === null ? 'Insufficient coverage' : v.toFixed(3) + ' torso lengths/s'}
                  style={{
                    height: v === null ? '100%' : Math.max(2, (100 * v) / peak) + '%',
                    background: v === null ? '#d9e4df' : '#286a57',
                  }}
                />
              ))}
            </div>
            <p className="edge-muted">
              Movement · trailing 5s mean, one bar per second · gray indicates low coverage · peak{' '}
              {history.some((v) => v !== null)
                ? Math.max(...history.filter((v) => v !== null)).toFixed(2)
                : '—'}{' '}
              torso lengths/s
            </p>
          </>
        )}
      </section>
      <section className="edge-panel">
        <div className="edge-panel-heading">
          <h2>
            <Activity size={18} /> Session observations
          </h2>
          <span className="edge-muted">
            {events.length} events · {sharing ? 'session view' : 'in-memory only'}
          </span>
        </div>
        {events.length === 0 ? (
          <p className="edge-muted">
            No events recorded in this session. This does not establish that a person is safe.
          </p>
        ) : (
          events.map((event) => (
            <article key={event.id} className="edge-event">
              {event.experimental ? (
                <>
                  <h3>Research only · Fall-like movement</h3>
                  <p>
                    At {(event.endMs / 1000).toFixed(1)}s · uncalibrated score {event.score.toFixed(2)} ·
                    coverage {(event.coverage * 100).toFixed(0)}%. This does not confirm a fall.
                  </p>
                </>
              ) : (
                <>
                  <h3>{event.evidence}</h3>
                  <p>
                    {(event.startMs / 1000).toFixed(1)}–{(event.endMs / 1000).toFixed(1)}s · latest{' '}
                    {event.observed.toFixed(2)} vs median {event.reference.toFixed(2)}{' '}
                    {event.type === 'transitions'
                      ? 'changes/min'
                      : event.type === 'stillSeconds'
                        ? 's'
                        : 'torso lengths/s'}{' '}
                    · deviation {event.score.toFixed(2)} · minimum coverage{' '}
                    {(event.coverage * 100).toFixed(0)}%
                  </p>
                </>
              )}
              {sharing ? (
                <p>
                  {event.experimental
                    ? 'Research only · no alert'
                    : 'Review synchronized events in history below.'}
                </p>
              ) : (
                <>
                  <div className="edge-actions">
                    {['observed', 'dismissed', 'uncertain'].map((review) => (
                      <button
                        key={review}
                        className="edge-secondary"
                        aria-pressed={event.review === review}
                        onClick={() =>
                          setEvents((prev) =>
                            prev.map((item) => (item.id === event.id ? { ...item, review } : item)),
                          )
                        }
                      >
                        {review}
                      </button>
                    ))}
                  </div>
                  <span className="edge-muted">Review: {event.review}</span>
                </>
              )}
            </article>
          ))
        )}
      </section>
    </main>
  )
}
