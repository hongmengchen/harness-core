'use strict'

// HMCK_CANDIDATE must point to the trusted output of the official build.
// Matching a sidecar is an integrity check, not permission to execute arbitrary ZIPs.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const net = require('node:net')
const { createHash } = require('node:crypto')
const { once } = require('node:events')
const { spawn, spawnSync } = require('node:child_process')
const { createInterface } = require('node:readline')
const { setTimeout: delay } = require('node:timers/promises')
const Zip = require('adm-zip')
const { unpack, validate, validPath } = require('./pack.cjs')

const desktop = {
  'git-branch-manager': ['git', 'filesystem', 'dialogs', 'external', 'trash', 'copy'],
  'harness-sessions': ['history', 'dialogs', 'git', 'copy', 'external'],
  'skill-stats': ['history', 'filesystem', 'copy']
}
const tokens = ['argo-token', 'kube-token', 'npm-token']
const sha256 = data => createHash('sha256').update(data).digest('hex')
const native = file => ({ runtime: 'native', file })
const node = file => ({ runtime: 'node', file })
const readJSON = file => JSON.parse(fs.readFileSync(file, 'utf8'))
const mkdir = dir => { fs.mkdirSync(dir, { recursive: true }); return dir }

function isolated(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hd2-test-'))
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 }))
  const home = mkdir(path.join(base, '测试 user'))
  const gitPath = spawnSync('where.exe', ['git'], { encoding: 'utf8' }).stdout.trim().split(/\r?\n/)[0]
  const env = {
    HOME: home, USERPROFILE: home, APPDATA: mkdir(path.join(home, 'roaming')),
    LOCALAPPDATA: mkdir(path.join(home, 'local')), XDG_CONFIG_HOME: mkdir(path.join(home, '.config')),
    XDG_CACHE_HOME: mkdir(path.join(home, '.cache')), HMCK_V2_ROOT: mkdir(path.join(home, 'hd2')),
    CODEX_HOME: mkdir(path.join(home, '.codex')), CLAUDE_CONFIG_DIR: mkdir(path.join(home, '.claude')),
    KUBECONFIG: path.join(home, '.kube', 'config'), NPM_CONFIG_USERCONFIG: path.join(home, '.npmrc'),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'), GIT_TERMINAL_PROMPT: '0',
    HMCK_DISABLE_STATS_INDEX: '1', PATH: gitPath ? path.dirname(gitPath) : mkdir(path.join(home, 'empty-bin')),
    TEMP: base, TMP: base, TMPDIR: base
  }
  for (const key of ['SystemRoot', 'WINDIR', 'SystemDrive']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  return { root: mkdir(path.join(base, 'plugin')), home, env }
}

