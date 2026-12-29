'use strict'
// One-command, verified publish of a finished "Desktop v2 release build" run.
//
//   node v2/publish.cjs --run <runId> --target <id> --notes <release-notes.md> [--summary "<one line for stable.json>"]
//                       [--root <dir with all repos>] [--dry-run] [--no-push] [--no-standalone]
//                       [--artifacts <dir>]   reuse an already downloaded artifact (flaky network / retry)
//
// Replaces the manual download -> hash -> signature -> release -> stable.json routine. Every check is
// done BEFORE anything is uploaded, so a bad artifact never reaches users:
//   * the run succeeded and belongs to harness-core
//   * plugin zip hash == <id>.json hash; version is not released yet
//   * updater signature key id == public key in tauri.conf.json (all four Tauri applications)
//   * latest.json signature/version/url agree with the installer that is uploaded
// Release naming matches the existing releases:
//   plugin:      <repo>  tag desktop-v<ver>   "<Name> Plugin desktop-v<ver>"   (zip + json)
//   application: <repo>  tag v<ver>           "<Product> v<ver>"               (exe + sig + latest.json, Latest)
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const { execFileSync } = require('node:child_process')
const { keyIdOf } = require('./key-preflight.cjs')
const { verifyUpdate } = require('./verify-updater.mts')

const ORG = 'hongmengchen'
const CORE = `${ORG}/harness-core`
const APPS = {
  'git-branch-manager': { product: 'Git Branch Manager 2', installer: 'Git Branch Manager 2', manifest: 'git-branch-manager-latest.json' },
  'skill-stats': { product: 'Skill Stats 2', installer: 'Skill Stats 2', manifest: 'skill-stats-latest.json' },
  'harness-desk': { product: 'Harness Desk 2', installer: 'Harness Desk 2', manifest: 'harness-desk-latest.json' },
  'harness-sessions': { product: 'Harness Sessions 2', installer: 'Harness Sessions 2', manifest: 'harness-sessions-latest.json' }
}

const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 28, ...opts }).trim()
const gh = (...args) => sh('gh', args)
const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
const dotted = name => name.replace(/ /g, '.')

function fail(message) { throw new Error(message) }
// A dry run may be pointed at an already-published build to rehearse every check.
function ensureNew(o, plan, repo, tag, what) {
  if (!releaseExists(repo, tag)) return
  if (o.dry) plan.checks.push(`WARNING ${what} ${tag} already exists (ignored in dry run)`)
  else fail(`${what} ${tag} is already released`)
}
function releaseExists(repo, tag) {
  try { gh('release', 'view', tag, '-R', `${ORG}/${repo}`, '--json', 'tagName'); return true } catch { return false }
}
function find(dir, predicate, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name)
    if (e.isDirectory()) find(full, predicate, out)
    else if (predicate(e.name, full)) out.push(full)
  }
  return out
}

function parseArgs(argv) {
  const o = { root: path.resolve(__dirname, '..', '..'), push: true, standalone: true, dry: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--run') o.run = argv[++i]
    else if (a === '--target') o.target = argv[++i]
    else if (a === '--notes') o.notes = argv[++i]
    else if (a === '--summary') o.summary = argv[++i]
    else if (a === '--root') o.root = path.resolve(argv[++i])
    else if (a === '--artifacts') o.artifacts = path.resolve(argv[++i])
    else if (a === '--dry-run') o.dry = true
    else if (a === '--no-push') o.push = false
    else if (a === '--no-standalone') o.standalone = false
    else fail(`unknown argument ${a}`)
  }
  if (!o.run || !o.target || !o.notes) fail('usage: publish.cjs --run <runId> --target <id> --notes <file> [--summary "..."] [--dry-run] [--no-push]')
  if (!fs.existsSync(o.notes) || !fs.readFileSync(o.notes, 'utf8').trim()) fail(`release notes file is missing or empty: ${o.notes}`)
  return o
}

