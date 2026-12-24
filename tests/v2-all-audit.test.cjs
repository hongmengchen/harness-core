'use strict'
const { strict: assert } = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { auditInstallers } = require('../v2/audit.cjs')

test('audits all four standalone installers with independent plugin versions', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hd-release-audit-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const apps = ['harness-desk', 'git-branch-manager', 'harness-sessions', 'skill-stats']
  const installers = path.join(root, 'installers')
  fs.mkdirSync(installers)
  const pin = 'a'.repeat(40)
  for (const id of apps) {
    const project = path.join(root, id)
    const tauri = path.join(project, 'src-tauri')
    fs.mkdirSync(tauri, { recursive: true })
    fs.writeFileSync(path.join(tauri, 'tauri.conf.json'), JSON.stringify({
      productName: id, version: '2.0.1', identifier: `com.example.v2.${id}`,
      plugins: { updater: { pubkey: 'example'.repeat(8), endpoints: [`https://github.com/hongmengchen/${id}/releases/latest/download/latest.json`] } },
      bundle: { createUpdaterArtifacts: true, windows: { nsis: { installMode: 'currentUser' } } },
    }))
    fs.writeFileSync(path.join(tauri, 'Cargo.toml'), '[package]\nversion = "2.0.1"\n')
    fs.writeFileSync(path.join(tauri, 'Cargo.lock'), `name = "harness-desktop"\nversion = "2.0.0"\nsource = "git+https://github.com/hongmengchen/harness-core.git?rev=${pin}#${pin}"\n`)
    const packagePath = path.join(project, id === 'harness-desk' ? 'v2-ui/package.json' : 'v2/plugin.json')
    fs.mkdirSync(path.dirname(packagePath))
    fs.writeFileSync(packagePath, JSON.stringify({ version: id === 'harness-desk' ? '2.0.1' : '2.0.2' }))
    fs.writeFileSync(path.join(installers, `${id}_2.0.1_x64-setup.exe`), 'MZ synthetic fixture')
  }
  const read = []
  const record = file => { read.push(path.basename(file)); return fs.readFileSync(file) }
  assert.deepEqual([...auditInstallers(root, installers, record)], [pin])
  assert.deepEqual(read.sort(), apps.map(id => `${id}_2.0.1_x64-setup.exe`).sort())
  fs.unlinkSync(path.join(installers, 'skill-stats_2.0.1_x64-setup.exe'))
  assert.throws(() => auditInstallers(root, installers, record), /skill-stats_2\.0\.1/)
})
