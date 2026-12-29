'use strict'
const assert = require('node:assert/strict')
const test = require('node:test')
const { buildSync } = require('esbuild')
const path = require('node:path')

function shared(name) {
  const built = buildSync({
    entryPoints: [path.join(__dirname, '../ui/' + name + '.ts')],
    target: 'node24',
    format: 'cjs',
    platform: 'node',
    write: false,
  })
  const module = { exports: {} }
  new Function('module', 'exports', 'require', built.outputFiles[0].text)(module, module.exports, require)
  return module.exports
}

test('reading order uses fresh content, removes deleted IDs, counts only moves and insertions', () => {
  const { readingOrder } = shared('reading')
  const id = (row) => row.id
  const rows = ['new', 'c', 'a', 'b'].map((id) => ({ id, content: 'changed' }))
  const held = readingOrder(rows, ['a', 'b', 'removed', 'c'], id)
  assert.deepEqual(held.rows, [rows[2], rows[3], rows[1]])
  assert.equal(held.pending, 2)
  assert.equal(readingOrder(rows, ['a', 'b'], id).pending, 2)
  assert.equal(readingOrder([], ['a'], id).pending, 0)
  const page = readingOrder(rows, ['c', 'a'], id, new Set(['b']))
  assert.deepEqual(page.rows.map(id), ['c', 'a', 'b'])
  assert.equal(page.pending, 1)
  assert.deepEqual(readingOrder(rows, undefined, id), { rows, pending: 0 })
})

test('reader coalesces concurrent requests, skips hidden ticks and keeps manual retry available', async (t) => {
  const document = new EventTarget()
  const window = new EventTarget()
  global.document = document
  global.window = window
  t.after(() => {
    delete global.document
    delete global.window
  })
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100 })
  const { watchRead } = shared('reads')
  let reads = 0,
    errors = 0,
    resolve,
    listener,
    removed = 0
  const values = []
  const options = {
    key: ['test', 'list', { project: 'one' }],
    interval: 5000,
    read: (...args) => {
      assert.equal(args.length, 0)
      if (++reads === 2) return Promise.reject(Error('retry'))
      return new Promise((done) => (resolve = done))
    },
    result: (v) => values.push(v),
    error: () => errors++,
    host: {
      on(event, fn) {
        assert.equal(event, 'visibility')
        listener = fn
        fn(false)
        return () => removed++
      },
    },
  }
  const reader = watchRead(options)
  t.mock.timers.tick(15000)
  assert.equal(reads, 0)
  listener(true)
  t.mock.timers.tick(0)
  assert.equal(reads, 1)
  const observer = watchRead({ ...options, host: {} })
  const pending = observer.refresh()
  t.mock.timers.tick(60000)
  assert.equal(reads, 1)
  resolve(1)
  await Promise.all([pending, reader.settled()])
  observer.stop()
  assert.deepEqual(values, [1, 1])
  document.hidden = true
  document.dispatchEvent(new Event('visibilitychange'))
  t.mock.timers.tick(60000)
  assert.equal(reads, 1)
  document.hidden = false
  document.dispatchEvent(new Event('visibilitychange'))
  window.dispatchEvent(new Event('focus'))
  t.mock.timers.tick(0)
  await reader.settled()
  assert.equal(reads, 2)
  assert.equal(errors, 1)
  reader.pause(true)
  t.mock.timers.tick(60000)
  assert.equal(reads, 2)
  const manual = reader.refresh()
  resolve(3)
  await manual
  assert.deepEqual(values, [1, 1, 3])
  reader.pause(false)
  t.mock.timers.tick(4000)
  assert.equal(reads, 3)
  t.mock.timers.tick(1000)
  assert.equal(reads, 4)
  reader.stop()
  resolve(4)
  await reader.settled()
  assert.equal(removed, 1)
  assert.deepEqual(values, [1, 1, 3])
})
