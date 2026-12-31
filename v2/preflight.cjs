'use strict'
// Fast static pre-flight for a v2 release. Runs in seconds (no compilation) and catches the
// failures that previously only showed up 9-15 minutes into the signed release build:
//   * plugin contract drift (see contract.cjs)
//   * version drift between plugin.json / tauri.conf.json / Cargo.toml
//   * Cargo.lock out of sync with Cargo.toml (package name / version) or a mutable Core pin
//   * privacy / secret leaks (see privacy-scan.cjs)
//
// usage: node preflight.cjs [--root <dir with all repos>] [--only <id>] [--skip-privacy] [--update-baseline]
const fs = require('node:fs')
const path = require('node:path')
const { checkRepo } = require('./contract.cjs')
const { scanRepo, loadDenylist } = require('./privacy-scan.cjs')

const REPOS = ['harness-desk', 'git-branch-manager', 'harness-sessions', 'skill-stats', 'argo-token', 'kube-token', 'npm-token', 'dev-quotes', 'harness-local', 'harness-connect', 'harness-gc']
const PLUGINS = REPOS.filter(id => id !== 'harness-desk')
const BASELINE = path.join(__dirname, 'contract-baseline.json')
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
const exists = file => fs.existsSync(file)

function cargoPackage(dir) {
  const file = path.join(dir, 'Cargo.toml')
  if (!exists(file)) return null
  const text = fs.readFileSync(file, 'utf8')
  const section = /\[package\]([\s\S]*?)(?:\n\[|$)/.exec(text)?.[1] || ''
  const name = /^\s*name\s*=\s*"([^"]+)"/m.exec(section)?.[1]
  const version = /^\s*version\s*=\s*"([^"]+)"/m.exec(section)?.[1]
  return name ? { name, version } : null
}

function lockHasPackage(dir, pkg) {
  const file = path.join(dir, 'Cargo.lock')
  if (!exists(file)) return `Cargo.lock is missing in ${dir} (release builds use --locked)`
  const text = fs.readFileSync(file, 'utf8')
  const re = new RegExp(`name = "${pkg.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"\\s+version = "([^"]+)"`)
  const m = re.exec(text)
  if (!m) return `Cargo.lock does not contain package "${pkg.name}" - run cargo update/generate-lockfile and commit it`
  if (pkg.version && m[1] !== pkg.version) return `Cargo.lock has ${pkg.name} ${m[1]} but Cargo.toml says ${pkg.version} - commit the refreshed Cargo.lock`
  return null
}

