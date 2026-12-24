'use strict'
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')

const desk = 'harness-desk'
const standalone = [desk, 'git-branch-manager', 'harness-sessions', 'skill-stats']
const plugins = [...standalone.slice(1), 'argo-token', 'kube-token', 'npm-token']
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'))

function auditInstallers(root, installers, record) {
  const identifiers = new Set()
  const revisions = new Set()
  for (const id of standalone) {
    const source = path.join(root, id)
    const project = path.join(source, 'src-tauri')
    const config = read(path.join(project, 'tauri.conf.json'))
    const updater = config.plugins?.updater
    assert.ok(typeof updater?.pubkey === 'string' && updater.pubkey.length > 40, 'Tauri updater public key is required')
    assert.deepEqual(updater.endpoints, [`https://github.com/hongmengchen/${id}/releases/latest/download/latest.json`])
    assert.equal(config.bundle.createUpdaterArtifacts, true)
    assert.equal(config.bundle.windows.nsis.installMode, 'currentUser')
    assert.ok(config.identifier.includes('.v2.'))
    assert.ok(!identifiers.has(config.identifier), `Duplicate application identifier: ${config.identifier}`)
    identifiers.add(config.identifier)
    const cargo = fs.readFileSync(path.join(project, 'Cargo.toml'), 'utf8')
    const packageVersion = /^version\s*=\s*"([^"]+)"/m.exec(cargo)?.[1]
    assert.equal(config.version, packageVersion, `${id}: shell versions differ`)
    if (id === desk) assert.equal(config.version, read(path.join(source, 'v2-ui/package.json')).version)
    const lock = fs.readFileSync(path.join(project, 'Cargo.lock'), 'utf8')
    const pin = /name = "harness-desktop"\s+version = "[^"]+"\s+source = "git\+https:\/\/github.com\/hongmengchen\/harness-core.git\?rev=([a-f0-9]{40})#\1"/.exec(lock)
    assert.ok(pin, `${id}: Core must be pinned to an immutable revision`)
    revisions.add(pin[1])
    const installer = path.join(installers, `${config.productName}_${config.version}_x64-setup.exe`)
    assert.equal(record(installer).subarray(0, 2).toString(), 'MZ')
  }
  return revisions
}

function audit(root, installers) {
  const { unpack, digest } = require('./pack.cjs')
  const candidate = path.join(root, 'candidate')
  const resources = path.join(root, desk, 'src-tauri/generated/resources')
  const hashes = []
  function record(file) {
    const bytes = fs.readFileSync(file)
    assert.ok(bytes.length > 0)
    hashes.push(digest(bytes) + '  ' + path.basename(file))
    return bytes
  }
  assert.equal(record(path.join(candidate, 'hmck.exe')).subarray(0, 2).toString(), 'MZ')
  const catalog = read(path.join(resources, 'catalog.json'))
  assert.deepEqual(catalog.map(entry => entry.id).sort(), [...plugins].sort())
  for (const entry of catalog) {
    const { id } = entry
    assert.equal(entry.builtin, false, `${id}: HD only bundles offline candidates`)
    const meta = read(path.join(candidate, id + '.json'))
    const data = record(path.join(candidate, id + '-plugin.zip'))
    assert.equal(entry.sha256, meta.sha256)
    const manifest = unpack(data, entry)
    assert.deepEqual(manifest, read(path.join(root, id, 'v2/plugin.json')))
    assert.equal(digest(fs.readFileSync(path.join(resources, 'packages', id + '-plugin.zip'))), entry.sha256)
  }
  const revisions = auditInstallers(root, path.resolve(installers), record)
  fs.writeFileSync(path.join(candidate, 'SHA256SUMS'), hashes.sort().join('\n') + '\n')
  console.log('Validated offline packages, standalone installers and Core revisions:', [...revisions].join(','))
}

if (require.main === module) audit(path.resolve(__dirname, '../..'), process.argv[2])
module.exports = { auditInstallers }
