const test = require('node:test')
const assert = require('node:assert/strict')
const {activate} = require('../dist/lifetime.cjs')
test('disposing a fiber twice releases only its own resources once', async () => {
  const a = await activate(), b = await activate()
  const events = []
  a.own(async () => {await Promise.resolve(); events.push('a')})
  b.own(() => { events.push('b') })
  await Promise.all([a.dispose(),a.dispose()])
  assert.deepEqual(events,['a'])
  await b.dispose()
  assert.deepEqual(events,['a','b'])
})
