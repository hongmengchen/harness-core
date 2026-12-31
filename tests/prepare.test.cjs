'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const Zip = require('adm-zip')
const { layout } = require('../v2/prepare.mts')
const { prepare } = require('../v2/prepare.cjs')
const { digest } = require('../v2/pack.cjs')
const reviewed = require('../v2/revisions.json')

const core = 'a'.repeat(40)
const pins = { ...reviewed, 'harness-core': core }
const applications = ['Harness Desk', 'Harness Sessions', 'Git Branch Manager', 'Skill Stats']
const plugins = Object.keys(reviewed).filter((id) => id !== 'harness-desk' && id !== 'harness-terminal')
const files = [
  'hmck.exe',
  ...applications.map((name, i) => name + ' 2_2.0.' + i + '_x64-setup.exe'),
  ...plugins.map((id) => id + '-plugin.zip'),
]
const sums = (names) => names.map((name) => '1'.repeat(64) + '  ' + name).join('\n')

test('Preview inventory rejects missing, ambiguous or unreviewed product combinations', () => {
  const check = (files, revisions = pins) => layout(revisions, core, reviewed, sums(files), '2.0.0')
  const { checksums, installers } = check(files)
  assert.equal(checksums.size, 5 + plugins.length)
  assert.ok(checksums.has('harness-gc-plugin.zip'))
  assert.ok(checksums.has('harness-connect-plugin.zip'))
  assert.throws(() => check(files.filter((file) => file !== 'harness-connect-plugin.zip')), /Incomplete candidate/)
  assert.equal(installers.get('skill-stats').release, '2.0.3')
  assert.throws(() => check(files.slice(1)), /Incomplete candidate/)
  assert.throws(() => check(files.concat(files[1])), /duplicate checksum/)
  assert.throws(() => check(files.concat('Harness Desk 2_2.0.1_x64-setup.exe')), /exactly one/)
  assert.throws(() => check(files, { ...pins, 'harness-local': 'b'.repeat(40) }), /Unreviewed/)
  assert.throws(() => layout(pins, core, reviewed, sums(files), '2.8.0'), /Unexpected Desk/)
})

test('Offline preparation checks all candidate digests before writing the package directories', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prepare-fixture-'))
  t.after(() => fs.rmSync(root, { force: true, recursive: true }))
  const candidate = path.join(root, 'candidate')
  const installers = path.join(root, 'target/v2-local/rust/x86_64-pc-windows-msvc/release/bundle/nsis')
  for (const dir of [candidate, installers]) fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(root, 'revisions.json'), JSON.stringify(pins))
  const checksums = []
  for (const filename of files) {
    const folder = filename.includes('-setup.exe') ? installers : candidate
    let data = Buffer.from('MZ inert package fixture')
    if (filename.endsWith('.zip')) {
      const id = filename.slice(0, -'-plugin.zip'.length)
      const zip = new Zip()
      const manifest = {
        id,
        name: id,
        version: '1.2.3',
        minDeskVersion: id === 'harness-connect' ? '2.2.0' : undefined,
        protocol: 2,
        platforms: ['win32-x64'],
        engines: { harnessDesk: '^2.0.0' },
        entries: { cli: { file: 'fixture.exe', runtime: 'native' } },
        methods: ['read'],
        permissions: [],
      }
      zip.addFile('plugin.json', Buffer.from(JSON.stringify(manifest)))
      zip.addFile('fixture.exe', Buffer.from('inert fixture'))
      data = zip.toBuffer()
      const info = {
        id,
        name: id,
        version: manifest.version,
        minDeskVersion: manifest.minDeskVersion,
        protocol: 2,
        platform: 'win32-x64',
        permissions: [],
        sha256: digest(data),
      }
      fs.writeFileSync(path.join(candidate, id + '.json'), JSON.stringify(info))
    }
    fs.writeFileSync(path.join(folder, filename), data)
    checksums.push(digest(data) + '  ' + filename)
  }
  const out = path.join(root, 'output')
  const list = path.join(candidate, 'SHA256SUMS')
  fs.writeFileSync(list, checksums.join('\n'))
  prepare(root, out, '2.0.0', core)
  const catalog = JSON.parse(fs.readFileSync(path.join(out, 'stable.json')))
  assert.equal(catalog.length, plugins.length)
  assert.equal(catalog.find((entry) => entry.id === 'harness-connect').minDeskVersion, '2.2.0')
  assert.ok(catalog.every((p) => p.version === '1.2.3' && !p.builtin))
  assert.match(fs.readFileSync(path.join(out, 'harness-sessions.md'), 'utf8'), /2\.0\.1.*1\.2\.3/)
  assert.throws(() => prepare(root, out, '2.0.0', core), /EEXIST/)
  fs.appendFileSync(path.join(candidate, files.at(-1)), 'modified')
  const rejected = path.join(root, 'bad')
  assert.throws(() => prepare(root, rejected, '2.0.0', core))
  assert.equal(fs.existsSync(rejected), false)
})
