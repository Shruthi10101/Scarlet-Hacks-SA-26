// One dedicated worker per immutable subject/session. At most one request in flight.
export async function connect(
  settings,
  makeWorker = () => new Worker(new URL('./worker.js', import.meta.url), { type: 'module' }),
) {
  const worker = makeWorker()
  let pending = null,
    closed = false
  function terminate(error) {
    if (closed) return
    closed = true
    worker.terminate()
    if (pending) {
      clearTimeout(pending.timer)
      pending.reject(error)
      pending = null
    }
  }
  worker.onerror = (e) => terminate(Error(e.message || 'Worker failed'))
  worker.onmessageerror = () => terminate(Error('Worker message failed'))
  worker.onmessage = ({ data }) => {
    if (!pending || closed) return
    if (data.error) return terminate(Error(data.error))
    clearTimeout(pending.timer)
    pending.resolve(data.value)
    pending = null
  }
  function call(type, body, transfer = []) {
    if (closed || pending) return Promise.reject(Error('Session closed or busy'))
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => terminate(Error('Worker timeout')), type === 'load' ? 30000 : 5000)
      pending = { resolve, reject, timer }
      try {
        worker.postMessage({ type, body }, transfer)
      } catch (e) {
        terminate(e)
      }
    })
  }
  await call('load', settings)
  return {
    push: (frame, transfer) => call('sample', frame, transfer),
    async interrupt() {
      // A request already inside WASM cannot be canceled safely. Retire
      // this worker, reject its result and require a new session.
      if (pending) {
        terminate(Error('Tracking interrupted'))
        return 'closed'
      }
      await call('interrupt')
      return 'interrupted'
    },
    async close() {
      if (closed) return
      try {
        if (!pending) await call('close')
      } finally {
        terminate(Error('Session closed'))
      }
    },
  }
}
