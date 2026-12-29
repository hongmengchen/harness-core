// Execute the generated clients in isolation. No browser, native host or HTTP server.
import test from 'node:test'
import assert from 'node:assert/strict'
import { buildSync } from 'esbuild'
import { resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import { definitions } from '../contracts/models.mts'

const root = resolve(import.meta.dirname, '../..')
type Invoke = (method: string, ...args: unknown[]) => Promise<unknown>
function client(id: string) {
  const code = buildSync({
    entryPoints: [resolve(root, id, 'v2/api/index.ts')],
    bundle: true,
    platform: 'browser',
    format: 'cjs',
    write: false,
  }).outputFiles[0].text
  const replies: unknown[][] = []
  const module = { exports: {} as { invoke: Invoke } }
  runInNewContext(code, {
    module,
    Headers,
    window: {
      desk: {
        async invoke(method: string, ...args: unknown[]) {
          replies.push([method, ...args])
          return false
        },
      },
    },
    fetch() {
      throw Error('Desktop clients must not send HTTP requests')
    },
  })
  return { invoke: module.exports.invoke, replies }
}

for (const [id, service] of Object.entries(definitions)) {
  const methods = Object.entries(service.methods)
  if (!methods.length) continue
  test(id + ' forwards every operation in manifest order over the local bridge', async () => {
    const { invoke, replies } = client(id)
    for (const [name, [params]] of methods) {
      const args = Object.keys(params).map((_, i) => i)
      assert.equal(await invoke(name, ...args), false)
      assert.deepEqual(replies.shift(), [name, ...args])
    }
    assert.throws(() => invoke('toString'), /Invalid plugin method/)
    assert.throws(() => invoke('invalid'), /Invalid plugin method/)
    assert.deepEqual(replies, [])
  })
}

test('absent trailing args, middle nulls, false and zero retain their IPC semantics', async () => {
  const { invoke, replies } = client('harness-sessions')
  await invoke('harness-inspect', 'codex', 'demo')
  await invoke('harness-inspect', 'codex', 'demo', false)
  await invoke('harness-read', 'codex', 'demo', undefined, false, 'latest')
  await invoke('harness-more', 'codex', 0, '')
  await invoke('note-auto-sort')
  assert.deepEqual(replies, [
    ['harness-inspect', 'codex', 'demo'],
    ['harness-inspect', 'codex', 'demo', false],
    ['harness-read', 'codex', 'demo', null, false, 'latest'],
    ['harness-more', 'codex', 0, ''],
    ['note-auto-sort'],
  ])
})
