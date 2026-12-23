import { useEffect, useRef, useState } from 'react';
import { Camera, Upload, ShieldCheck, Activity } from 'lucide-react';
import { useEdgeMonitor } from '../cv/v2/useEdgeMonitor.js';
import { createSource } from '../cv/behavior/source.ts'
import './EdgeMonitoringPage.css';

export default function EdgeMonitoringPage() {
  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const urlRef = useRef(null);
  const sourceEpoch = useRef(0);
  const [source, setSource] = useState(null);
  const [running, setRunning] = useState(false);
  const [generation, setGeneration] = useState(0);
  const [consent, setConsent] = useState(false);
  const [error, setError] = useState('');
  const [events, setEvents] = useState([]);
  const [profile, setProfile] = useState(createSource)
  const [paused, setPaused] = useState(false)
  const { modelStatus, observation, snapshot, prepareSource } = useEdgeMonitor(videoRef, running, generation, profile,
    event => {
      const entry = { ...event, id: event.sessionId ? event.id : crypto.randomUUID(), review: 'unreviewed' }
      setEvents(prev => [entry, ...prev].slice(0,100))
    });

  function disposeSource() {
    sourceEpoch.current++;
    streamRef.current?.getTracks().forEach(t => t.stop());
    streamRef.current = null;
    if (urlRef.current) URL.revokeObjectURL(urlRef.current);
    urlRef.current = null;
    const video = videoRef.current;
    if (video) { video.pause(); video.srcObject = null; video.removeAttribute('src'); video.load(); }
  }

  function resetSession() {
    stop()
    profile.close()
    setProfile(createSource())
    setPaused(false)
    setGeneration(n => n + 1)
    setEvents([])
  }

  function stop() {
    disposeSource();
    setRunning(false); setSource(null);
  }

  useEffect(() => () => {
    sourceEpoch.current++;
    streamRef.current?.getTracks().forEach(t => t.stop());
    if (urlRef.current) URL.revokeObjectURL(urlRef.current);
  }, []);

  async function startCamera() {
    resetSession(); setError('');
    const epoch=sourceEpoch.current;
    if (!await prepareSource() || epoch !== sourceEpoch.current) return
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('Camera requires HTTPS or localhost.');
      const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      if (epoch !== sourceEpoch.current || !videoRef.current) { stream.getTracks().forEach(t=>t.stop()); return; }
      streamRef.current = stream;
      stream.getVideoTracks().forEach(track => track.addEventListener('ended', () => {
        if (epoch === sourceEpoch.current) { stop(); setError('Camera disconnected.'); }
      }, { once: true }));
      videoRef.current.srcObject = stream;
      await videoRef.current.play();
      if (epoch === sourceEpoch.current) { setSource('camera'); setRunning(true); }
    } catch (e) {
      if (epoch === sourceEpoch.current) { stop(); setError(e.message || 'Camera could not be started.'); }
    }
  }

  async function startFile(file) {
    if (!file) return;
    resetSession(); setError('');
    if (!file.type.startsWith('video/')) { setError('Choose a supported video file.'); return; }
    const epoch=sourceEpoch.current;
    if (!await prepareSource() || epoch !== sourceEpoch.current) return
    try {
      const url=URL.createObjectURL(file); urlRef.current=url;
      videoRef.current.src=url;
      await videoRef.current.play();
      if (epoch === sourceEpoch.current) { setSource('local video'); setRunning(true); }
    } catch {
      if (epoch === sourceEpoch.current) { stop(); setError('This file could not be played.'); }
    }
  }

  const tracking = running && observation.tracking === 'observed';
  const { count, required } = snapshot ?? { count: 0, required: 6 }
  const summary = snapshot?.long
  const status = !tracking ? 'Monitoring unavailable' : !snapshot?.sufficient ? 'Insufficient observations' :
    !snapshot.mature ? (paused ? 'Learning paused' : 'Learning baseline') : snapshot.unusual ? 'Unusual observed behavior' : 'Monitoring available'
  const history = snapshot?.history ?? []
  const peak = Math.max(0.01,...history.filter(v => v !== null))
  return (
    <main className="edge-page">
      <header className="edge-header">
        <div><span className="edge-eyebrow">SIGNALCARE / MONITORING LAB</span>
          <h1>Behavioral monitoring</h1>
          <p>Observe movement patterns from a camera or local video. Experimental research prototype.</p>
        </div>
        <span className="edge-pill"><ShieldCheck size={16}/> Local video processing</span>
      </header>
      <div className="edge-notice">Not a medical device or emergency monitoring service. A possible event is an observation for human review, not a diagnosis or confirmation of a fall.</div>
      <section className="edge-panel">
        <div className="edge-panel-heading"><h2>Video source</h2><span className="edge-pill">{modelStatus === 'ready' ? 'Model ready' : modelStatus === 'error' ? 'Model unavailable' : 'Loading model'}</span></div>
        <p className="edge-muted">Use one person per session. Each source start or tracking loss restarts learning. Stop before anyone else enters the frame. The camera cannot verify identity.</p>
        <div className="edge-actions">
          <button className="edge-secondary" aria-pressed={paused} onClick={() => {
            profile.pause(!paused)
            setPaused(!paused)
          }}>{paused ? 'Resume learning' : 'Pause learning'}</button>
          <button className="edge-secondary" onClick={resetSession}>Stop, clear events &amp; reset profile</button>
        </div>
        <label className="edge-consent"><input type="checkbox" checked={consent} onChange={e=>{setConsent(e.target.checked);if(!e.target.checked)resetSession();}}/> Everyone shown has consented to this experimental monitoring.</label>
        <div className="edge-actions">
          <button disabled={!consent || modelStatus!=='ready'} onClick={startCamera}><Camera size={17}/> Connect camera</button>
          <label className={`edge-upload ${!consent || modelStatus!=='ready' ? 'disabled':''}`}><Upload size={17}/> Open local video<input type="file" accept="video/*" disabled={!consent || modelStatus!=='ready'} onChange={e=>{startFile(e.target.files?.[0]);e.target.value='';}}/></label>
          <button className="edge-secondary" onClick={stop} disabled={!running}>Stop & release source</button>
        </div>
        {error && <p role="alert" className="edge-error">{error}</p>}
        {modelStatus==='error' && <p role="alert" className="edge-error">The pose model failed to load. Check connectivity and reload the page.</p>}
        <div className="edge-video"><video ref={videoRef} muted playsInline onEnded={stop} onError={()=>{ if (running) {stop();setError('Video playback failed.');}}}/>
          {!running && <div className="edge-placeholder"><Camera size={34}/><span>No active source</span></div>}
        </div>
        <p className="edge-muted">{source ? `Source: ${source}`:'No camera or video connected.'} Raw footage is not uploaded by this page. Model assets are fetched from third-party hosts.</p>
      </section>
      <div className="edge-metrics">
        <section className="edge-panel"><span>Tracking</span><strong>{tracking?'Observed':'Unavailable'}</strong></section>
        <section className="edge-panel"><span>Torso orientation</span><strong>{tracking?observation.posture:'—'}</strong></section>
        <section className="edge-panel"><span>Movement (torso lengths/s)</span><strong>{tracking && observation.movement!==null ? observation.movement.toFixed(2):'—'}</strong></section>
        <section className="edge-panel"><span>Detection state</span><strong>{tracking?observation.phase:'Not observed'}</strong></section>
      </div>
      <section className="edge-panel">
        <div className="edge-panel-heading"><h2>Personal activity</h2><span className="edge-pill" role="status">{status}</span></div>
        <p>Experimental baseline · {count === required ? 'Warm-up complete' : paused ? 'Learning paused' : 'Learning'} · {count}/{required} qualifying 30s windows</p>
        <p className="edge-muted">Three minutes is the minimum experimental warm-up. It does not establish representative long-term behavior.</p>
        {summary && <>
          <p className="edge-muted">Last completed seconds (up to 30) ending at {(summary.endMs/1000).toFixed(1)}s · {(summary.coverage*100).toFixed(0)}% coverage · mean visibility {summary.quality?.toFixed(2) ?? '—'}</p>
          <p>{summary.values ? `Active ${summary.active.toFixed(1)}s · Inactive ${summary.inactive.toFixed(1)}s · Longest still period ${summary.values.stillSeconds.toFixed(1)}s · ` : ''}Missing {summary.missing.toFixed(1)}s</p>
          <div className="edge-history" role="img" aria-label="Rolling movement over the last minute">
            {history.map((v,i) => <span key={i} title={v === null ? 'Insufficient coverage' : v.toFixed(3)+' torso lengths/s'}
              style={{height:v === null ? '100%' : Math.max(2,100*v/peak)+'%',background:v === null ? '#d9e4df':'#286a57'}}/>)}
          </div>
          <p className="edge-muted">Movement · trailing 5s mean, one bar per second · gray indicates low coverage · peak {history.some(v=>v!==null) ? Math.max(...history.filter(v=>v!==null)).toFixed(2) : '—'} torso lengths/s</p>
        </>}
      </section>
      <section className="edge-panel">
        <div className="edge-panel-heading"><h2><Activity size={18}/> Session observations</h2><span className="edge-muted">{events.length} events · in-memory only</span></div>
        {events.length===0?<p className="edge-muted">No events recorded in this session. This does not establish that a person is safe.</p>:events.map(event=><article key={event.id} className="edge-event">
          {event.sessionId ? <>
            <h3>{event.evidence}</h3>
            <p>{(event.startMs/1000).toFixed(1)}–{(event.endMs/1000).toFixed(1)}s · latest {event.observed.toFixed(2)} vs median {event.reference.toFixed(2)} {event.type==='transitions'?'changes/min':event.type==='stillSeconds'?'s':'torso lengths/s'} · deviation {event.score.toFixed(2)} · minimum coverage {(event.coverage*100).toFixed(0)}%</p>
          </> : <><h3>Possible fall-like transition</h3><p>At {(event.timestampMs/1000).toFixed(1)}s in source · descent {event.evidence.descentTorsoLengths.toFixed(2)} torso lengths · horizontal torso for {event.evidence.horizontalDurationMs}ms</p></>}
          <div className="edge-actions">{['observed','dismissed','uncertain'].map(review=><button key={review} className="edge-secondary" aria-pressed={event.review===review} onClick={()=>setEvents(prev=>prev.map(item=>item.id===event.id?{...item,review}:item))}>{review}</button>)}</div>
          <span className="edge-muted">Review: {event.review}</span>
        </article>)}
      </section>
    </main>
  );
}
