'use strict'
const fs = require('node:fs'),
  path = require('node:path'),
  assert = require('node:assert/strict')
const { unpack, digest } = require('./pack.cjs')
const root = path.resolve(__dirname, '../..')
const candidate = path.join(root, 'candidate')
const desk = 'harness-desk'
const stage = (id) => path.join(root, id, 'src-tauri/generated/resources')
const read = (file) => JSON.parse(fs.readFileSync(file))
const hashes = []
function record(f) {
  const bytes = fs.readFileSync(f)
  assert.ok(bytes.length > 0)
  hashes.push(digest(bytes) + '  ' + path.basename(f))
  return bytes
}
function compare(a, b) {
  const files = (d) =>
    fs
      .readdirSync(d, { recursive: true })
      .filter((f) => fs.statSync(path.join(d, f)).isFile())
      .sort()
  const names = files(a)
  assert.deepEqual(files(b), names)
  for (const f of names)
    assert.equal(digest(fs.readFileSync(path.join(a, f))), digest(fs.readFileSync(path.join(b, f))), f)
}
assert.equal(record(path.join(candidate, 'hmck.exe')).subarray(0, 2).toString(), 'MZ')
const catalog = read(path.join(stage(desk), 'catalog.json'))
assert.equal(catalog.length, 6)
const desktop = ['git-branch-manager', 'harness-sessions', 'skill-stats']
const apps = [desk, ...desktop]
const tools = [...desktop, 'argo-token', 'kube-token', 'npm-token']
assert.deepEqual(catalog.map((x) => x.id).sort(), tools.sort(), 'unexpected offline tools')
for (const entry of catalog) {
  const { id } = entry
  const meta = read(path.join(candidate, id + '.json'))
  const data = record(path.join(candidate, id + '-plugin.zip'))
  assert.equal(entry.sha256, meta.sha256)
  const m = unpack(data, entry)
  assert.deepEqual(m, read(path.join(root, id, 'v2/plugin.json')))
  assert.equal(entry.builtin, false)
  assert.equal(digest(fs.readFileSync(path.join(stage(desk), 'packages', id + '-plugin.zip'))), entry.sha256)
  if (desktop.includes(id)) {
    const installed = path.join(stage(id), 'plugins', id)
    compare(path.join(root, id, 'v2/out/package'), installed)
    compare(path.join(root, id, 'src-tauri/generated/web'), path.join(installed, 'ui'))
  }
}
// Validate separately distributed plugins without bundling them into Desk.
const separate = ['dev-quotes', 'harness-local', 'harness-connect', 'harness-gc']
for (const id of separate) {
  const meta = read(path.join(candidate, id + '.json'))
  const bytes = record(path.join(candidate, id + '-plugin.zip'))
  assert.equal(meta.id, id)
  assert.deepEqual(unpack(bytes, meta), read(path.join(root, id, 'v2/plugin.json')))
}
const identifiers = new Set(),
  revisions = new Set()
for (const id of apps) {
  const config = read(path.join(root, id, 'src-tauri/tauri.conf.json'))
  const updater = config.plugins?.updater
  assert.ok(
    typeof updater?.pubkey === 'string' && updater.pubkey.length > 40,
    'Tauri updater public key is required',
  )
  assert.ok(
    Array.isArray(updater.endpoints) && updater.endpoints.length === 1,
    'Tauri updater requires one static endpoint',
  )
  assert.match(
    updater.endpoints[0],
    /^https:\/\/github\.com\/hongmengchen\/[a-z0-9-]+\/releases\/latest\/download\/latest\.json$/,
    'Updater endpoint must use the official GitHub latest manifest',
  )
  assert.equal(config.bundle.createUpdaterArtifacts, true, 'Release builds must create signed updater artifacts')
  assert.equal(config.bundle.windows.nsis.installMode, 'currentUser')
  assert.ok(config.identifier.includes('.v2.'))
  identifiers.add(config.identifier)
  // Standalone shells and independently updated plugins have distinct versions.
  const manifest = fs.readFileSync(path.join(root, id, 'src-tauri/Cargo.toml'), 'utf8')
  const version = manifest.match(/^version\s*=\s*"([^"]+)"/m)?.[1]
  assert.ok(version, 'shell version is missing')
  assert.equal(config.version, version)
  if (id === desk) assert.equal(config.version, read(path.join(root, id, 'v2-ui/package.json')).version)
  const lock = fs.readFileSync(path.join(root, id, 'src-tauri/Cargo.lock'), 'utf8')
  const pin =
    /name = "harness-desktop"\s+version = "[^"]+"\s+source = "git\+https:\/\/github.com\/hongmengchen\/harness-core\.git\?rev=([a-f0-9]{40})#\1"/.exec(
      lock,
    )
  assert(pin, 'Core must be pinned to an immutable revision')
  revisions.add(pin[1])
  const f = path.resolve(process.argv[2], config.productName + '_' + config.version + '_x64-setup.exe')
  assert.equal(record(f).subarray(0, 2).toString(), 'MZ')
}
assert.equal(identifiers.size, 4)
assert.equal(hashes.length, 1 + tools.length + separate.length + apps.length)
// Historical candidates predate the common desktop revision.
if (fs.existsSync(path.join(root, desk, 'v2-ui/pnpm-lock.yaml'))) {
  assert.equal(revisions.size, 1, 'All four Tauri shells must use the same reviewed harness-desktop revision')
} else assert.ok(revisions.size >= 1, 'Missing pinned Core revisions')
fs.writeFileSync(path.join(candidate, 'SHA256SUMS'), hashes.sort().join('\n') + '\n')
console.log(
  'Validated staging trees, Core revisions:',
  [...revisions].join(','),
  'and hashed',
  hashes.length,
  'candidate files',
)
