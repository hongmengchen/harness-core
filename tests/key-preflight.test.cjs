const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { verifyUpdate } = require('../v2/verify-updater.mts')
const { check, keyIdOf, normalizeSecret, signWith } = require('../v2/key-preflight.cjs')

const bin = path.join(__dirname, '..', 'node_modules', '@tauri-apps', 'cli', 'tauri.js')
const hasCli = fs.existsSync(bin)

function generate(dir, name) {
  const key = path.join(dir, name + '.key')
  const r = spawnSync(process.execPath, [bin, 'signer', 'generate', '-w', key, '-p', 'pw', '--ci'], { encoding: 'utf8', windowsHide: true })
  assert.equal(r.status, 0, r.stderr)
  return { secret: fs.readFileSync(key, 'utf8'), pubkey: fs.readFileSync(key + '.pub', 'utf8').trim() }
}

test('normalizeSecret restores escaped newlines from secret stores', () => {
  assert.equal(normalizeSecret('  a\\nb  '), 'a\nb')
})

test('key preflight accepts the matching key and rejects a different one', { skip: !hasCli && 'Tauri CLI is not installed' }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hmck-keypf-'))
  try {
    const a = generate(root, '第一组 key')
    const b = generate(root, 'b')
    const file = path.join(root, '测试 安装包.exe')
    const payload = Buffer.from('MZ signed installer fixture')
    fs.writeFileSync(file, payload)
    const signature = signWith(bin, a.secret, 'pw', file, '2.1.0')
    verifyUpdate(payload, a.pubkey, signature, '2.1.0')
    assert.throws(() => verifyUpdate(Buffer.from('changed'), a.pubkey, signature, '2.1.0'), /installer signature/)
    assert.throws(() => verifyUpdate(payload, a.pubkey, signature, '2.1.1'), /Signed version/)
    assert.throws(() => verifyUpdate(payload, b.pubkey, signature, '2.1.0'), /Wrong updater key/)
    const edited = Buffer.from(signature, 'base64').toString().replace('version:2.1.0', 'version:2.1.1')
    assert.throws(() => verifyUpdate(payload, a.pubkey, Buffer.from(edited).toString('base64'), '2.1.1'), /comment signature/)
    const tools = path.join(root, 'harness-core', 'v2')
    const config = path.join(root, 'harness-desk', 'src-tauri')
    fs.mkdirSync(tools, { recursive: true })
    fs.mkdirSync(config, { recursive: true })
    for (const name of ['write-updater-manifest.cjs', 'verify-updater.mts', 'release-notes.json'])
      fs.copyFileSync(path.join(__dirname, '../v2', name), path.join(tools, name))
    fs.writeFileSync(path.join(config, 'tauri.conf.json'), JSON.stringify({
      productName: 'Harness Desk 2', version: '2.1.0', plugins: { updater: { pubkey: a.pubkey } },
    }))
    const exe = path.join(root, 'Harness Desk 2_2.1.0_x64-setup.exe')
    fs.writeFileSync(exe, payload)
    fs.writeFileSync(exe + '.sig', signature)
    const create = () => spawnSync(process.execPath, [
      path.join(tools, 'write-updater-manifest.cjs'), 'harness-desk', '2.1.0', root,
    ], { encoding: 'utf8', windowsHide: true })
    const result = create()
    assert.equal(result.status, 0, result.stderr)
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'harness-desk-latest.json'), 'utf8'))
    assert.equal(manifest.version, '2.1.0')
    assert.equal(manifest.platforms['windows-x86_64'].signature, signature.trim())
    assert.equal(manifest.platforms['windows-x86_64'].url,
      'https://github.com/hongmengchen/harness-desk/releases/download/v2.1.0/Harness.Desk.2_2.1.0_x64-setup.exe')
    assert.ok(manifest.notes.trim())
    const { publicInstaller } = await import('../v2/public-installers.mts')
    const id = 'harness-desk'
    const commit = 'a'.repeat(40)
    const url = manifest.platforms['windows-x86_64'].url
    const feed = 'https://github.com/hongmengchen/harness-desk/releases/latest/download/latest.json'
    const app = {
      productName: 'Harness Desk 2', version: '2.1.0',
      plugins: { updater: { pubkey: a.pubkey, endpoints: [feed] } },
    }
    const files = new Map([
      ['https://raw.githubusercontent.com/hongmengchen/harness-desk/' + commit + '/src-tauri/tauri.conf.json', app],
      [feed, manifest],
      [url, payload],
      [url + '.sig', Buffer.from(signature)],
    ])
    const load = async key => {
      assert(files.has(key), 'Unexpected download')
      const entry = files.get(key)
      return Buffer.isBuffer(entry) ? entry : Buffer.from(JSON.stringify(entry))
    }
    const checked = await publicInstaller(id, commit, load)
    assert.equal(checked.name, path.basename(exe))
    assert.deepEqual(checked.bytes, payload)
    await assert.rejects(publicInstaller(id, 'main', load))
    files.set(feed, { ...manifest, version: '2.0.0' })
    await assert.rejects(publicInstaller(id, commit, load), /Latest release differs/)
    files.set(feed, { ...manifest, platforms: { 'windows-x86_64': { url: 'https://example.org/other' } } })
    await assert.rejects(publicInstaller(id, commit, load), /strictly equal/)
    files.set(feed, manifest)
    files.set(url, Buffer.from('corrupt'))
    await assert.rejects(publicInstaller(id, commit, load), /installer signature/)

    fs.writeFileSync(exe, 'changed')
    assert.match(create().stderr, /Invalid installer signature/)
    fs.mkdirSync(path.join(root, 'demo', 'src-tauri'), { recursive: true })
    fs.mkdirSync(path.join(root, 'harness-core', 'node_modules'), { recursive: true })
    fs.writeFileSync(path.join(root, 'demo', 'src-tauri', 'tauri.conf.json'), JSON.stringify({ plugins: { updater: { pubkey: a.pubkey } } }))
    const env = (k) => ({ ...process.env, TAURI_SIGNING_PRIVATE_KEY_DEMO: k.secret, TAURI_SIGNING_PRIVATE_KEY_PASSWORD_DEMO: 'pw' })
    assert.equal(check(root, 'demo', env(a)), keyIdOf(a.pubkey))
    assert.equal(check(root, 'demo', env({ secret: path.join(root, '第一组 key.key') })), keyIdOf(a.pubkey))
    assert.throws(() => check(root, 'demo', env(b)), /does not match/)
    assert.throws(() => check(root, 'demo', { ...env(a), TAURI_SIGNING_PRIVATE_KEY_PASSWORD_DEMO: 'wrong' }), /tauri signer failed/)
    assert.throws(() => check(root, 'demo', {}), /not available/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