function extract(id, root) {
  assert.ok(process.env.HMCK_CANDIDATE, 'Set HMCK_CANDIDATE to the official candidate directory')
  const dir = path.resolve(process.env.HMCK_CANDIDATE)
  const info = readJSON(path.join(dir, id + '.json'))
  const bytes = fs.readFileSync(path.join(dir, id + '-plugin.zip'))
  assert.equal(info.id, id)
  assert.equal(info.protocol, 2)
  assert.equal(info.platform, 'win32-x64')
  assert.equal(info.sha256, sha256(bytes))
  const m = unpack(bytes, info, root)
  assert.deepEqual(readJSON(path.join(root, 'plugin.json')), m)
  assert.equal(m.name, info.name)
  assert.equal(m.version, info.version)
  assert.deepEqual(m.permissions, info.permissions)
  assert.deepEqual([...m.permissions].sort(), [...(desktop[id] || [])].sort())
  assert.deepEqual(m.platforms, [info.platform])
  assert.equal(m.engines.harnessDesk, '^2.0.0')
  assert.ok(m.contributes.label)
  assert.ok(m.methods.every(method => method && !method.startsWith('$')))
  assert.ok(fs.statSync(path.join(root, 'LICENSE')).isFile())
  for (const entry of Object.values(m.entries)) {
    const file = path.join(root, typeof entry === 'string' ? entry : entry.file)
    assert.ok(fs.lstatSync(file).isFile() && fs.statSync(file).size > 0)
  }
  if (tokens.includes(id)) {
    if (m.entries.gui) {
      assert.deepEqual(m.entries, {
        gui: 'ui/index.html',
        service: { ...native(id + '.exe'), args: ['hd-service'] },
        cli: native(id + '.exe'),
        tui: native(id + '.exe')
      })
      assert.ok(m.methods.length > 0)
      assert.match(fs.readFileSync(path.join(root, m.entries.gui), 'utf8'), /src="\.\/bridge-v2\.js"/)
      assert.ok(fs.statSync(path.join(root, 'ui', 'bridge-v2.js')).size > 0)
      const html = fs.readFileSync(path.join(root, m.entries.gui), 'utf8')
      const scripts = ['bridge-v2.js', 'credential-ui.js', 'app.js'].map(name => html.indexOf('src="./' + name + '"'))
      assert.ok(scripts[0] >= 0 && scripts[0] < scripts[1] && scripts[1] < scripts[2])
      assert.ok(fs.statSync(path.join(root, 'ui', 'credential-ui.js')).size > 0)
    } else {
      assert.deepEqual(m.entries, { cli: native(id + '.exe'), tui: native(id + '.exe') })
      assert.deepEqual(m.methods, [])
    }
    assert.equal(m.contributes.background, true)
  } else {
    const nativeRust = id === 'git-branch-manager' || id === 'harness-sessions'
    assert.deepEqual(m.entries, {
      gui: 'ui/index.html',
      cli: nativeRust ? native(id + '.exe') : node('cli.cjs'),
      tui: nativeRust ? native(id + '.exe') : { ...node('cli.cjs'), args: ['tui'] },
      service: nativeRust ? native(id + '.exe') : native('stats-worker.exe')
    })
    assert.match(fs.readFileSync(path.join(root, m.entries.gui), 'utf8'), /src="\.\/bridge-v2\.js"/)
    assert.ok(fs.statSync(path.join(root, 'ui', 'bridge-v2.js')).size > 0)
  }
  return m
}

async function within(promise, ms, operation) {
  let timer
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error(operation + ' timed out')), ms)
    })])
  } finally { clearTimeout(timer) }
}

// One outstanding request per peer. Ignore broadcasts, never handle desktop actions.
function connect({ root, env }, m) {
  const entry = m.entries.service
  const file = path.join(root, entry.file)
  const isNode = entry.runtime === 'node'
  const child = spawn(isNode ? process.execPath : file, isNode ? [file] : [], {
    cwd: root, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']
  })
  child.stderr.resume()
  child.stdin.on('error', () => {}) // EOF or startup failures are reported by close.
  const exit = once(child, 'close')
  // Observe startup errors immediately, even if stdout closes before the first request.
  exit.catch(() => {})
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]()
  let sequence = 0
  async function exchange(method, args, protocol) {
    const id = String(++sequence)
    child.stdin.write(JSON.stringify({ protocol, id, method, args }) + '\n')
    while (true) {
      const line = await lines.next()
      assert.ok(!line.done, m.id + ' closed before ' + method)
      const msg = JSON.parse(line.value)
      assert.equal(msg.action, undefined, 'unexpected desktop action')
      if (msg.event) continue
      assert.equal(msg.id, id)
      return msg
    }
  }
  const request = (method, args = [], protocol = 2) =>
    within(exchange(method, args, protocol), 20000, m.id + ' ' + method)
  let shutdown
  return {
    request,
    async call(method, ...args) {
      assert.ok(method.startsWith('$') || m.methods.includes(method), 'method not in package manifest')
      const reply = await request(method, args)
      assert.ok(!reply.error, m.id + ' rejected ' + method)
      assert.ok(Object.hasOwn(reply, 'value'), m.id + ' missing response value')
      return reply.value
    },
    stop() {
      return shutdown ??= (async () => {
        child.stdin.end()
        try {
          const [code, signal] = await within(exit, 6000, m.id + ' EOF')
          assert.deepEqual([code, signal], [0, null])
        } finally {
          if (child.exitCode === null && !child.signalCode) child.kill()
        }
      })()
    }
  }
}

async function assertWorkerGone(dir) {
  // The worker's last-client grace period is 350 ms. Do not keep it alive by polling.
  const endpoint = fs.readFileSync(path.join(dir, 'runtime', 'endpoint'), 'utf8')
  assert.match(endpoint, /^[a-f0-9-]{36}$/)
  const pipe = '\\\\.\\pipe\\hmck-' + endpoint
  await delay(1100)
  const socket = net.createConnection(pipe)
  try {
    await assert.rejects(within(once(socket, 'connect'), 3000, 'local pipe close'), { code: 'ENOENT' })
  } finally { socket.destroy() }
}

