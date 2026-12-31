// Offline preparation only. Never run a candidate or publish from here.
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

type Info = {
  id: string
  version: string
  name: string
  protocol: number
  platform: string
  sha256: string
  permissions: string[]
}
const require = createRequire(import.meta.url)
const { digest, unpack } = require('./pack.cjs') as {
  digest: (file: Buffer) => string
  unpack: (file: Buffer, meta: Info) => Info
}
const read = (file: string) => fs.readFileSync(file)
const json = <T,>(file: string): T =>
  JSON.parse(
    read(file)
      .toString()
      .replace(/^\uFEFF/, ''),
  )

const shells = new Map([
  ['harness-desk', 'Harness Desk'],
  ['harness-sessions', 'Harness Sessions'],
  ['git-branch-manager', 'Git Branch Manager'],
  ['skill-stats', 'Skill Stats'],
])
const terminal = 'harness-terminal'
const desk = 'harness-desk'
const tokens = ['argo-token', 'kube-token', 'npm-token']
const additional = ['dev-quotes', 'harness-local']
const version = /^\d+\.\d+\.\d+(?:-beta\.\d+)?$/
const reviewed = require('./revisions.json') as Record<string, string>

export function layout(
  pins: Record<string, string>,
  core: string,
  expected: Record<string, string>,
  sums: string,
  deskVersion: string,
) {
  assert(version.test(deskVersion) && deskVersion.startsWith('2.'), 'Invalid Desk version')
  assert(/^[a-f0-9]{40}$/.test(core))
  assert.equal(pins['harness-core'], core)
  const products = [...shells.keys(), terminal, ...tokens]
  if (additional.some((id) => Object.hasOwn(pins, id))) products.push(...additional)
  for (const id of ['harness-connect', 'harness-gc']) if (Object.hasOwn(expected, id)) products.push(id)
  assert.deepEqual(Object.keys(pins).sort(), [...products, 'harness-core'].sort())
  assert.deepEqual(Object.keys(expected).sort(), [...products].sort(), 'Review all revisions before staging')
  for (const id of products) {
    assert(/^[a-f0-9]{40}$/.test(pins[id]), 'Invalid revision for ' + id)
    assert.equal(pins[id], expected[id], 'Unreviewed version of ' + id)
  }
  const checksums = new Map<string, string>()
  for (const line of sums.trimEnd().split(/\r?\n/)) {
    const match = /^([a-f0-9]{64})  ([\w .-]+)$/.exec(line)
    assert(match && !checksums.has(match[2]), 'Invalid or duplicate checksum')
    checksums.set(match[2], match[1])
  }
  const installers = new Map<string, { file: string; release: string }>()
  for (const [id, title] of shells) {
    const prefix = title + ' 2_'
    const suffix = '_x64-setup.exe'
    const matches = [...checksums.keys()].filter((name) => name.startsWith(prefix) && name.endsWith(suffix))
    assert.equal(matches.length, 1, 'Expected exactly one installer for ' + id)
    const file = matches[0]
    const release = file.slice(prefix.length, -suffix.length)
    assert(version.test(release) && release.startsWith('2.'), 'Invalid installer version')
    if (id === desk) assert.equal(release, deskVersion, 'Unexpected Desk installer')
    installers.set(id, { file, release })
  }
  const plugins = products.filter((id) => id !== terminal && id !== desk)
  const allowed = [...installers.values()]
    .map((item) => item.file)
    .concat(
      'hmck.exe',
      plugins.map((id) => id + '-plugin.zip'),
    )
  assert.deepEqual([...checksums.keys()].sort(), allowed.sort(), 'Incomplete candidate or unexpected files')
  return { products, installers, checksums }
}

export function prepare(root: string, out: string, deskVersion: string, core: string) {
  const raw = path.join(root, 'candidate')
  const nsis = path.join(root, 'target/v2-local/rust/x86_64-pc-windows-msvc/release/bundle/nsis')
  const pins = json<Record<string, string>>(path.join(root, 'revisions.json'))
  const sums = read(path.join(raw, 'SHA256SUMS')).toString()
  const { products, installers, checksums } = layout(pins, core, reviewed, sums, deskVersion)
  const index: (Info & { builtin: false; notes: string })[] = []
  const preview = deskVersion.includes('-')
  const outputs: Array<{ id: string; filename: string; data: Buffer }> = []
  const notes = new Map<string, string>()
  // Check every digest and manifest before creating any output directory.
  for (const id of products) {
    const hashes: string[] = []
    function stage(dir: string, name: string) {
      const data = read(path.join(dir, name))
      const sha = digest(data)
      assert.equal(checksums.get(name), sha, name)
      const filename = name.replaceAll(' ', '-')
      hashes.push(sha + '  ' + filename)
      outputs.push({ id, filename, data })
      return data
    }
    let title = shells.get(id) ?? 'Harness Terminal'
    const installer = installers.get(id)
    if (installer || id === terminal) {
      const bytes = installer ? stage(nsis, installer.file) : stage(raw, 'hmck.exe')
      assert.equal(bytes.subarray(0, 2).toString(), 'MZ')
    }
    const versions = installer ? ['独立版 ' + installer.release] : []
    if (id !== desk && id !== terminal) {
      const info = json<Info>(path.join(raw, id + '.json'))
      assert.equal(info.id, id)
      assert(version.test(info.version), 'Invalid plugin version')
      if (!preview) assert(!info.version.includes('-'), 'Cannot stage a preview plugin in the stable catalog')
      const manifest = unpack(stage(raw, id + '-plugin.zip'), info)
      assert.equal(info.name, manifest.name)
      assert.equal(info.protocol, 2)
      assert.equal(info.platform, 'win32-x64')
      assert.deepEqual(info.permissions, manifest.permissions)
      title = manifest.name
      versions.push('插件版 ' + info.version)
      index.push({ ...info, builtin: false, notes: title + ' ' + info.version })
    }
    if (!preview && installer)
      assert(!installer.release.includes('-'), 'Cannot stage a preview installer as stable')
    const usage = [
      installer && '独立安装包仅供当前用户安装。',
      id === terminal && '将 hmck.exe 放在独立目录中运行。',
      id !== terminal && id !== desk && 'ZIP 供 HD 2 插件中心使用。',
      '下载后请核对 SHA256SUMS。',
    ]
      .filter(Boolean)
      .join('')
    notes.set(
      id,
      [
        '## ' + title + ' · Windows x64',
        versions.join(' · '),
        usage,
        '[构建所用 Core](https://github.com/hongmengchen/harness-core/commit/' + core + ')',
      ]
        .filter(Boolean)
        .join('\n\n') + '\n',
    )
    outputs.push({ id, filename: 'SHA256SUMS', data: Buffer.from(hashes.join('\n') + '\n') })
  }
  fs.mkdirSync(out)
  for (const [id, body] of notes) {
    fs.mkdirSync(path.join(out, id))
    fs.writeFileSync(path.join(out, id + '.md'), body)
  }
  for (const file of outputs) fs.writeFileSync(path.join(out, file.id, file.filename), file.data)
  fs.writeFileSync(path.join(out, preview ? 'beta.json' : 'stable.json'), JSON.stringify(index, null, 2) + '\n')
  console.log(
    'Verified',
    checksums.size,
    'packages for',
    products.length,
    'products and',
    index.length,
    'official plugins',
  )
}
