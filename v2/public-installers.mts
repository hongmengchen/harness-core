import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { verifyUpdate } from './verify-updater.mts'

const apps = {
  'harness-desk': 'Harness Desk 2',
  'harness-sessions': 'Harness Sessions 2',
  'git-branch-manager': 'Git Branch Manager 2',
  'skill-stats': 'Skill Stats 2',
}
type App = keyof typeof apps
type Config = {
  productName: string
  version: string
  plugins: { updater: { pubkey: string; endpoints: string[] } }
}
type Update = { version: string; platforms: Record<string, { signature: string; url: string }> }
type Read = (url: string) => Promise<Buffer>

// The public updater may serve a separately built binary. Only use the URL,
// version and key approved by the application's reviewed source revision.
export async function publicInstaller(id: App, commit: string, read: Read) {
  assert(Object.hasOwn(apps, id))
  assert.match(commit, /^[0-9a-f]{40}$/)
  const repo = 'hongmengchen/' + id
  const configURL = 'https://raw.githubusercontent.com/' + repo + '/' + commit + '/src-tauri/tauri.conf.json'
  const config: Config = JSON.parse((await read(configURL)).toString())
  assert.equal(config.productName, apps[id])
  assert.match(config.version, /^2\.\d+\.\d+$/)
  const base = 'https://github.com/' + repo + '/releases/'
  const feed = base + 'latest/download/latest.json'
  const { endpoints, pubkey } = config.plugins.updater
  assert.deepEqual(endpoints, [feed])
  const update: Update = JSON.parse((await read(feed)).toString())
  assert.equal(update.version, config.version, 'Latest release differs from the reviewed version of ' + id)
  const name = apps[id] + '_' + config.version + '_x64-setup.exe'
  const url = base + 'download/v' + config.version + '/' + name.replaceAll(' ', '.')
  const platform = update.platforms['windows-x86_64']
  assert.equal(platform.url, url)
  const signature = (await read(url + '.sig')).toString().trim()
  assert.equal(signature, platform.signature)
  const bytes = await read(url)
  verifyUpdate(bytes, pubkey, signature, config.version)
  return { name, bytes, sha256: createHash('sha256').update(bytes).digest('hex') }
}

async function get(url: string): Promise<Buffer> {
  const result = await fetch(url, { signal: AbortSignal.timeout(180_000) })
  assert(result.ok, 'Failed public download: ' + result.status + ' ' + url)
  return Buffer.from(await result.arrayBuffer())
}

if (import.meta.main) {
  const revisions = JSON.parse(readFileSync(join(import.meta.dirname, 'revisions.json'), 'utf8'))
  const dir = 'verified-installers'
  mkdirSync(dir)
  const sums = []
  for (const id of Object.keys(apps) as App[]) {
    const { name, bytes, sha256 } = await publicInstaller(id, revisions[id], get)
    writeFileSync(join(dir, name), bytes, { flag: 'wx' })
    sums.push(sha256 + '  ' + name)
    console.log('Verified', id, sha256)
  }
  writeFileSync(join(dir, 'SHA256SUMS'), sums.join('\n') + '\n', { flag: 'wx' })
}
