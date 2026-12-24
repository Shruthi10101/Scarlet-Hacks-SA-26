// Run after both builds. No existing database or account is touched.
import { chromium } from 'playwright-core'
import { preview } from 'vite'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { freePort, startCluster, migrate } from '../../../server/scripts/embedded.ts'
import { buildApp } from '../../../server/dist/app/build.js'
import { loadConfig } from '../../../server/dist/config/env.js'

const dir = mkdtempSync(join(tmpdir(), 'sc-browser-'))
let db, app, site, browser, page
try {
  db = await startCluster({ dir, port: await freePort(), persistent: false })
  await db.createDatabase('integration')
  const DATABASE_URL = db.url('integration')
  const cwd = process.cwd()
  process.chdir('../server')
  await migrate(DATABASE_URL)
  process.chdir(cwd)
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL,
    LOG_LEVEL: 'silent',
    DEVICE_HEARTBEAT_SECONDS: '5',
    CLOCK_SKEW_SECONDS: '600',
    RATE_LIMIT_GLOBAL_PER_MINUTE: '5000',
  })
  app = await buildApp({ config, logger: false })
  process.env.SIGNALCARE_PROXY = await app.server.listen({ host: '127.0.0.1', port: 0 })
  site = await preview({ preview: { host: '127.0.0.1', port: 0 } })
  const origin = site.resolvedUrls.local[0]
  browser = await chromium.launch({
    channel: 'chrome',
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
  })
  page = await browser.newPage()
  page.setDefaultTimeout(12000)
  const errors = []
  const password = crypto.randomUUID()
  const email = 'browser@example.test'
  const btn = (name, p = page) => p.getByRole('button', { name, exact: true }).first()
  const label = (name, p = page) => p.getByLabel(name).first()
  let token,
    credential,
    subject,
    first,
    duplicate = false,
    heartbeats = 0
  page.on('pageerror', (e) => errors.push(e.name))
  page.on('response', async (r) => {
    const path = new URL(r.url()).pathname
    if (!r.ok()) return
    if (path.endsWith('/register')) token = (await r.json()).session.token
    if (path.endsWith('/devices') && r.request().method() === 'POST')
      credential = (await r.json()).credential
    if (path.endsWith('/subjects') && r.request().method() === 'POST' && !subject)
      subject = (await r.json()).id
    if (path.endsWith('/heartbeat')) heartbeats++
  })
  await page.addInitScript(() => {
    const open = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
    window.tracks = []
    navigator.mediaDevices.getUserMedia = async (o) => {
      const s = await open(o)
      window.tracks.push(...s.getTracks())
      return s
    }
    const WS = window.WebSocket
    window.WebSocket = class extends WS {
      constructor(...args) {
        super(...args)
        window.socket = this
      }
    }
  })
  await page.route('**/poseModel-*.js', (r) =>
    r.fulfill({
      contentType: 'text/javascript',
      body: `
 export async function loadPoseModel(){return {close(){},detectForVideo(){return {landmarks:[Array.from({length:33},(_,i)=>({x:.3+i/100+(window.shiftX||0),y:.1+i/50,visibility:.97}))]}}}}`,
    }),
  )
  await page.route('**/v1/**', async (route) => {
    const req = route.request()
    if (!req.url().startsWith(origin)) {
      errors.push('unexpected host')
      return route.abort()
    }
    if (/landmarks|data:image|data:video|base64|pixels|imageData|videoFrame/i.test(req.postData() || ''))
      errors.push('private payload')
    if (req.url().endsWith('/ingest') && !duplicate) {
      if (!first) {
        first = req.postData()
        const result = await route.fetch()
        assert.ok(result.ok())
        return route.abort('failed')
      }
      assert.ok(first === req.postData())
      const result = await route.fetch()
      duplicate = (await result.json()).replayed
      return route.fulfill({ response: result })
    }
    return route.continue()
  })
  const api = async (path, body, key = token) =>
    page.request.fetch(origin + 'v1/' + path, {
      method: body ? 'POST' : 'GET',
      data: body,
      headers: key ? { Authorization: 'Bearer ' + key } : {},
    })
  await page.goto(origin + 'care')
  await btn('Create account').click()
  await label('Account name').fill('Test Owner')
  await label('Email').fill(email)
  await label('Password').fill(password)
  await btn('Register').click()
  async function create(name) {
    await label('Subject name').fill(name)
    await btn('Add subject').click()
    await page.getByRole('heading', { name, exact: true }).waitFor()
  }
  await create('Subject One')
  const before = await api('subjects/' + subject + '/devices', { name: 'denied', platform: 'test' })
  if (before.ok()) {
    const denied = await api(
      'device/sessions',
      { clientSessionId: crypto.randomUUID(), sourceKind: 'camera' },
      (await before.json()).credential,
    )
    assert.equal(denied.status(), 403)
  } else assert.equal(before.status(), 403)
  for (const name of [
    'Activity and movement',
    'Reviewable behavioral',
    'Experimental baseline statistics',
    'I confirm',
  ])
    await label(name).check()
  await btn('Grant consent').click()
  await label('Device name').fill('Browser')
  await btn('Enroll this browser').click()
  await label('Share selected').check()
  await label('Everyone shown').check()
  await btn('Connect camera').click()
  await page.getByText('Observed', { exact: true }).first().waitFor()
  console.log('PASS real API registration, subject, consent enforcement, enrollment and session')
  await page.evaluate(() => {
    const video = document.querySelector('video')
    let t = video.currentTime
    const start = t
    Object.defineProperty(video, 'currentTime', {
      get() {
        t += 0.5
        window.shiftX = t - start < 180 ? (window.shiftX ? 0 : 0.08) : 0
        return t
      },
    })
  })
  await page
    .getByText(/Prolonged inactivity across|Sharing interrupted/)
    .first()
    .waitFor({ timeout: 30000 })
  assert.equal(await page.getByText(/Sharing interrupted/).count(), 0)
  await btn('Acknowledge').waitFor({ timeout: 20000 })
  assert.ok(duplicate && heartbeats >= 2)
  const history = await (await api('subjects/' + subject + '/observations')).json()
  assert.ok(history.observations.length)
  assert.equal(
    new Set(history.observations.map((x) => x.clientObservationId)).size,
    history.observations.length,
  )
  assert.ok(
    (await (await api('subjects/' + subject + '/baselines')).json()).baselines.some((b) => b.mature),
  )
  await page.evaluate(() => window.tracks.at(-1).dispatchEvent(new Event('ended')))
  await page.getByText('Camera disconnected.').waitFor()
  await page
    .getByText(/CAMERA · ENDED/)
    .first()
    .waitFor()
  console.log('PASS persisted windows, baseline, heartbeat, lost response replay and camera disconnect')
  const other = await browser.newPage()
  await other.goto(origin + 'care')
  await label('Email', other).fill(email)
  await label('Password', other).fill(password)
  await btn('Sign in', other).click()
  await btn('Acknowledge', other).waitFor()
  await other.getByText(/Live updates connected/).waitFor()
  await btn('Acknowledge').click()
  await other
    .getByText(/ACKNOWLEDGED/)
    .first()
    .waitFor({ timeout: 6000 })
  await btn('UNCERTAIN').click()
  await other
    .getByText(/review UNCERTAIN/)
    .first()
    .waitFor({ timeout: 6000 })
  await page.context().setOffline(true)
  await page.evaluate(() => window.socket.close())
  await page.getByText(/Disconnected · history/).waitFor()
  await page.context().setOffline(false)
  await page.getByText(/Live updates connected/).waitFor()
  console.log('PASS cross-browser WebSocket review, acknowledgement and reconnect')
  await btn('Connect camera').click()
  await page.getByText('Observed', { exact: true }).first().waitFor()
  await btn('Withdraw consent', other).click()
  await btn('Grant consent').waitFor()
  await page.waitForFunction(() => window.tracks.every((t) => t.readyState === 'ended'))
  const denied = await api(
    'device/sessions',
    { clientSessionId: crypto.randomUUID(), sourceKind: 'camera' },
    credential,
  )
  assert.equal(denied.status(), 403)
  const refused = await api(
    'device/ingest',
    { ...JSON.parse(first), batchId: crypto.randomUUID() },
    credential,
  )
  assert.equal(refused.status(), 403)
  await create('Subject Two')
  await btn('Grant consent').waitFor()
  assert.equal(await btn('UNCERTAIN').count(), 0)
  await label('Selected subject').selectOption(subject)
  await page
    .getByText(/review UNCERTAIN/)
    .first()
    .waitFor()
  const outsider = await api(
    'auth/register',
    { email: 'outsider@example.test', displayName: 'Other', password },
    null,
  )
  const forbidden = await api(
    'subjects/' + subject + '/observations',
    null,
    (await outsider.json()).session.token,
  )
  assert.ok([403, 404].includes(forbidden.status()))
  await btn('Sign out').click()
  await btn('Sign in').waitFor()
  await page.waitForTimeout(500)
  assert.equal((await api('me')).status(), 401)
  await label('Email').fill(email)
  await label('Password').fill(password)
  const signedIn = page.waitForResponse((r) => r.url().endsWith('/auth/login'))
  await btn('Sign in').click()
  const newToken = (await (await signedIn).json()).session.token
  await page.getByText(/Live updates connected/).waitFor()
  await api('auth/logout', {}, newToken)
  await page.getByText(/Session expired/).waitFor()
  assert.deepEqual(errors, [])
  console.log(
    'PASS withdrawal, subject change, persisted review, account isolation, logout and payload audit',
  )
} catch (e) {
  if (page)
    console.error(
      await page
        .locator('[role=alert]')
        .allTextContents()
        .catch(() => []),
    )
  throw e
} finally {
  await browser?.close()
  await site?.close()
  await app?.close()
  await db?.stop()
  rmSync(dir, { recursive: true, force: true })
}