function verifyInstaller(o, app, version, nsis, commit, plan) {
  const cfg = APPS[app]
  const exe = path.join(nsis, `${cfg.installer}_${version}_x64-setup.exe`)
  const sig = exe + '.sig'
  const manifestFile = path.join(nsis, cfg.manifest)
  for (const f of [exe, sig, manifestFile]) if (!fs.existsSync(f)) fail(`${app}: expected build output is missing: ${path.basename(f)}`)
  if (fs.readFileSync(exe).subarray(0, 2).toString() !== 'MZ') fail(`${app}: installer is not a Windows executable`)
  const confText = sh('git', ['-C', path.join(o.root, app), 'show', `${commit}:src-tauri/tauri.conf.json`])
  const conf = JSON.parse(confText.replace(/^\uFEFF/, ''))
  if (conf.version !== version || conf.productName !== cfg.installer) fail(app + ': installer configuration mismatch')
  const pubId = keyIdOf(conf.plugins.updater.pubkey)
  const sigText = fs.readFileSync(sig, 'utf8').trim()
  const sigId = keyIdOf(sigText)
  if (pubId !== sigId) fail(`${app}: installer is signed with key ${sigId} but the app trusts ${pubId}. Do NOT publish; fix the repository secret and rebuild.`)
  const manifest = readJson(manifestFile)
  const platform = manifest.platforms?.['windows-x86_64']
  if (manifest.version !== version) fail(`${app}: latest.json version ${manifest.version} != ${version}`)
  if (!platform || platform.signature.trim() !== sigText) fail(`${app}: latest.json signature does not match the .sig file`)
  const url = `https://github.com/${ORG}/${app}/releases/download/v${version}/${dotted(path.basename(exe))}`
  if (platform.url !== url) fail(`${app}: latest.json url ${platform.url} != ${url}`)
  verifyUpdate(fs.readFileSync(exe), conf.plugins.updater.pubkey, sigText, manifest.version)
  plan.checks.push(`${app} ${version}: installer and signed version verified with key ${sigId}`)
  return { exe, sig, manifestFile }
}

// GitHub's artifact CDN occasionally stalls from this network: bound each attempt and retry.
function download(run, dir) {
  for (let attempt = 1; ; attempt++) {
    try { sh('gh', ['run', 'download', run, '-R', CORE, '-D', dir], { timeout: 5 * 60 * 1000 }); return } catch (e) {
      if (attempt >= 3) fail(`artifact download failed after ${attempt} attempts (${e.message.split('\n')[0]}). Download it manually and pass --artifacts <dir>.`)
      console.log(`download attempt ${attempt} failed, retrying...`)
    }
  }
}

function stage(files, dir) {
  fs.mkdirSync(dir, { recursive: true })
  return files.map(([src, name]) => { const dest = path.join(dir, name); fs.copyFileSync(src, dest); return dest })
}

function updateCatalog(o, entry, plan) {
  const file = path.join(o.root, 'harness-desk', 'plugins', 'v2', 'stable.json')
  const raw = fs.readFileSync(file, 'utf8')
  const eol = raw.includes('\r\n') ? '\r\n' : '\n'
  const list = JSON.parse(raw.replace(/^\uFEFF/, ''))
  const i = list.findIndex(x => x.id === entry.id)
  if (i < 0) list.push(entry)
  else list[i] = { ...list[i], ...entry }
  const text = JSON.stringify(list, null, 2).replace(/\n/g, eol) + eol
  plan.catalog = { file, text, id: entry.id, version: entry.version }
}

