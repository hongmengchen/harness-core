import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'

const require = createRequire(import.meta.url)
const { check, keyIdOf, normalizeSecret, signWith, tauriBin } = require('./key-preflight.cjs')
const { verifyUpdate } = require('./verify-updater.mts')
const id = process.argv[2]
assert(['skill-stats', 'git-branch-manager'].includes(id))
assert.equal(process.env.GITHUB_REPOSITORY, 'hongmengchen/' + id)
assert.equal(process.env.GITHUB_REF, 'refs/heads/main')
assert.equal(process.env.GITHUB_EVENT_NAME, 'workflow_dispatch')
const root = resolve(import.meta.dirname, '../..')
const json = (file: string) => JSON.parse(readFileSync(resolve(root, file), 'utf8').replace(/^\uFEFF/, ''))
const app = json(id + '/src-tauri/tauri.conf.json')
const source = json('signed/provenance.json')
assert.equal(source.app, id)
assert.equal(source.commit, process.env.GITHUB_SHA)
assert.equal(json('harness-core/v2/revisions.json')[id], source.commit)
assert.equal(source.core, execFileSync('git', ['-C', resolve(root, 'harness-core'), 'rev-parse', 'HEAD'], {encoding:'utf8'}).trim())
assert.equal(app.productName, id === 'skill-stats' ? 'Skill Stats 2' : 'Git Branch Manager 2')
assert.match(app.version, /^2\.\d+\.\d+$/)
const file = resolve(root, 'signed', app.productName + '_' + app.version + '_x64-setup.exe')
const bytes = readFileSync(file)
assert.equal(bytes.subarray(0, 2).toString(), 'MZ')
assert.equal(createHash('sha256').update(bytes).digest('hex'), source.sha256)
const key = check(root, id)
const suffix = id.replaceAll('-', '_').toUpperCase()
const signature = signWith(
  tauriBin(root),
  normalizeSecret(process.env['TAURI_SIGNING_PRIVATE_KEY_' + suffix]),
  process.env['TAURI_SIGNING_PRIVATE_KEY_PASSWORD_' + suffix] || '',
  file,
  app.version,
)
assert.equal(keyIdOf(signature), key)
verifyUpdate(bytes, app.plugins.updater.pubkey, signature, app.version)
execFileSync(process.execPath, [resolve(import.meta.dirname, 'write-updater-manifest.cjs'), id, app.version, resolve(root, 'signed')], {
  windowsHide: true, stdio: 'inherit', env: { SystemRoot: process.env.SystemRoot },
})
