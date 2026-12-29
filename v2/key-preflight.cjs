'use strict'
// Fails fast when a Tauri updater signing secret does not belong to the public key that is
// compiled into the app (the "signature was created with a different key" update failure).
// It signs a throw-away file with the secret and compares the key id of the produced
// signature with the key id of `plugins.updater.pubkey` in tauri.conf.json.
//
// usage: node key-preflight.cjs [--root <dir with all repos>] <app-id> [<app-id> ...]
// Secrets come from TAURI_SIGNING_PRIVATE_KEY_<APP_ID> (+ _PASSWORD_<APP_ID>), exactly like the
// release workflow. The value may be the key text or a path to the key file.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const b64 = text => Buffer.from(text.trim(), 'base64')

// minisign public key / signature: base64("untrusted comment: ...\n<base64: 'Ed' or 'ED' (prehashed) + keyId(8) + payload>")
function keyIdOf(minisignBase64) {
  const lines = b64(minisignBase64).toString('utf8').split(/\r?\n/).filter(Boolean)
  const body = lines.find(l => !l.startsWith('untrusted comment:'))
  if (!body) throw new Error('not a minisign document')
  const raw = b64(body)
  if (raw.length < 10 || !['Ed', 'ED'].includes(raw.subarray(0, 2).toString())) throw new Error('unsupported minisign algorithm')
  return raw.subarray(2, 10).toString('hex')
}

function normalizeSecret(value) {
  let v = String(value || '').trim()
  if (v.includes('\\n')) v = v.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n')
  return v
}

function tauriBin(root) {
  // Execute the pinned package via Node so pnpm shims, spaces and Unicode
  // paths don't require a shell or platform-specific quoting.
  for (const dir of [path.join(root, 'harness-core'), path.join(__dirname, '..')]) {
    const entry = path.join(dir, 'node_modules', '@tauri-apps', 'cli', 'tauri.js')
    if (fs.existsSync(entry)) return entry
  }
  throw new Error('Tauri CLI not found - run "pnpm install --frozen-lockfile --ignore-scripts" in harness-core first')
}

function signWith(bin, secret, password, file, version) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'hmck-key-'))
  try {
    const keyFile = fs.existsSync(secret) ? secret : path.join(work, 'signing.key')
    if (keyFile !== secret) fs.writeFileSync(keyFile, secret)
    const payload = file || path.join(work, 'probe.bin')
    if (!file) fs.writeFileSync(payload, 'hmck key preflight')
    const args = ['signer', 'sign', '-f', keyFile, ...(version ? ['--app-version', version] : []), payload]
    const env = { CI: 'true', TAURI_SIGNING_PRIVATE_KEY_PASSWORD: password }
    for (const name of ['SystemRoot', 'Path', 'PATH', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE']) {
      if (process.env[name]) env[name] = process.env[name]
    }
    const r = spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', windowsHide: true, env })
    if (r.status !== 0) throw new Error('tauri signer failed (wrong password or malformed key?)')
    return fs.readFileSync(payload + '.sig', 'utf8')
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
}

function check(root, app, env = process.env) {
  const suffix = app.replace(/-/g, '_').toUpperCase()
  const raw = env['TAURI_SIGNING_PRIVATE_KEY_' + suffix] || env.TAURI_SIGNING_PRIVATE_KEY
  if (!raw) throw new Error(`${app}: signing secret TAURI_SIGNING_PRIVATE_KEY_${suffix} is not available`)
  const password = env['TAURI_SIGNING_PRIVATE_KEY_PASSWORD_' + suffix] || env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD || ''
  const conf = JSON.parse(fs.readFileSync(path.join(root, app, 'src-tauri', 'tauri.conf.json'), 'utf8').replace(/^\uFEFF/, ''))
  const pubkey = conf.plugins?.updater?.pubkey
  if (!pubkey) throw new Error(`${app}: tauri.conf.json has no updater pubkey`)
  const expected = keyIdOf(pubkey)
  const actual = keyIdOf(signWith(tauriBin(root), normalizeSecret(raw), password))
  if (expected !== actual) {
    throw new Error(`${app}: the signing secret (key id ${actual}) does not match the public key in tauri.conf.json (key id ${expected}). ` +
      'Installed clients would reject every update. Re-upload the matching private key to the repository secret (or rotate the public key deliberately).')
  }
  return expected
}

module.exports = { check, keyIdOf, normalizeSecret, signWith, tauriBin }

if (require.main === module) {
  const args = process.argv.slice(2)
  let root = path.resolve(__dirname, '..', '..')
  const apps = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--root') root = path.resolve(args[++i])
    else apps.push(args[i])
  }
  let failed = 0
  for (const app of apps) {
    try { console.log(`ok   ${app}: signing key id ${check(root, app)} matches tauri.conf.json`) }
    catch (e) { failed++; console.error(`FAIL ${e.message}`) }
  }
  process.exit(failed || !apps.length ? 1 : 0)
}
