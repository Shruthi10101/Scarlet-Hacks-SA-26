// Only a separately provisioned local runtime can serve the frozen classifier.
export function startResearch(report) {
  const ids = { subjectId: crypto.randomUUID(), sourceId: crypto.randomUUID(), consent: true }
  let retired = false,
    session,
    worker,
    busy = false,
    last = -Infinity
  function close() {
    retired = true
    if (session) void session.close().catch(() => worker?.terminate())
    else worker?.terminate()
  }
  function failed() {
    if (!retired) report('Unavailable · behavioral monitoring continues')
    close()
  }
  async function load() {
    const url = '/research/phase3d/session.js'
    const { openExperiment } = await import(/* @vite-ignore */ url)
    if (retired) return
    session = await openExperiment({
      ...ids,
      makeWorker: () => {
        worker = new Worker('/research/phase3c/worker.js', { type: 'module' })
        return worker
      },
    })
    if (retired) return close()
    report('Warming up')
  }
  report('Loading research worker')
  load().catch(failed)
  return {
    close,
    async push(frame) {
      if (retired || !session || busy || frame.t - last < 80) return
      busy = true
      last = frame.t
      try {
        const result = await session.observe({ ...ids, ...frame, sessionId: session.sessionId })
        if (!retired && result) report(result.display.state, result.observation)
      } catch {
        failed()
      } finally {
        busy = false
      }
    },
  }
}
