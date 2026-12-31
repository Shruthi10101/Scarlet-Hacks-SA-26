import { useCallback, useEffect, useRef, useState } from 'react'
import { request, subscribe } from '../services/api.js'
import EdgeMonitoringPage from './EdgeMonitoringPage.jsx'
import './CarePage.css'

const at = (value) => new Date(value).toLocaleString()
const number = (value) => (Number.isFinite(value) ? value.toFixed(2) : '—')
const scopes = {
  derived_observations: 'Activity and movement windows',
  behavioral_events: 'Reviewable behavioral deviations',
  baseline_snapshots: 'Experimental baseline statistics',
  model_predictions: 'Optional research predictions',
}
function useAction() {
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  async function run(fn) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await fn()
    } catch (e) {
      setError(e.message)
    } finally {
      setBusy(false)
    }
  }
  return {
    run,
    busy,
    notice: busy ? <p role="status">Working…</p> : error ? <p role="alert">{error}</p> : null,
  }
}

export default function CarePage() {
  const [auth, setAuth] = useState(null)
  const [message, setMessage] = useState('')
  const [register, setRegister] = useState(false)
  const { run, busy, notice } = useAction()
  const expire = useCallback(() => {
    setAuth(null)
    setMessage('Session expired or access removed. Sign in again.')
  }, [])
  useEffect(() => {
    if (!auth) return
    const check = () => {
      if (Date.now() >= Date.parse(auth.session.expiresAt)) expire()
    }
    const timer = setInterval(check, 1000)
    function leave() {
      setAuth(null)
    }
    window.addEventListener('pagehide', leave)
    return () => {
      clearInterval(timer)
      window.removeEventListener('pagehide', leave)
      void request('auth/logout', auth.session.token, undefined, {
        method: 'POST',
        keepalive: true,
      }).catch(() => {})
    }
  }, [auth, expire])
  function submit(e) {
    e.preventDefault()
    const fields = Object.fromEntries(new FormData(e.currentTarget))
    e.currentTarget.elements.password.value = ''
    run(async () => {
      const user = await request(register ? 'auth/register' : 'auth/login', null, fields)
      setMessage('')
      setRegister(false)
      setAuth(user)
    })
  }
  return (
    <div className="edge-page care">
      <h1>Connected care</h1>
      {!auth ? (
        <section className="edge-panel">
          <p>
            Use an account to share derived measurements and review history. For a private session use
            Local monitoring.
          </p>
          {message && <p role="status">{message}</p>}
          <form onSubmit={submit}>
            {register && (
              <label>
                Account name
                <input required name="displayName" maxLength={80} />
              </label>
            )}
            <label>
              Email
              <input name="email" required type="email" autoComplete="username" />
            </label>
            <label>
              Password
              <input
                name="password"
                type="password"
                required
                minLength={register ? 12 : 1}
                maxLength={128}
                autoComplete={register ? 'new-password' : 'current-password'}
              />
            </label>
            <button disabled={busy}>{register ? 'Register' : 'Sign in'}</button>
            <button type="button" disabled={busy} onClick={() => setRegister(!register)}>
              {register ? 'Use existing account' : 'Create account'}
            </button>
          </form>
          {notice}
        </section>
      ) : (
        <>
          <section className="edge-panel">
            <span>
              {auth.account.displayName} · Credentials stay in this tab until you leave connected
              care.{' '}
            </span>
            <button
              onClick={() => {
                setAuth(null)
                setMessage('Signed out locally. Server revocation requires connectivity.')
              }}
            >
              Sign out
            </button>
          </section>
          <Account key={auth.account.id} token={auth.session.token} expire={expire} />
        </>
      )}
    </div>
  )
}

