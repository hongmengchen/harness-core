'use strict'

// Create the static manifest consumed by tauri-plugin-updater. The installer
// and its detached signature are produced by the official Tauri build. This
// script only reads those files and writes JSON, so it never handles a private
// signing key.
const fs = require('node:fs')
const path = require('node:path')
const { verifyUpdate } = require('./verify-updater.mts')
const summaries = require('./release-notes.json')

const [id, version, artifactDir, notesFile] = process.argv.slice(2)
if (!id || !version || !artifactDir) {
  console.error('usage: node v2/write-updater-manifest.cjs <id> <version> <artifact-dir> [notes-file]')
  process.exit(2)
}

const repo = `hongmengchen/${id}`
const files = fs.readdirSync(artifactDir)
const productPrefix = {
  'harness-desk': 'Harness Desk 2',
  'git-branch-manager': 'Git Branch Manager 2',
  'harness-sessions': 'Harness Sessions 2',
  'skill-stats': 'Skill Stats 2',
}[id]
if (typeof productPrefix !== 'string') throw new Error(`unsupported desktop product ${id}`)
const installer = files.find(name => name === productPrefix + '_' + version + '_x64-setup.exe')
if (!installer) throw new Error(`signed NSIS installer not found in ${artifactDir}`)

const signatureName = files.find(name =>
  name === `${installer}.sig` || name === installer.replace(/\.exe$/i, '.sig'),
)
if (!signatureName) throw new Error(`signature for ${installer} not found in ${artifactDir}`)

const signature = fs.readFileSync(path.join(artifactDir, signatureName), 'utf8').trim()
if (!signature) throw new Error(`signature for ${installer} is empty`)

const conf = JSON.parse(fs.readFileSync(
  path.resolve(__dirname, '../..', id, 'src-tauri', 'tauri.conf.json'), 'utf8',
).replace(/^\uFEFF/, ''))
if (conf.version !== version || conf.productName !== productPrefix) throw new Error('App configuration mismatch')
verifyUpdate(fs.readFileSync(path.join(artifactDir, installer)), conf.plugins.updater.pubkey, signature, version)

const notes = notesFile && fs.existsSync(notesFile)
  ? fs.readFileSync(notesFile, 'utf8').trim()
  : summaries[id]?.version === version ? summaries[id].notes : `请查看 ${repo} 的 GitHub Release 说明。`

const manifest = {
  version,
  notes,
  pub_date: new Date().toISOString(),
  platforms: {
    'windows-x86_64': {
      signature,
      // GitHub CLI normalizes spaces in release asset names to dots.
      url: `https://github.com/${repo}/releases/download/v${version}/${encodeURIComponent(installer.replaceAll(' ', '.'))}`,
    },
  },
}

const serialized = `${JSON.stringify(manifest, null, 2)}\n`
const output = path.join(artifactDir, `${id}-latest.json`)
fs.writeFileSync(output, serialized)
// Keep a generic copy for local inspection. The staging helper always uses
// the product-specific file so multiple manifests cannot overwrite one another.
fs.writeFileSync(path.join(artifactDir, 'latest.json'), serialized)
console.log(`wrote ${output}`)
