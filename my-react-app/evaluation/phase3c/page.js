const send = (data) => fetch('./result', { method: 'POST', body: JSON.stringify(data) })
try {
  const { mode, ids } = await (await fetch('./queue')).json()
  if (mode === 'capture') {
    const { capture } = await import('./capture.js')
    for (const id of ids) {
      const frames = await capture('./' + id + '.mp4')
      if (!(await send({ id, frames })).ok) throw Error('Record rejected')
    }
    await send({ done: true })
  } else {
    const { run } = await import('./replay.js')
    await send({ done: true, report: await run(mode, ids) })
  }
} catch (e) {
  await send({ fatal: String(e) + ' ' + e.stack })
}
