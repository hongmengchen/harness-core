'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const Ajv = require('ajv')
const { definitions } = require('../contracts/models.mts')
const { spec } = require('../contracts/openapi.mts')
const { validator } = require('../contracts/validate.mts')

const documents = new Map(Object.entries(definitions).map(([id, model]) => [id, spec(id, model)]))
test('every IPC schema compiles and each positional parameter has an unambiguous name', () => {
  const ajv = new Ajv({ strict: false, validateFormats: false })
  for (const [id, doc] of documents) {
    assert.equal(doc.openapi, '3.0.3')
    const names = new Set()
    for (const [path, { post }] of Object.entries(doc.paths)) {
      assert.ok(path.startsWith('/' + id + '/'))
      assert.ok(!names.has(post.operationId))
      names.add(post.operationId)
      const body = post.requestBody?.content['application/json'].schema
      assert.deepEqual(post['x-ipc-arguments'], Object.keys(body?.properties || {}))
      const output = post.responses[200].content['application/json'].schema
      for (const schema of [body, output].filter(Boolean)) {
        ajv.compile({ components: doc.components, ...schema })
      }
    }
  }
})
test('validation rejects wrong arguments, types and undeclared operations without reflecting values', () => {
  const call = validator(documents.get('harness-sessions'))
  const more = (...args) => call('harness-sessions', 'harness-more', args, { sessions: [], cursor: null })
  more('codex', null)
  more('codex', 10, 'term')
  assert.throws(() => more('codex', '10'), /cursor must be integer/)
  assert.throws(() => more('codex', 1, 'term', true), /Too many arguments/)
  assert.throws(() => call('harness-sessions', 'harness-overview', [], { checkedAt: 1 }), /providers/)
  assert.throws(() => call('harness-sessions', 'unlisted', [], null), /Unknown operation/)
  const check = validator(documents.get('argo-token'))
  assert.throws(
    () => check('argo-token', 'set', [{ server: 'example', token: { value: 'do-not-echo' } }], {}),
    (err) => !err.message.includes('do-not-echo') && err.message.includes('token must be string'),
  )
})
test('fixture results cover worker nulls and telemetry without transcripts', () => {
  const local = validator(documents.get('harness-local'))
  local('harness-local', 'list', [], { envs: [], summary: { envCount: 0, runningServices: 0, totalServices: 0 } })
  const sessions = validator(documents.get('harness-sessions'))
  sessions('harness-sessions', 'harness-overview', [], { checkedAt: 1, providers: [] })
  sessions('harness-sessions', 'harness-inspect', ['codex', 'a', false], {
    session: { provider: 'codex', id: 'a', title: 'demo', workspace: 'demo', archived: false, updatedAt: 1 },
    messages: [],
    process: null,
    live: 'idle',
    revision: null,
  })
  const git = validator(documents.get('git-branch-manager'))
  const repos = [{ path: 'demo', branch: 'main', minutes: 30, logoPath: null }]
  git('git-branch-manager', 'initial', [], {
    platform: 'windows',
    config: { repos },
    state: { repos, jobs: {}, history: [] },
  })
  git('git-branch-manager', 'choose', [], null)
})

test('contracts distinguish unavailable operations from confirmed native result types', () => {
  const post = (id, name) => documents.get(id).paths['/' + id + '/' + name].post
  const sessions = 'harness-sessions'
  const git = 'git-branch-manager'
  assert.equal(post(sessions, 'session.context')['x-native-restriction'], 'placeholder')
  assert.equal(post(sessions, 'harness-change')['x-native-restriction'], 'provider-managed')
  assert.equal(post(git, 'git.cleanup.roots')['x-native-restriction'], 'unimplemented')
  assert.equal(post(git, 'terminal-stop')['x-native-restriction'], 'panel-required')
  assert.equal(post(sessions, 'harness-list')['x-native-restriction'], undefined)
  for (const doc of documents.values()) {
    for (const { post: operation } of Object.values(doc.paths)) {
      if (operation['x-native-restriction']) continue
      assert.ok(
        Object.keys(operation.responses[200].content['application/json'].schema).length,
        operation.operationId,
      )
    }
  }
  const check = validator(documents.get(sessions))
  check(sessions, 'session.reminder', ['codex', 'demo'], null)
  check(sessions, 'session.reminder', ['codex', 'demo'], { count: 2 })
  assert.throws(() => check(sessions, 'session.reminder', ['codex', 'demo'], {}))
  check(sessions, 'session.announced', ['codex', 'demo', 'r1'], null)
  assert.throws(() => check(sessions, 'session.announced', ['codex', 'demo', 'r1'], true))
  const branch = validator(documents.get(git))
  branch(git, 'terminal-query', ['sample', 'changes'], [])
  assert.throws(() => branch(git, 'terminal-query', ['sample', 'unexpected'], []))
  assert.throws(() => branch(git, 'terminal-start', ['sample'], { status: 'success' }))
})