function Account({ token, expire }) {
  const [subjects, setSubjects] = useState([])
  const [selected, select] = useState('')
  const [load, setLoad] = useState('Loading subjects…')
  const [refresh, setRefresh] = useState(0)
  const { run, busy, notice } = useAction()
  const api = useCallback(
    async (path, body, options) => {
      try {
        return await request(path, token, body, options)
      } catch (e) {
        if (e.status === 401) expire()
        throw e
      }
    },
    [token, expire],
  )
  useEffect(() => {
    let live = true
    api('subjects')
      .then(({ subjects }) => {
        if (live) {
          setSubjects(subjects)
          setLoad('')
          select(subjects[0]?.id ?? '')
        }
      })
      .catch(() => {
        if (live) setLoad('Unable to load subjects.')
      })
    return () => {
      live = false
    }
  }, [api, refresh])
  function add(e) {
    e.preventDefault()
    const form = e.currentTarget,
      displayName = form.elements.subject.value.trim()
    run(async () => {
      const row = await api('subjects', { displayName })
      setSubjects((prev) => [row, ...prev])
      select(row.id)
      form.reset()
    })
  }
  return (
    <>
      <section className="edge-panel">
        {load ? (
          <p role="status">
            {load} <button onClick={() => setRefresh((n) => n + 1)}>Retry</button>
          </p>
        ) : (
          <>
            <form onSubmit={add}>
              <label>
                Subject name
                <input required name="subject" maxLength={80} />
              </label>
              <button disabled={busy}>Add subject</button>
            </form>
            {subjects.length > 0 && (
              <label>
                Selected subject
                <select disabled={busy} value={selected} onChange={(e) => select(e.target.value)}>
                  {subjects.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.displayName} · {s.role} · {s.id.slice(0, 6)}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <p>
              Changing subjects or leaving this page stops capture and forgets the device key. Revoke
              unused devices and enroll again when returning.
            </p>
            {notice}
          </>
        )}
      </section>
      {selected && (
        <Workspace
          key={selected}
          subject={subjects.find((s) => s.id === selected)}
          api={api}
          token={token}
          expire={expire}
        />
      )}
    </>
  )
}

function Workspace({ subject, api, token, expire }) {
  const id = subject.id,
    root = 'subjects/' + id + '/'
  const [data, setData] = useState(null)
  const [device, setDevice] = useState(null)
  const [network, setNetwork] = useState('Connecting live updates…')
  const [stale, setStale] = useState(false)
  const [revision, bump] = useState(0)
  const [sharing, setSharing] = useState(false)
  const { run, busy, notice } = useAction()
  const refresh = useCallback(() => bump((x) => x + 1), [])
  const stop = useCallback(() => {
    active.current = null
    setSharing(false)
    setDevice(null)
  }, [])
  const active = useRef(null)
  const [cursor, setCursor] = useState({})
  function pageControls(kind, next) {
    return (
      <div>
        {cursor[kind] && (
          <button onClick={() => setCursor({ ...cursor, [kind]: null })}>Latest {kind}</button>
        )}
        {next && <button onClick={() => setCursor({ ...cursor, [kind]: next })}>Older {kind}</button>}
      </div>
    )
  }
  useEffect(() => {
    let timer
    const invalidate = (msg) => {
      if (
        msg.type === 'consent.withdrawn' ||
        msg.type === 'consent.granted' ||
        (msg.type === 'device.availability' &&
          msg.payload?.availability === 'REVOKED' &&
          msg.payload.deviceId === active.current)
      )
        stop()
      clearTimeout(timer)
      timer = setTimeout(refresh, 200)
    }
    const dispose = subscribe(token, id, invalidate, setNetwork, expire)
    const poll = setInterval(refresh, 20000)
    return () => {
      dispose()
      clearTimeout(timer)
      clearInterval(poll)
    }
  }, [id, token, expire, refresh, stop])
  useEffect(() => {
    let live = true
    const keys = ['status', 'events', 'sessions', 'observations', 'baselines']
    Promise.all(
      keys.map((k) => api(root + k + (cursor[k] ? '?cursor=' + encodeURIComponent(cursor[k]) : ''))),
    )
      .then(([status, events, sessions, observations, baselines]) => {
        if (!live) return
        if (
          !status.consent.active ||
          (active.current &&
            (!status.devices.some((d) => d.id === active.current && d.availability !== 'REVOKED') ||
              status.consent.consentId !== device?.consentId))
        )
          stop()
        setData({
          status,
          events: events.events,
          olderEvents: events.nextCursor,
          olderWindows: observations.nextCursor,
          sessions: sessions.sessions,
          observations: observations.observations,
          baselines: baselines.baselines,
        })
        setStale(false)
      })
      .catch((e) => {
        if (live) {
          setStale(true)
          if ([403, 404].includes(e.status)) expire()
        }
      })
    return () => {
      live = false
    }
  }, [root, api, revision, expire, stop, cursor, device])
  function act(path, body = {}) {
    run(async () => {
      await api(path, body)
      refresh()
    })
  }
  function grant(e) {
    e.preventDefault()
    const f = new FormData(e.currentTarget)
    if (!f.getAll('scope').length) {
      run(() => {
        throw Error('Select at least one measurement.')
      })
      return
    }
    act(root + 'consents', {
      basis: f.get('basis'),
      policyVersion: '1.0',
      attestation: true,
      scopes: f.getAll('scope'),
    })
  }
  function enroll(e) {
    e.preventDefault()
    const name = e.currentTarget.elements.device.value
    run(async () => {
      const result = await api(root + 'devices', { name, platform: 'browser' })
      active.current = result.device.id
      setDevice({
        credential: result.credential,
        deviceId: result.device.id,
        subjectId: id,
        consentId: data.status.consent.consentId,
      })
      refresh()
    })
  }
  const canReview = subject.role !== 'VIEWER'
  return (
    <>
      <section className="edge-panel">
        <h2>
          {subject.displayName} {subject.origin === 'SYNTHETIC_DEMO' ? '· Synthetic demo' : ''}
        </h2>
        <p role="status">
          {network} <button onClick={refresh}>Refresh</button>
        </p>
        {stale ? (
          <p role="alert">Status unavailable. Displayed history may be stale.</p>
        ) : data ? (
          <p>
            {network.startsWith('Live')
              ? data.status.overall + ' · ' + data.status.explanation
              : 'Live monitoring status unconfirmed.'}{' '}
            Last checked {at(data.status.evaluatedAt)}
          </p>
        ) : (
          <p>Loading status…</p>
        )}
        {notice}
      </section>
      {data && (
        <>
          <section className="edge-panel">
            <h2>Consent and device</h2>
            {!data.status.consent.active ? (
              subject.role === 'OWNER' ? (
                <form key="grant" onSubmit={grant}>
                  <label>
                    Authority
                    <select name="basis">
                      <option value="SELF">Self</option>
                      <option value="AUTHORIZED_REPRESENTATIVE">Authorized representative</option>
                    </select>
                  </label>
                  <p>
                    Select what authorized caregivers may access. Withdrawal stops sharing and retains
                    existing history.
                  </p>
                  {Object.entries(scopes).map(([key, title]) => (
                    <label key={key}>
                      <input type="checkbox" value={key} name="scope" />
                      {title}
                    </label>
                  ))}
                  <label>
                    <input type="checkbox" required /> I confirm consent for the selected measurements.
                  </label>
                  <button disabled={busy || stale}>Grant consent</button>
                </form>
              ) : (
                <p>Waiting for the subject owner to grant consent.</p>
              )
            ) : (
              <>
                <p>Authorized data · {data.status.consent.scopes.map((k) => scopes[k]).join(', ')}</p>
                {subject.role === 'OWNER' && (
                  <button
                    disabled={busy}
                    onClick={() => {
                      stop()
                      act(root + 'consents/' + data.status.consent.consentId + '/withdraw', {
                        deleteData: false,
                      })
                    }}
                  >
                    Withdraw consent
                  </button>
                )}
                {canReview && !device && (
                  <form onSubmit={enroll}>
                    <label>
                      Device name
                      <input required name="device" maxLength={80} />
                    </label>
                    <button disabled={busy || stale}>Enroll this browser</button>
                  </form>
                )}
                {device && (
                  <label>
                    <input
                      type="checkbox"
                      disabled={stale && !sharing}
                      checked={sharing}
                      onChange={(e) => setSharing(e.target.checked)}
                    />{' '}
                    Share selected camera measurements for {subject.displayName}. Video stays local.
                  </label>
                )}
              </>
            )}
            {data.status.devices.map((d) => (
              <p key={d.id}>
                {d.name} · {stale || !network.startsWith('Live') ? 'Unconfirmed' : d.availability} ·{' '}
                {stale || !network.startsWith('Live') ? '' : (d.trackingState ?? d.meaning)}
                {subject.role === 'OWNER' && d.availability !== 'REVOKED' && (
                  <button
                    disabled={busy}
                    onClick={() => {
                      if (device?.deviceId === d.id) stop()
                      run(async () => {
                        await api('devices/' + d.id, undefined, { method: 'DELETE' })
                        refresh()
                      })
                    }}
                  >
                    Revoke device
                  </button>
                )}
              </p>
            ))}
          </section>
          {sharing && device && data.status.consent.active && (
            <EdgeMonitoringPage
              key={data.status.consent.consentId}
              sharing={{ ...device, scopes: data.status.consent.scopes }}
            />
          )}
          <section className="edge-panel">
            <h2>Behavioral event history</h2>
            {pageControls('events', data.olderEvents)}
            {!data.events.length && <p>No recorded events.</p>}
            {data.events.map((e) => (
              <article className="edge-event" key={e.id}>
                <strong>
                  {e.eventType} · {e.status}
                </strong>
                <p>
                  {at(e.endedAt)} · observed {number(e.observedValue)} · reference{' '}
                  {number(e.referenceValue)} · review {e.latestReview?.label ?? 'Pending'}
                </p>
                {canReview && (
                  <>
                    {e.status === 'OPEN' && (
                      <button disabled={busy} onClick={() => act('events/' + e.id + '/acknowledge')}>
                        Acknowledge
                      </button>
                    )}
                    {['OBSERVED', 'DISMISSED', 'UNCERTAIN'].map((label) => (
                      <button
                        key={label}
                        disabled={busy}
                        onClick={() => act('events/' + e.id + '/reviews', { label })}
                      >
                        {label}
                      </button>
                    ))}
                  </>
                )}
              </article>
            ))}
          </section>
          <section className="edge-panel">
            <h2>Activity windows</h2>
            {pageControls('observations', data.olderWindows)}
            {!data.observations.length && <p>Insufficient observations.</p>}
            {data.observations.map((o) => (
              <p key={o.id}>
                {at(o.endedAt)} · movement {number(o.features.movement)} torso lengths/s · active{' '}
                {number(o.features.activeSeconds)}s · inactive {number(o.features.inactiveSeconds)}s ·
                coverage {number(100 * o.coverage)}%
              </p>
            ))}
          </section>
          <section className="edge-panel">
            <h2>Baseline history</h2>
            <p>
              Experimental warm-up only. A three-minute minimum does not establish long-term behavior.
              Each source starts fresh.
            </p>
            {data.baselines.map((b) => (
              <p key={b.id}>
                {at(b.capturedAt)} · {b.sampleCount}/{b.requiredSamples} windows ·{' '}
                {b.mature ? 'Warm-up complete' : 'Insufficient observations'} · movement median{' '}
                {number(b.statistics.movement?.reference)}
              </p>
            ))}
          </section>
          <section className="edge-panel">
            <h2>Recent session history</h2>
            {data.sessions.map((s) => (
              <p key={s.id}>
                {at(s.startedAt)} · {s.sourceKind} · {s.status} {s.endedAt && at(s.endedAt)}
                {canReview && s.status === 'ACTIVE' && (
                  <button
                    disabled={busy}
                    onClick={() => {
                      setSharing(false)
                      act('sessions/' + s.id + '/end')
                    }}
                  >
                    End session
                  </button>
                )}
              </p>
            ))}
          </section>
        </>
      )}
    </>
  )
}