// Simulate the Codex tables consumed by the read-only activity query. Include
// an obsolete turn and an archived thread to catch a successful but wrong query.
function seedSessions(home) {
  const { DatabaseSync } = require('node:sqlite')
  const now = Math.floor(Date.now() / 1000) - 5
  const state = new DatabaseSync(path.join(home, 'state_5.sqlite'))
  try {
    state.exec("CREATE TABLE threads(id TEXT, archived INTEGER, attached_thread_parent_id TEXT, source TEXT)")
    state.exec("INSERT INTO threads VALUES ('fixture-a',0,NULL,'cli'),('fixture-b',1,NULL,'cli')")
  } finally { state.close() }
  const history = new DatabaseSync(path.join(home, 'thread_history_1.sqlite'))
  try {
    history.exec('CREATE TABLE thread_turns(thread_id TEXT, turn_id TEXT, completed_at INTEGER, status TEXT, rollout_ordinal INTEGER)')
    const add = history.prepare('INSERT INTO thread_turns VALUES (?,?,?,?,?)')
    add.run('fixture-a', 'old', now - 5, 'failed', 1)
    add.run('fixture-a', 'latest', now, 'completed', 2)
    add.run('fixture-b', 'hidden', now, 'interrupted', 1)
  } finally { history.close() }
}

async function checkNodeService(box, m, first) {
  const dir = path.join(box.env.HMCK_V2_ROOT, m.id)
  const settings = path.join(dir, 'settings.json')
  const snapshot = fs.readFileSync(settings)
  const read = async peer => {
    if (m.id === 'git-branch-manager') {
      const initial = await peer.call('initial', 'terminal') // no scheduler
      assert.deepEqual(initial.config.repos, JSON.parse(snapshot).repos)
      assert.deepEqual(initial.state.jobs, {})
    } else {
      assert.equal(await peer.call('mode'), false)
      assert.equal(await peer.call('list-view'), 'recent')
      const signals = await peer.call('session.signals', Date.now() - 60000)
      assert.equal(signals.length, 1)
      assert.equal(signals[0].id, 'fixture-a')
      assert.equal(signals[0].turnId, 'latest')
      assert.equal(signals[0].live, 'done')
    }
  }
  await read(first)
  assert.ok((await first.request('$hello', [], 1)).error, 'v1 request accepted')
  const second = connect(box, m)
  try {
    assert.deepEqual(await second.call('$hello'), { id: m.id, protocol: 2 })
    const shared = await first.call('$status')
    assert.equal(shared.protocol, 2)
    assert.equal(shared.clients, 2)
    await first.stop()
    await delay(500)
    assert.equal((await second.call('$status')).clients, 1)
    await read(second)
  } finally { await second.stop() }
  await assertWorkerGone(dir)
  assert.deepEqual(fs.readFileSync(settings), snapshot)
}

async function checkNativeService(box, m, first) {
  const dir = path.join(box.env.HMCK_V2_ROOT, m.id)
  const settings = path.join(dir, 'settings.json')
  const snapshot = fs.readFileSync(settings)
  if (m.id === 'git-branch-manager') {
    const initial = await first.call('initial', 'terminal')
    assert.deepEqual(initial.config.repos, JSON.parse(snapshot).repos)
    const inspected = await first.call('inspect', JSON.parse(snapshot).repos[0].path)
    assert.equal(path.basename(inspected.root), 'fixture')
    assert.ok(inspected.branches.includes('fixture'))
    assert.deepEqual(await first.call('terminal-query', JSON.parse(snapshot).repos[0].path, 'changes'), [])
  } else {
    const listed = await first.call('harness-list', 'active')
    const codex = listed.providers.find(provider => provider.id === 'codex')
    assert.equal(codex.status, 'ready')
    assert.equal(codex.sessions[0].id, 'fixture-a')
    const read = await first.call('harness-read', 'codex', 'fixture-a', null, false, 'latest')
    assert.equal(read.messages.at(-1).role, 'assistant')
    assert.ok(read.messages.at(-1).blocks[0].text.includes('native'))
  }
  assert.deepEqual(fs.readFileSync(settings), snapshot)
  assert.equal((await first.request('$hello', [], 1)).error !== undefined, true)
}

