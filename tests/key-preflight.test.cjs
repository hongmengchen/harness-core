const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { check, keyIdOf, normalizeSecret } = require('../v2/key-preflight.cjs')

const bin = path.join(__dirname, '..', 'node_modules', '.bin', process.platform === 'win32' ? 'tauri.cmd' : 'tauri')
const hasCli = fs.existsSync(bin)

function generate(dir, name) {
  const key = path.join(dir, name + '.key')
  const r = spawnSync(bin, ['signer', 'generate', '-w', key, '-p', 'pw', '--ci'], { encoding: 'utf8', shell: process.platform === 'win32' })
  assert.equal(r.status, 0, r.stderr)
  return { secret: fs.readFileSync(key, 'utf8'), pubkey: fs.readFileSync(key + '.pub', 'utf8').trim() }
}

test('normalizeSecret restores escaped newlines from secret stores', () => {
  assert.equal(normalizeSecret('  a\\nb  '), 'a\nb')
})

test('key preflight accepts the matching key and rejects a different one', { skip: !hasCli && 'Tauri CLI is not installed' }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hmck-keypf-'))
  try {
    const a = generate(root, 'a')
    const b = generate(root, 'b')
    fs.mkdirSync(path.join(root, 'demo', 'src-tauri'), { recursive: true })
    fs.mkdirSync(path.join(root, 'harness-core', 'node_modules'), { recursive: true })
    fs.writeFileSync(path.join(root, 'demo', 'src-tauri', 'tauri.conf.json'), JSON.stringify({ plugins: { updater: { pubkey: a.pubkey } } }))
    const env = (k) => ({ ...process.env, TAURI_SIGNING_PRIVATE_KEY_DEMO: k.secret, TAURI_SIGNING_PRIVATE_KEY_PASSWORD_DEMO: 'pw' })
    assert.equal(check(root, 'demo', env(a)), keyIdOf(a.pubkey))
    assert.throws(() => check(root, 'demo', env(b)), /does not match/)
    assert.throws(() => check(root, 'demo', { ...env(a), TAURI_SIGNING_PRIVATE_KEY_PASSWORD_DEMO: 'wrong' }), /tauri signer failed/)
    assert.throws(() => check(root, 'demo', {}), /not available/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
