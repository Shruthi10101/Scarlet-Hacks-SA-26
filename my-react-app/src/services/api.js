const base = import.meta.env?.VITE_API_ORIGIN || ''
export function endpoint(path) {
  const root = new URL(base || location.origin)
  if (
    root.protocol !== 'https:' &&
    !(['localhost', '127.0.0.1', '[::1]'].includes(root.hostname) && root.protocol === 'http:')
  )
    throw Error('Use HTTPS or localhost for account access.')
  return new URL('/v1/' + path, root)
}
export async function request(path, token, body, options = {}) {
  const headers = {}
  if (token) headers.Authorization = 'Bearer ' + token
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const timeout = AbortSignal.timeout(8000)
  let response
  try {
    response = await fetch(endpoint(path), {
      method: options.method ?? (body === undefined ? 'GET' : 'POST'),
      headers,
      body: JSON.stringify(body),
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      keepalive: !!options.keepalive,
      signal: options.signal ? AbortSignal.any([timeout, options.signal]) : timeout,
    })
  } catch {
    throw Object.assign(Error('Connection unavailable. Check the network and retry.'), { retry: true })
  }
  if (!response.ok) {
    const code = (await response.json().catch(() => null))?.error?.code
    const reason =
      {
        400: 'Check the required fields.',
        401: 'Sign-in or device authorization failed.',
        403: 'Permission or active consent required.',
        404: 'Record unavailable.',
        409: 'Record already exists or changed. Refresh and try again.',
        429: 'Too many requests. Please wait.',
      }[response.status] || 'Server request failed.'
    throw Object.assign(Error(reason), {
      status: response.status,
      retry: response.status >= 500 || response.status === 429 || code === 'batch_in_progress',
    })
  }
  return response.status === 204 ? null : response.json()
}

export function subscribe(token, subjectId, update, connection, expire) {
  let stopped = false,
    socket,
    timer,
    delay = 500,
    since
  function retry() {
    if (stopped) return
    connection('Disconnected · history may be stale')
    timer = setTimeout(connect, delay)
    delay = Math.min(15000, delay * 2)
  }
  async function connect() {
    try {
      const { ticket } = await request('realtime/tickets', token, {})
      if (stopped) return
      const url = endpoint('realtime')
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
      url.searchParams.set('ticket', ticket)
      socket = new WebSocket(url)
      socket.onopen = () => socket.send(JSON.stringify({ type: 'subscribe', subjectId, since }))
      socket.onmessage = ({ data }) => {
        if (stopped) return
        const msg = JSON.parse(data)
        if (msg.type === 'subscription.revoked' || msg.type === 'error') {
          expire()
          return
        }
        if (msg.subjectId !== subjectId) return
        if (msg.occurredAt) since = msg.occurredAt
        delay = 500
        connection('Live updates connected')
        update(msg)
      }
      socket.onclose = ({ code }) => {
        if (!stopped) {
          if ([4401, 4403].includes(code)) expire()
          else retry()
        }
      }
    } catch (e) {
      if (!stopped) {
        if (e.status === 401) expire()
        else retry()
      }
    }
  }
  connect()
  return () => {
    stopped = true
    clearTimeout(timer)
    socket?.close()
  }
}