async function main() {
  const o = parseArgs(process.argv.slice(2))
  const plan = { checks: [], uploads: [] }
  const run = JSON.parse(gh('run', 'view', o.run, '-R', CORE, '--json', 'conclusion,status,workflowName,headSha'))
  if (run.status !== 'completed' || run.conclusion !== 'success') fail(`run ${o.run} is ${run.status}/${run.conclusion}, not a successful build`)
  if (run.workflowName !== 'Desktop v2 release build') fail(`run ${o.run} is "${run.workflowName}", not a release build`)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `hmck-publish-${o.run}-`))
  if (o.artifacts) fs.cpSync(o.artifacts, tmp, { recursive: true })
  else download(o.run, tmp)
  // The build pins every repository in harness-core/v2/revisions.json at the run's commit.
  const pins = JSON.parse(gh('api', '-H', 'Accept: application/vnd.github.raw', `repos/${CORE}/contents/v2/revisions.json?ref=${run.headSha}`))
  const commit = pins[o.target]
  if (!/^[0-9a-f]{40}$/.test(commit || '')) fail(`revisions.json at ${run.headSha.slice(0, 8)} has no pinned commit for ${o.target}`)
  const nsis = path.dirname(find(tmp, n => n.endsWith('-setup.exe'))[0] || path.join(tmp, 'none', 'x'))
  const notes = o.summary || fs.readFileSync(o.notes, 'utf8').split(/\r?\n/).find(l => l.trim() && !l.startsWith('#'))?.replace(/^[-*]\s*/, '').trim()
  const releases = []

  if (o.target === 'harness-desk') {
    const version = readJson(path.join(o.root, 'harness-desk', 'v2-ui', 'package.json')).version
    ensureNew(o, plan, 'harness-desk', `v${version}`, 'harness-desk')
    const f = verifyInstaller(o, 'harness-desk', version, nsis, commit, plan)
    const files = stage([[f.exe, dotted(path.basename(f.exe))], [f.sig, dotted(path.basename(f.exe)) + '.sig'], [f.manifestFile, 'latest.json']], path.join(tmp, 'out-desk'))
    releases.push({ repo: 'harness-desk', tag: `v${version}`, title: `${APPS['harness-desk'].product} v${version}`, files, latest: true })
  } else {
    const meta = find(tmp, n => n === `${o.target}.json`)[0]
    const zip = find(tmp, n => n === `${o.target}-plugin.zip`)[0]
    if (!meta || !zip) fail(`artifact has no ${o.target} plugin package - was the run built with target=${o.target}?`)
    const m = readJson(meta)
    if (sha256(zip) !== m.sha256) fail(`${o.target}: plugin.zip sha256 ${sha256(zip)} != ${m.sha256} in ${o.target}.json`)
    const manifest = JSON.parse(sh('git', ['-C', path.join(o.root, o.target), 'show', `${commit}:v2/plugin.json`]).replace(/^\uFEFF/, ''))
    if (manifest.minDeskVersion !== m.minDeskVersion) fail(`${o.target}: minimum Desk version differs from plugin.json`)
    if (manifest.version !== m.version) fail(`${o.target}: plugin.json at ${commit.slice(0, 8)} is ${manifest.version} but the build says ${m.version}`)
    plan.checks.push(`${o.target} ${m.version}: plugin sha256 ${m.sha256.slice(0, 12)}… matches`)
    ensureNew(o, plan, o.target, `desktop-v${m.version}`, o.target)
    const files = stage([[zip, path.basename(zip)], [meta, path.basename(meta)]], path.join(tmp, 'out-plugin'))
    releases.push({ repo: o.target, tag: `desktop-v${m.version}`, title: `${m.name} Plugin desktop-v${m.version}`, files, latest: false })
    updateCatalog(o, { id: m.id, name: m.name, label: m.label, version: m.version, minDeskVersion: m.minDeskVersion, sha256: m.sha256, permissions: m.permissions || [], protocol: m.protocol, platform: m.platform, builtin: false, notes: notes || '' }, plan)
    if (APPS[o.target] && o.standalone && fs.existsSync(path.join(nsis, `${APPS[o.target].installer}_${m.version}_x64-setup.exe`)) && !releaseExists(o.target, `v${m.version}`)) {
      const f = verifyInstaller(o, o.target, m.version, nsis, commit, plan)
      const app = stage([[f.exe, dotted(path.basename(f.exe))], [f.sig, dotted(path.basename(f.exe)) + '.sig'], [f.manifestFile, 'latest.json']], path.join(tmp, 'out-app'))
      releases.unshift({ repo: o.target, tag: `v${m.version}`, title: `${APPS[o.target].product} v${m.version}`, files: app, latest: true })
    }
  }

  console.log('Pre-upload checks:'); plan.checks.forEach(c => console.log('  ok ' + c))
  for (const r of releases) console.log(`Release ${r.repo} ${r.tag} "${r.title}" <- ${r.files.map(f => path.basename(f)).join(', ')}${r.latest ? ' [Latest]' : ''}`)
  if (plan.catalog) console.log(`Catalog: harness-desk/plugins/v2/stable.json -> ${plan.catalog.id} ${plan.catalog.version}`)
  if (o.dry) { console.log('Dry run: nothing uploaded. Staged files kept in ' + tmp); return }

  for (const r of releases) {
    gh('release', 'create', r.tag, ...r.files, '-R', `${ORG}/${r.repo}`, '--target', commit, '--title', r.title, '--notes-file', o.notes, r.latest ? '--latest' : '--latest=false')
    const assets = JSON.parse(gh('release', 'view', r.tag, '-R', `${ORG}/${r.repo}`, '--json', 'assets')).assets
    const missing = r.files.map(f => path.basename(f)).filter(n => !assets.some(a => a.name === n && a.state === 'uploaded'))
    if (missing.length) fail(`${r.repo} ${r.tag}: assets not uploaded: ${missing.join(', ')}`)
    if (r.latest) {
      const latest = JSON.parse(gh('api', `repos/${ORG}/${r.repo}/releases/latest`)).tag_name
      if (latest !== r.tag) fail(`${r.repo}: releases/latest is ${latest}, expected ${r.tag}`)
    }
    console.log(`published ${r.repo} ${r.tag} (${assets.length} assets)`)
  }
  if (plan.catalog) {
    const repo = path.join(o.root, 'harness-desk')
    sh('git', ['-C', repo, 'pull', '--rebase', '--autostash'])
    fs.writeFileSync(plan.catalog.file, plan.catalog.text)
    sh('git', ['-C', repo, 'add', 'plugins/v2/stable.json'])
    sh('git', ['-C', repo, 'commit', '-m', `chore(catalog): ${plan.catalog.id} ${plan.catalog.version}`])
    if (o.push) { sh('git', ['-C', repo, 'push']); console.log('catalog pushed') } else console.log('catalog committed locally (--no-push)')
  }
  fs.rmSync(tmp, { recursive: true, force: true })
}

if (require.main === module) main().catch(e => { console.error('publish failed: ' + e.message); process.exit(1) })
module.exports = { parseArgs }
