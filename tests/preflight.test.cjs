const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { checkRepo } = require('../v2/contract.cjs')
const { scanText } = require('../v2/privacy-scan.cjs')

function fixture(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hmck-contract-'))
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(root, 'demo', name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, text)
  }
  return root
}
const manifest = methods => JSON.stringify({ id: 'demo', version: '1.0.0', methods, contributes: { serial: [] } })
const rust = arms => `match method {\n${arms}\n    _ => Err("x".into()),\n}`

test('passes when frontend, manifest and backend agree', () => {
  const root = fixture({
    'v2/plugin.json': manifest(['ping']),
    'src/api.js': "export const ping = () => window.desk.invoke('ping')",
    'native/src/main.rs': rust('    "ping" => self.ping(),')
  })
  const result = checkRepo(root, 'demo')
  assert.deepEqual(result.errors, [])
})

test('reports a method missing from plugin.json (hidden-sessions regression)', () => {
  const root = fixture({
    'v2/plugin.json': manifest(['ping']),
    'src/api.js': "window.desk.invoke('ping'); window.desk.invoke('hidden-sessions','hide')",
    'native/src/main.rs': rust('    "ping" => a(),\n    "hidden-sessions" => b(),')
  })
  const keys = checkRepo(root, 'demo').errors.map(e => e.key)
  assert.deepEqual(keys, ['unregistered:hidden-sessions'])
})

test('reports frontend calls without a backend handler', () => {
  const root = fixture({
    'v2/plugin.json': manifest(['ping', 'open-project']),
    'src/api.js': "window.desk.invoke('open-project')",
    'native/src/main.rs': rust('    "ping" => a(),')
  })
  const keys = checkRepo(root, 'demo').errors.map(e => e.key).sort()
  assert.deepEqual(keys, ['declared-unimplemented:open-project', 'unimplemented:open-project'])
})

test('flags constant-returning stub arms unless marked or baselined', () => {
  const files = {
    'v2/plugin.json': manifest(['copy', 'real']),
    'native/src/main.rs': rust('    "copy" => Ok(json!(true)),\n    "real" => do_it(),')
  }
  const root = fixture(files)
  assert.deepEqual(checkRepo(root, 'demo').errors.map(e => e.key), ['stub:copy'])
  assert.deepEqual(checkRepo(root, 'demo', { demo: ['stub:copy'] }).errors, [])
  const marked = fixture({ ...files, 'native/src/main.rs': rust('    // stub: no source yet\n    "copy" => Ok(json!(true)),\n    "real" => do_it(),') })
  assert.deepEqual(checkRepo(marked, 'demo').errors, [])
})

test('flags <form> submit buttons that the HD iframe sandbox swallows', () => {
  const root = fixture({
    'v2/plugin.json': manifest([]),
    'v2/ui/app.js': 'el.innerHTML = `<form><button type="submit">Save</button></form>`'
  })
  assert.deepEqual(checkRepo(root, 'demo').errors.map(e => e.key), ['sandbox-form:v2/ui/app.js'])
})

test('reports baseline entries that no longer occur as stale', () => {
  const root = fixture({ 'v2/plugin.json': manifest([]), 'native/src/main.rs': rust('') })
  assert.deepEqual(checkRepo(root, 'demo', { demo: ['stub:gone'] }).stale, ['stub:gone'])
})

test('privacy scan flags personal paths, unknown hosts, secrets and deny-list hits', () => {
  const ctx = { allow: [], allowText: [], deny: [/acme-corp/i] }
  const scan = text => scanText(text, 'f.md', ctx).map(f => f.rule)
  assert.deepEqual(scan('open C:\\Users\\jdoe\\work'), ['user-path'])
  assert.deepEqual(scan('open C:\\Users\\<name>\\work and %USERPROFILE%'), [])
  assert.deepEqual(scan('see https://vault.internal-corp.net/ui'), ['host'])
  assert.deepEqual(scan('see https://vault.example.com and https://github.com/a/b'), [])
  assert.deepEqual(scan('token=ghp_' + 'a'.repeat(36)), ['secret'])
  assert.deepEqual(scan('ping admin@internal-corp.net'), ['email'])
  assert.deepEqual(scan('namespace Acme-Corp-prod'), ['denylist'])
  assert.deepEqual(scanText('glpat-fake-fixture-value', 'f.go', { allow: [], allowText: ['glpat-fake-fixture-value'], deny: [] }), [])
})