function staticChecks(root, id) {
  const repo = path.join(root, id)
  const errors = []
  const warnings = []
  const err = message => errors.push({ key: 'static', message: `${id}: ${message}` })
  const warn = message => warnings.push({ key: 'static', message: `${id}: ${message}` })
  // Plugin-only releases do not rebuild the standalone Tauri shell, so its version may lag.
  const shellDrift = message => (id === 'harness-desk' ? err : warn)(message)
  const manifestFile = path.join(repo, 'v2', 'plugin.json')
  const manifest = exists(manifestFile) ? readJson(manifestFile) : null
  const appVersion = id === 'harness-desk'
    ? (exists(path.join(repo, 'v2-ui', 'package.json')) ? readJson(path.join(repo, 'v2-ui', 'package.json')).version : null)
    : manifest?.version
  const tauriFile = path.join(repo, 'src-tauri', 'tauri.conf.json')
  if (exists(tauriFile)) {
    const conf = readJson(tauriFile)
    if (appVersion && conf.version !== appVersion) shellDrift(`tauri.conf.json version ${conf.version} != ${appVersion}`)
    const tauriPkg = cargoPackage(path.join(repo, 'src-tauri'))
    if (tauriPkg && appVersion && tauriPkg.version !== appVersion) shellDrift(`src-tauri/Cargo.toml version ${tauriPkg.version} != ${appVersion}`)
    if (tauriPkg) {
      const problem = lockHasPackage(path.join(repo, 'src-tauri'), tauriPkg)
      if (problem) err(`src-tauri: ${problem}`)
    }
    const lockFile = path.join(repo, 'src-tauri', 'Cargo.lock')
    if (exists(lockFile)) {
      const lock = fs.readFileSync(lockFile, 'utf8')
      const pin = /name = "harness-desktop"\s+version = "[^"]+"\s+source = "git\+https:\/\/github.com\/hongmengchen\/harness-core\.git\?rev=([a-f0-9]{40})#\1"/.exec(lock)
      if (!pin) err('src-tauri/Cargo.lock must pin harness-desktop to an immutable 40-char revision')
    }
    const updater = conf.plugins?.updater
    if (updater && !(typeof updater.pubkey === 'string' && updater.pubkey.length > 40)) err('tauri updater pubkey is missing')
  }
  if (id === 'harness-gc') {
    const version = /^version\s*=\s*"([^"]+)"/m.exec(fs.readFileSync(path.join(repo, 'Cargo.toml'), 'utf8'))?.[1]
    if (!version || version !== appVersion) err('workspace version must match plugin.json')
    for (const name of ['harness-gc-core', 'harness-gc-cli']) {
      const problem = lockHasPackage(repo, { name, version })
      if (problem) err(problem)
    }
  }
  const nativeDir = path.join(repo, 'native')
  const nativePkg = cargoPackage(nativeDir)
  if (nativePkg) {
    if (manifest?.version && nativePkg.version !== manifest.version) err(`native/Cargo.toml version ${nativePkg.version} != plugin.json ${manifest.version}`)
    const problem = lockHasPackage(nativeDir, nativePkg)
    if (problem) err(`native: ${problem}`)
  }
  return { errors, warnings }
}

function run(argv) {
  const opt = { root: path.resolve(__dirname, '..', '..'), only: null, privacy: true, update: false }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--root') opt.root = path.resolve(argv[++i])
    else if (argv[i] === '--only') opt.only = argv[++i]
    else if (argv[i] === '--skip-privacy') opt.privacy = false
    else if (argv[i] === '--update-baseline') opt.update = true
  }
  const baseline = exists(BASELINE) ? readJson(BASELINE) : {}
  const next = {}
  const deny = opt.privacy ? loadDenylist() : []
  let failed = 0
  const ids = REPOS.filter(id => (!opt.only || opt.only === id) && exists(path.join(opt.root, id)))
  for (const id of ids) {
    const lines = []
    const sc = staticChecks(opt.root, id)
    const errors = [...sc.errors]
    for (const w of sc.warnings) lines.push(`  drift  ${w.message}`)
    if (PLUGINS.includes(id)) {
      const c = checkRepo(opt.root, id, baseline)
      errors.push(...c.errors)
      next[id] = [...c.errors, ...c.warnings].map(f => f.key).sort()
      for (const w of c.warnings) lines.push(`  known  ${w.key}`)
      for (const s of c.stale) lines.push(`  stale baseline entry (fixed? remove it): ${s}`)
    }
    if (opt.privacy && exists(path.join(opt.root, id, '.git'))) {
      for (const f of scanRepo(path.join(opt.root, id), { deny })) {
        errors.push({ key: 'privacy', message: `${id}: ${f.file}:${f.line} [${f.rule}] ${f.snippet}` })
      }
    }
    console.log(`${errors.length ? 'FAIL' : 'ok  '} ${id}`)
    for (const l of lines) console.log(l)
    for (const e of errors) console.log(`  ERROR ${e.message}`)
    failed += errors.length
  }
  if (opt.update) {
    const merged = { ...baseline, ...next }
    fs.writeFileSync(BASELINE, JSON.stringify(merged, null, 2) + '\n')
    console.log('baseline updated:', BASELINE)
    return 0
  }
  console.log(failed ? `preflight: ${failed} problem(s)` : 'preflight: all checks passed')
  return failed ? 1 : 0
}

module.exports = { run, staticChecks }
if (require.main === module) process.exit(run(process.argv.slice(2)))
