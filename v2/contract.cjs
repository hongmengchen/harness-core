'use strict'
// Plugin contract check: frontend calls <-> plugin.json methods <-> backend dispatch.
//
// Why: most v2 regressions were "three places disagree" bugs (a method missing from
// plugin.json, a backend arm that silently returns `true`, a form that the HD iframe
// sandbox swallows). This check turns them into CI failures.
//
// Findings are keyed (`kind:name`). Findings listed in contract-baseline.json are known
// debt: they are reported as warnings and do not fail. Anything new fails.
const fs = require('node:fs')
const path = require('node:path')

const SKIP_DIRS = new Set(['node_modules', 'target', 'dist', 'out', 'generated', '.git', 'release', 'gen'])
const read = file => fs.readFileSync(file, 'utf8')

function walk(dir, exts, out = []) {
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(path.join(dir, entry.name), exts, out)
    } else if (exts.includes(path.extname(entry.name))) out.push(path.join(dir, entry.name))
  }
  return out
}

const NAME = '[A-Za-z0-9_.\\-]+'

function frontendCalls(repo) {
  const files = [
    ...walk(path.join(repo, 'src'), ['.js', '.jsx', '.ts', '.tsx', '.mjs']),
    ...walk(path.join(repo, 'v2', 'ui'), ['.js', '.jsx', '.ts', '.tsx', '.mjs', '.html'])
  ]
  const calls = new Map()
  const re = new RegExp(`(?:desk\\.)?\\binvoke\\(\\s*['"\`](${NAME})['"\`]`, 'g')
  for (const file of files) {
    for (const m of read(file).matchAll(re)) {
      if (!calls.has(m[1])) calls.set(m[1], path.relative(repo, file))
    }
  }
  return { calls, files }
}

// Rust arms look like  "a" | "b" =>   ;  Go cases look like  case "a", "b":
function backendMethods(repo) {
  const methods = new Set()
  const stubs = []
  const armRe = new RegExp(`^\\s*((?:"${NAME}"\\s*\\|\\s*)*"${NAME}")\\s*(?:if\\s[^=]*)?=>(.*)$`)
  const stubBody = /^\s*Ok\(\s*(?:json!\(\s*(?:true|false|null|\[\]|\{[^{}]*\})\s*\)|Value::Null)\s*\)\s*,?\s*(?:\/\/.*)?$/
  const rustFiles = walk(path.join(repo, 'native', 'src'), ['.rs'])
  for (const src of ['src', 'crates/gc-cli/src']) {
    const service = path.join(repo, src, 'hd_service.rs')
    if (fs.existsSync(service)) rustFiles.push(service)
  }
  for (const file of rustFiles) {
    const lines = read(file).split(/\r?\n/)
    lines.forEach((line, i) => {
      const m = armRe.exec(line)
      if (!m) return
      const names = [...m[1].matchAll(/"([^"]+)"/g)].map(x => x[1])
      names.forEach(n => methods.add(n))
      if (stubBody.test(m[2]) && !/stub:/.test(line) && !/stub:/.test(lines[i - 1] || '')) {
        for (const n of names) stubs.push({ name: n, where: `${path.relative(repo, file)}:${i + 1}` })
      }
    })
  }
  const goFiles = walk(repo, ['.go']).filter(f => /(?:hd_service|worker)\.go$/.test(f))
  for (const file of goFiles) {
    for (const m of read(file).matchAll(/^\s*case\s+((?:"[^"]+"\s*,\s*)*"[^"]+")\s*:/gm)) {
      for (const n of m[1].matchAll(/"([^"]+)"/g)) methods.add(n[1])
    }
  }
  for (const file of goFiles) {
    for (const m of read(file).matchAll(/\b\w+\.Method\s*==\s*"([\w.-]+)"/g)) methods.add(m[1])
  }
  // CopyText is handled by the native host before the worker sees the request.
  const manifest = path.join(repo, 'v2', 'plugin.json')
  if (fs.existsSync(manifest) && JSON.parse(read(manifest)).permissions?.includes('copy')) methods.add('CopyText')
  return { methods, stubs, hasBackend: rustFiles.length + goFiles.length > 0 }
}

// The HD plugin iframe has no allow-forms: a <form> submit is silently dropped.
function sandboxViolations(repo, files) {
  const out = []
  for (const file of files) {
    const text = read(file)
    if (/type\s*=\s*['"{`]*submit/i.test(text) || /<form[\s>]/.test(text) || /onSubmit\s*=/.test(text)) {
      out.push(path.relative(repo, file))
    }
  }
  return out
}

function checkRepo(root, id, baseline = {}) {
  const repo = path.join(root, id)
  const manifestFile = path.join(repo, 'v2', 'plugin.json')
  const result = { id, errors: [], warnings: [], stale: [], info: {} }
  if (!fs.existsSync(manifestFile)) {
    result.errors.push({ key: 'manifest:missing', message: `${id}: v2/plugin.json not found` })
    return result
  }
  const manifest = JSON.parse(read(manifestFile))
  const declared = new Set(manifest.methods || [])
  const serial = manifest.contributes?.serial
  const { calls, files } = frontendCalls(repo)
  const backend = backendMethods(repo)
  const findings = []
  const add = (key, message) => findings.push({ key, message })

  for (const [name, file] of calls) {
    if (!declared.has(name)) add(`unregistered:${name}`, `frontend calls "${name}" (${file}) but plugin.json "methods" does not list it - HD will reject the call`)
    else if (backend.hasBackend && !backend.methods.has(name)) add(`unimplemented:${name}`, `frontend calls "${name}" (${file}) but the backend has no handler`)
  }
  if (Array.isArray(serial)) {
    for (const name of serial) {
      if (!declared.has(name)) add(`serial-unregistered:${name}`, `contributes.serial lists "${name}" which is not in "methods"`)
    }
  }
  if (backend.hasBackend) {
    for (const name of declared) {
      if (!backend.methods.has(name)) add(`declared-unimplemented:${name}`, `plugin.json declares "${name}" but the backend has no handler`)
    }
    for (const stub of backend.stubs) {
      add(`stub:${stub.name}`, `"${stub.name}" returns a constant (${stub.where}); implement it or mark the arm with a "// stub:" comment`)
    }
  }
  for (const file of sandboxViolations(repo, files)) {
    add(`sandbox-form:${file.replace(/\\/g, '/')}`, `${file} uses <form>/submit; the HD iframe sandbox has no allow-forms, use type="button" + onClick`)
  }

  const known = new Set(baseline[id] || [])
  const seen = new Set()
  for (const f of findings) {
    seen.add(f.key)
    ;(known.has(f.key) ? result.warnings : result.errors).push(f)
  }
  for (const key of known) if (!seen.has(key)) result.stale.push(key)
  result.info = { frontend: calls.size, declared: declared.size, backend: backend.methods.size, stubs: backend.stubs.length }
  return result
}

module.exports = { checkRepo, frontendCalls, backendMethods }
