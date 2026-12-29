const test = require('node:test')
const assert = require('node:assert/strict')
const fixture = require('../contracts/fixtures/token-v2.json')
const { validate } = require('../dist/manifest-v2.cjs')
test('shared credential plugin fixture', () => {
  const has = file => file === fixture.id + '.exe'
  validate(fixture, has)
  validate({ ...fixture, minDeskVersion: '2.3.0' }, has)
  for (const minDeskVersion of ['^2.3', '2.3', '02.3.0', true, null]) {
    assert.throws(() => validate({ ...fixture, minDeskVersion }, has), /minimum Desk version/)
  }
  assert.throws(() => validate({ ...fixture, protocol: 1 }, has))
  assert.throws(() => validate({ ...fixture, entries: { tui: { runtime: 'native', file: '../argo-token.exe' } } }, has))
})
