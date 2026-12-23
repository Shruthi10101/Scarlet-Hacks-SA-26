import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const local = fileURLToPath(new URL('../.local/', import.meta.url))
export const sha = (data) => createHash('sha256').update(data).digest('hex')
export const modelHash = '59929e1d1ee95287735ddd833b19cf4ac46d29bc7afddbbf6753c459690d574a'

export function label(id) {
  const match = /^(fall|adl)-(\d{2})$/.exec(id)
  if (!match || +match[2] < 1 || +match[2] > (match[1] === 'fall' ? 30 : 40))
    throw Error('Invalid UR sequence ID')
  return match[1]
}

export function inventory(m) {
  if (
    m.schema !== 1 ||
    m.model.sha256 !== modelHash ||
    m.model.file !== 'lite.task' ||
    m.clips.length !== 70 ||
    new Set(m.clips.map((c) => c.id)).size !== 70
  )
    throw Error('Invalid inventory')
  for (const c of m.clips) {
    if (
      c.label !== label(c.id) ||
      c.file !== c.id + '-cam0.mp4' ||
      c.url !== 'https://fenix.ur.edu.pl/mkepski/ds/data/' + c.file ||
      !/^[a-f0-9]{64}$/.test(c.sha256)
    )
      throw Error('Manifest mismatch')
  }
  return m
}

export function load() {
  const m = inventory(JSON.parse(readFileSync(local + 'manifest.json')))
  const digest = sha(JSON.stringify(m.clips.map(c => [c.id,c.sha256])))
  if (digest !== 'c85558e05ee169973c416c5b47cb166a9491cc2112ce85c58b9326178d231919')
    throw Error('Camera-0 files differ from the frozen UR benchmark')
  if (sha(readFileSync(local+'index.html')) !== m.indexSha256)
    throw Error('Local dataset index changed')
  for (const item of [m.model, ...m.clips]) {
    const bytes = readFileSync(local + item.file)
    if (bytes.length !== item.bytes || sha(bytes) !== item.sha256)
      throw Error('Checksum mismatch ' + item.file)
  }
  return m
}