for (const id of [...Object.keys(desktop), ...tokens]) {
  test('official candidate / ' + id, { timeout: 75000 }, async t => {
    assert.equal(process.platform + '-' + process.arch, 'win32-x64')
    const box = isolated(t)
    const m = extract(id, box.root)
    if (tokens.includes(id)) {
      for (const flag of ['--plugin-manifest','--hd-manifest-v2']) {
        const output=spawnSync(path.join(box.root,m.entries.cli.file),[flag],{env:box.env,cwd:box.root,windowsHide:true,encoding:'utf8',timeout:5000})
        assert.equal(output.status,0)
        const doc=JSON.parse(output.stdout)
        assert.equal(doc.id,id)
        assert.equal(doc.version,m.version)
        if(flag==='--hd-manifest-v2')assert.deepEqual(doc,m)
        else assert.equal(doc.engines.harnessTerminal,1)
      }
      const before = fs.readdirSync(box.home, { recursive: true })
      const result = spawnSync(path.join(box.root, m.entries.cli.file), ['--hd-check-v2'], {
        cwd: box.root, env: box.env, windowsHide: true, encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'], timeout: 8000, maxBuffer: 4096
      })
      assert.ifError(result.error)
      assert.equal(result.status, 0)
      assert.equal(result.stderr.length, 0)
      assert.ok(/^[^\r\n]+\r?\n?$/.test(result.stdout))
      const msg = JSON.parse(result.stdout)
      assert.deepEqual(Object.keys(msg).sort(), ['message', 'protocol', 'status'])
      assert.equal(msg.protocol, 2)
      assert.equal(msg.status, 'unknown')
      assert.equal(msg.message, '暂时无法确认凭据状态')
      assert.deepEqual(fs.readdirSync(box.home, { recursive: true }), before)
      return
    }
    if (m.id === 'git-branch-manager' || m.id === 'harness-sessions') {
      const dir = mkdir(path.join(box.env.HMCK_V2_ROOT, id))
      if (id === 'harness-sessions') {
        const file = path.join(box.env.CODEX_HOME, 'sessions', '2026', '01', '03', 'rollout-test.jsonl')
        mkdir(path.dirname(file))
        fs.writeFileSync(file, [
          { type: 'session_meta', payload: { id: 'fixture-a', cwd: box.home } },
          { type: 'response_item', payload: { type: 'userMessage', content: [{ text: 'native test' }] } },
          { type: 'response_item', payload: { type: 'agentMessage', phase: 'final_answer', text: 'native result' } }
        ].map(row => JSON.stringify(row)).join('\n') + '\n')
      }
      const settings = id === 'git-branch-manager'
        ? { repos: [{ path: mkdir(path.join(box.home, 'fixture')), branch: 'fixture', minutes: 15, enabled: false, cleanupEnabled: false, logoPath: null }] }
        : { finalOnly: false, listView: 'recent' }
      fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(settings))
      if (id === 'git-branch-manager') {
        const fixtureRepo = path.join(box.home, 'fixture')
        spawnSync('git', ['-C', fixtureRepo, 'init', '-b', 'fixture'], { env: box.env, windowsHide: true })
        fs.writeFileSync(path.join(fixtureRepo, 'README.md'), 'fixture')
        spawnSync('git', ['-C', fixtureRepo, 'add', 'README.md'], { env: box.env, windowsHide: true })
        spawnSync('git', ['-C', fixtureRepo, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-m', 'fixture'], { env: box.env, windowsHide: true })
      }
    }
    const first = connect(box, m)
    try {
      assert.deepEqual(await first.call('$hello'), { protocol: 2, id })
      assert.ok((await first.request('fixture.unlisted')).error, 'unlisted method accepted')
      if (id === 'skill-stats') {
        const settings = await first.call('LoadSettings', '', '')
        assert.equal(typeof settings.Codex, 'string')
        const filter = { Project: path.join(box.home, 'empty'), Agent: 'Codex' }
        const stats = await first.call('GetStats', filter)
        assert.deepEqual(stats.Ranks, [])
        assert.deepEqual(await first.call('GetHistory', filter, 'fixture-skill'), [])
        const project=mkdir(path.join(box.home,'demo'))
        const folder=mkdir(path.join(box.env.CODEX_HOME,'sessions'))
        const use={type:'response_item',timestamp:'2026-01-03T10:00:00Z',payload:{
          type:'message',role:'user',content:[{text:'<skill>\n<name>review</name>\n<path>/skills/review/SKILL.md</path>\n</skill>'}]
        }}
        const records=[{type:'session_meta',payload:{id:'a',cwd:project}},
          {type:'event_msg',payload:{type:'task_started',turn_id:'1'}},use,use]
        fs.writeFileSync(path.join(folder,'rollout-test.jsonl'),records.map(r=>JSON.stringify(r)).join('\n')+'\n')
        await first.call('Scan',settings.Codex||'',settings.Claude||'',settings.Antigravity||'')
        const query={Project:project,Agent:'Codex',Start:'',End:''}
        const rank=await first.call('GetStats',query)
        const history=await first.call('GetHistory',query,'review')
        assert.equal(history.length,1,'one turn must produce exactly one event')
        function cli(...cmd) {
          const r=spawnSync(process.execPath,[path.join(box.root,m.entries.cli.file),...cmd,'--project',project,'--agent','codex','--json'],{cwd:box.root,env:box.env,windowsHide:true,timeout:20000,encoding:'utf8'})
          assert.equal(r.status,0,r.stderr)
          return JSON.parse(r.stdout)
        }
        assert.deepEqual(cli('rank').Ranks,rank.Ranks)
        assert.deepEqual(cli('history','--skill','review'),history)
        if(process.env.HD_VERIFY_UI==='1')await require('./screens.cjs').check(box,first)
      } else if (m.entries.service.runtime === 'node') {
        await checkNodeService(box, m, first)
      } else {
        await checkNativeService(box, m, first)
      }
    } finally { await first.stop() }
  })
}

const fixture = {
  id: 'fixture', name: 'Fixture', version: '1.0.0', protocol: 2,
  platforms: ['win32-x64'], engines: { harnessDesk: '^2.0.0' },
  entries: { cli: native('fixture.exe') }, methods: ['read'], permissions: []
}
function archive(edit = () => {}) {
  const zip = new Zip()
  zip.addFile('plugin.json', Buffer.from(JSON.stringify(fixture)))
  zip.addFile('fixture.exe', Buffer.from('inert test data'))
  edit(zip)
  const bytes = zip.toBuffer()
  return [bytes, { id: fixture.id, version: fixture.version, sha256: sha256(bytes) }]
}

test('reject tampered data or mismatched package identity', () => {
  const [bytes, info] = archive()
  assert.deepEqual(unpack(bytes, info), fixture)
  for (const patch of [{ id: 'different' }, { version: '9.0.0' }, { sha256: '0'.repeat(64) }]) {
    assert.throws(() => unpack(bytes, { ...info, ...patch }))
  }
})

test('reject ambiguous Windows paths and symbolic links before extracting', () => {
  for (const name of ['../x', 'a/../b', 'a//b', 'a/./b', '/root', 'C:/bad', 'a\\b',
    'a.exe:stream', 'a\0b', 'x./y', 'aux.js', 'COM1', 'dir /f', 'folder/LPT9.txt']) {
    assert.equal(validPath(name), false, name)
  }
  for (const change of [
    zip => zip.addFile('assets/CON.txt', Buffer.from('reserved name')),
    zip => zip.addFile('FIXTURE.exe', Buffer.from('duplicate')),
    zip => { zip.addFile('alias', Buffer.from('fixture.exe')).attr = (0xa1ff << 16) >>> 0 }
  ]) {
    const [bytes, info] = archive(change)
    assert.throws(() => unpack(bytes, info), /unsafe archive/)
  }
})

test('reject unsafe manifest, missing file, undeclared runtime and reserved methods', () => {
  for (const patch of [
    { protocol: 1 }, { id: '../fixture' }, { platforms: ['linux-x64'] }, { engines: {} },
    { methods: ['$hello'] }, { methods: ['$update'] }, { methods: ['read', 'read'] },
    { permissions: 'everything' }, { entries: {} }, { entries: { shell: native('fixture.exe') } },
    { entries: { cli: native('../escape.exe') } }, { entries: { cli: node('fixture.exe') } },
    { entries: { cli: { ...native('fixture.exe'), args: 'shell' } } },
    { entries: { gui: 'index.html' } }
  ]) assert.throws(() => validate({ ...fixture, ...patch }, () => true))
  const [bytes, info] = archive(zip => zip.deleteFile('fixture.exe'))
  assert.throws(() => unpack(bytes, info), /missing or unsafe entry/)
})
