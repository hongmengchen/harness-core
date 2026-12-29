'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { scanText, scanRepo } = require('../v2/privacy-scan.cjs')

const deny = [/sentinel/i]
const ctx = { deny, allow: [], allowText: [] }

test('Only an explicitly reviewed exact pnpm integrity entry can exclude random matches', () => {
  const value = Buffer.alloc(64).toString('base64').replace(/^A{8}/, 'sentinel')
  const field = '    resolution: {integrity: sha512-' + value + '}'
  const file = 'project/pnpm-lock.yaml'
  const reviewed = { ...ctx, allowText: [field.trim()] }
  assert.equal(scanText(field, file, ctx)[0].rule, 'denylist')
  assert.deepEqual(scanText(field, file, reviewed), [])
  assert.equal(scanText(field, 'project/config.yaml', reviewed)[0].rule, 'denylist')
  for (const text of [
    field + ' # extra',
    field.replace('==', '='),
    field.replace('sentinelA', 'sentinelB'),
    '  name: sentinel',
  ]) {
    assert.equal(scanText(text, file, reviewed)[0].rule, 'denylist')
  }
  const fake = field.replace('sentinel', 'AK' + 'IA' + 'Q'.repeat(16)).replace(/A{12}==/, '==')
  assert.equal(scanText(fake, file, { ...ctx, allowText: [fake.trim()] })[0].rule, 'secret')
})

test('ESM and CommonJS TypeScript sources participate in privacy scans', (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'hd-scan-'))
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { windowsHide: true })
  git('init', '--quiet')
  for (const file of ['cli.mts', 'service.cts']) fs.writeFileSync(path.join(repo, file), '// sentinel\n')
  git('add', 'cli.mts', 'service.cts')
  assert.deepEqual(
    scanRepo(repo, { deny }).map((f) => f.file),
    ['cli.mts', 'service.cts'],
  )
})
