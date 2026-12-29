'use strict'
// Privacy / secret scan for the hmck repositories.
//
// Generic rules live here (no company names). Organisation specific strings go in a
// private deny-list that is never committed:
//   - env HMCK_PRIVACY_DENYLIST (newline separated, regular expressions, case-insensitive), or
//   - file %USERPROFILE%/.config/hmck/privacy-denylist.txt
// CI reads the same list from the PRIVACY_DENYLIST secret.
//
// usage: node privacy-scan.cjs [repoDir ...] [--all | --diff <base>] [--history]
//   --all      scan every tracked text file (default)
//   --diff X   scan only lines added since X (e.g. origin/main) - used by the pre-push hook
//   --history  also scan every commit patch (slow; use after rewriting history)
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const TEXT = /\.(rs|go|js|jsx|ts|tsx|cts|mts|cjs|mjs|json|md|yml|yaml|toml|html|css|ps1|nsi|txt|svg)$/i
const SKIP = /(^|\/)(node_modules|generated|dist|release|target)\/|(^|\/)(package-lock\.json|Cargo\.lock|go\.sum)$|\.min\.|(^|\/)plugins\/(v2\/|index|beta)|\.privacy-allow$|(^|\/)[^/]*LICENSE[^/]*$/i

const ALLOWED_HOST = [
  /^localhost$/, /^127\.0\.0\.1$/, /\.localhost$/, /^0\.0\.0\.0$/,
  /(^|\.)example(\.(com|org|net))?$/, /\.invalid$/, /\.test$/,
  /^([a-z0-9-]+\.)*github\.com$/, /(^|\.)githubusercontent\.com$/, /^github\.io$/, /^gitlab\.com$/,
  /(^|\.)npmjs\.(org|com)$/, /^img\.shields\.io$/, /^www\.w3\.org$/, /^www\.apache\.org$/,
  /^creativecommons\.org$/, /^nodejs\.org$/, /^dl\.k8s\.io$/, /^git-scm\.com$/,
  /(^|\.)microsoft\.com$/, /^codemirror\.net$/, /^wails\.io$/, /^worktrunk\.dev$/,
  /^antigravity\.google$/, /^developers\.openai\.com$/, /(^|\.)claude\.(com|ai)$/,
  /^tauri\.app$/, /^vitejs\.dev$/, /^react\.dev$/, /^docs\.rs$/, /^crates\.io$/
]

const RULES = [
  { id: 'secret', re: /(ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|glpat-[A-Za-z0-9_\-]{16,}|npm_[A-Za-z0-9]{36}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/, message: 'looks like a credential' },
  { id: 'user-path', re: /(?:[A-Za-z]:\\+Users\\+|\/Users\/|\/home\/)([A-Za-z0-9._\-]+)/g, check: m => !/^(user|username|name|you|your-?name|public|default|runner|runneradmin|me|test|demo|<.*>|%.*%|\$.*)$/i.test(m[1]) && !/^\{/.test(m[1]), message: 'personal home-directory path' },
  { id: 'email', re: /[A-Za-z0-9._%+\-]+@([A-Za-z0-9.\-]+\.[A-Za-z]{2,})/g, check: m => !/(example\.|\.invalid|\.test$|noreply\.github\.com|users\.noreply|^(github|gitlab)\.com$)/i.test(m[1]), message: 'real-looking e-mail address' }
]

function loadDenylist() {
  const lines = []
  if (process.env.HMCK_PRIVACY_DENYLIST) lines.push(...process.env.HMCK_PRIVACY_DENYLIST.split(/\r?\n/))
  const file = path.join(os.homedir(), '.config', 'hmck', 'privacy-denylist.txt')
  if (fs.existsSync(file)) lines.push(...fs.readFileSync(file, 'utf8').split(/\r?\n/))
  return lines.map(s => s.trim()).filter(s => s && !s.startsWith('#')).map(s => new RegExp(s, 'i'))
}

// .privacy-allow: one entry per line, "host" or "text:<substring>" (fixtures with fake secrets).
function repoAllow(repo) {
  const file = path.join(repo, '.privacy-allow')
  const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/).map(s => s.trim()).filter(s => s && !s.startsWith('#')) : []
  return {
    allow: lines.filter(s => !s.startsWith('text:')),
    allowText: lines.filter(s => s.startsWith('text:')).map(s => s.slice(5))
  }
}

function scanText(text, name, ctx) {
  const findings = []
  const lines = text.split(/\r?\n/)
  lines.forEach((line, i) => {
    if (line.length > 4000) return
    const hit = (rule, snippet) => !ctx.allowText.some(a => snippet.includes(a)) && findings.push({ file: name, line: i + 1, rule, snippet: snippet.slice(0, 80) })
    for (const rule of RULES) {
      const re = new RegExp(rule.re.source, rule.re.flags.includes('g') ? rule.re.flags : rule.re.flags + 'g')
      for (const m of line.matchAll(re)) {
        if (!rule.check || rule.check(m)) hit(rule.id, m[0])
      }
    }
    for (const m of line.matchAll(/https?:\/\/([A-Za-z0-9.\-]+)/g)) {
      const host = m[1].toLowerCase().replace(/\.$/, '')
      if (!host.includes('.') && host !== 'localhost') continue
      if (ALLOWED_HOST.some(r => r.test(host)) || ctx.allow.includes(host)) continue
      hit('host', m[0])
    }
    // Match only a reviewed, complete integrity entry in the repository's
    // allow file. Other digests and all credential rules remain in scope.
    const reviewedDigest = /(^|\/)pnpm-lock\.yaml$/.test(name)
      && /^    resolution: \{integrity: sha512-[A-Za-z0-9+/]{86}==\}$/.test(line)
      && ctx.allowText.includes(line.trim())
    if (!reviewedDigest) for (const re of ctx.deny) if (re.test(line)) hit('denylist', '(matches private deny-list)')
  })
  return findings
}

const git = (repo, args, opts = {}) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 1 << 28, ...opts })

function scanRepo(repo, options = {}) {
  const ctx = { deny: options.deny ?? loadDenylist(), ...repoAllow(repo) }
  const findings = []
  if (options.diff) {
    const patch = git(repo, ['diff', '--unified=0', '--no-color', options.diff + '...HEAD'])
    let file = ''
    let line = 0
    for (const raw of patch.split(/\r?\n/)) {
      const f = /^\+\+\+ b\/(.+)$/.exec(raw)
      if (f) { file = f[1]; continue }
      const h = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(raw)
      if (h) { line = Number(h[1]); continue }
      if (raw.startsWith('+') && !raw.startsWith('+++')) {
        if (TEXT.test(file) && !SKIP.test(file)) {
          for (const x of scanText(raw.slice(1), file, ctx)) findings.push({ ...x, line })
        }
        line++
      }
    }
    return findings
  }
  for (const file of git(repo, ['ls-files']).split(/\r?\n/).filter(Boolean)) {
    if (!TEXT.test(file) || SKIP.test(file)) continue
    const full = path.join(repo, file)
    if (!fs.existsSync(full) || fs.statSync(full).size > 600 * 1024) continue
    findings.push(...scanText(fs.readFileSync(full, 'utf8'), file, ctx))
  }
  if (options.history) {
    const patch = git(repo, ['log', '-p', '--all', '--no-color', '--unified=0', '--format=commit %H'])
    let commit = ''
    for (const raw of patch.split(/\r?\n/)) {
      const c = /^commit ([0-9a-f]{40})/.exec(raw)
      if (c) { commit = c[1]; continue }
      if (raw.startsWith('+') && !raw.startsWith('+++')) {
        for (const x of scanText(raw.slice(1), 'history@' + commit.slice(0, 8), ctx)) findings.push(x)
      }
    }
  }
  return findings
}

module.exports = { scanText, scanRepo, loadDenylist }

if (require.main === module) {
  const args = process.argv.slice(2)
  const repos = []
  const options = {}
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--diff') options.diff = args[++i]
    else if (args[i] === '--history') options.history = true
    else if (args[i] === '--all') options.diff = undefined
    else repos.push(path.resolve(args[i]))
  }
  if (!repos.length) repos.push(process.cwd())
  const deny = loadDenylist()
  if (!deny.length) console.warn('privacy-scan: no private deny-list configured (set HMCK_PRIVACY_DENYLIST or ~/.config/hmck/privacy-denylist.txt)')
  let total = 0
  for (const repo of repos) {
    const findings = scanRepo(repo, { ...options, deny })
    for (const f of findings) console.log(`${path.basename(repo)}: ${f.file}:${f.line} [${f.rule}] ${f.snippet}`)
    total += findings.length
  }
  console.log(total ? `privacy-scan: ${total} finding(s)` : 'privacy-scan: clean')
  process.exit(total ? 1 : 0)
}
