// Use compiled product pages, the packaged bridge and synthetic tool replies.
// A separate opt-in suite so no user's installed tools, browser or data are needed.
import { test, before, after, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, mkdir } from 'node:fs/promises'
import { join, resolve, extname, sep } from 'node:path'
import { chromium, type Browser, type Locator, type Page } from 'playwright-core'

const root = resolve(import.meta.dirname, '../..')
const count = 2000
const first = 'demo-0000'
const name = (i: number) => 'demo-' + String(i).padStart(4, '0')
const last = name(count - 1)
const project = 'demo'
const now = Date.now()
const list = <T,>(make: (i: number) => T) => Array.from({ length: count }, (_, i) => make(i))
const types: Record<string, string> = {
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
}
let browser: Browser
before(async () => {
  assert.ok(process.env.HD_TEST_CHROMIUM, 'Set HD_TEST_CHROMIUM to the headless Chromium executable')
  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.HD_TEST_CHROMIUM,
    args: ['--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-first-run'],
  })
})
after(async () => {
  await browser?.close()
})

const session = (i: number) => ({
  id: name(i),
  title: name(i),
  provider: 'codex',
  archived: false,
  workspace: project,
  updatedAt: now - i * 1000,
  live: 'idle',
  model: 'demo',
})
const state = {
  repos: [{ path: project, branch: 'main', minutes: 30, enabled: false }],
  jobs: {},
  history: [],
  tasks: [],
}
const recent = { sessions: list(session), cursor: null, indexed: true }
const time = new Date(now).toISOString()

function reply(method: string, args: unknown[], id: string) {
  if (id === 'harness-gc' && method === 'status') return { phase: 'idle', roots: [], older: '30d', worktreeOlder: '7d', minAge: '24h' }
  if (id === 'kube-token' && method === 'list') return { entries: [], errors: [], version: '2' }
  switch (method) {
    case 'LoadSettings':
      return {
        Codex: '',
        Claude: '',
        Antigravity: '',
        Projects: '',
        Repositories: '',
        Magpie: '',
        Theme: 'system',
      }
    case 'Scan':
      return { Sessions: count, Missing: [], Skipped: 0, Failed: 0 }
    case 'GetStats':
      return {
        Total: count,
        Days: 1,
        Ranks: list((i) => ({
          Skill: name(i),
          Count: count - i,
          Codex: count - i,
          Claude: 0,
          Antigravity: 0,
          Sessions: count - i,
          Last: time,
        })),
      }
    case 'GetHistory':
      return list((i) => ({
        Title: 'title-' + i,
        At: time,
        Agent: 'Codex',
        Project: project,
        SessionGroup: i + 1,
        Skill: args[1],
        Source: 'sample',
      }))
    case 'harness-list':
      return { providers: [{ id: 'codex', name: 'Codex', status: 'ready', ...recent, cursor: count }] }
    case 'harness-read':
      return { messages: [], cursor: null }
    case 'harness-recent':
      return recent
    case 'harness-overview':
      return { providers: [], checkedAt: now }
    case 'harness-inspect':
      return { session: session(Number(String(args[1]).slice(5)) || 0), live: 'idle', messages: [] }
    case 'harness-more':
      return { sessions: [], cursor: null }
    case 'list-view':
      return 'recent'
    case 'note-pin':
      return { enabled: false, pendingOnly: false, onePerNote: false }
    case 'note-auto-sort':
    case 'mode':
    case 'session-content-default':
      return false
    case 'notebook': {
      if (args[0] === 'list') return []
      return {
        body: (args[2] as { body?: string })?.body || '',
        revision: 'r1',
        noteId: 'demo',
        sessions: [args[1]],
      }
    }
    case 'changes':
    case 'hidden-sessions':
    case 'session.signals':
      return []
    case 'initial':
      return { config: { repos: state.repos }, state, platform: 'win32' }
    case 'inspect':
      return {
        root: project,
        branches: ['main'],
        currentBranch: 'main',
        defaultBranch: 'main',
        remoteBranches: [],
        syncUpstreams: {},
      }
    case 'branches':
      return {
        updatedAt: now,
        refreshing: false,
        data: {
          branches: list((i) => ({
            name: name(i),
            local: { ref: name(i), type: 'local', remote: '', comparison: { ahead: 1, behind: 1 } },
            remotes: [],
          })),
          base: 'main',
          baseExists: true,
          baseOptions: ['main'],
        },
      }
    case 'list':
      return { envs: [], summary: { envCount: 0, totalServices: 0, runningServices: 0 } }
    default:
      return {}
  }
}

type Call = { method: string; args: unknown[]; id?: string }
type Host = Window & {
  __TAURI__: object
  __TAURI_INTERNALS__: object
  fake: (input: Call) => Promise<unknown>
  visibility: (visible: boolean) => void
  signals: unknown[]
  emit: (event: string, value: unknown) => void
}
function initHost({ id, embedded }: { id: string; embedded: boolean }) {
  if (window !== top) return
  const host = window as unknown as Host
  const listeners = new Map<string, Set<(event: { payload: unknown }) => void>>()
  host.visibility = (visible) => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: !visible })
    document.dispatchEvent(new Event('visibilitychange'))
  }
  host.emit = (event, value) => {
    for (const cb of listeners.get('hd-plugin') || []) cb({ payload: { event, value } })
  }
  host.signals = []
  host.__TAURI_INTERNALS__ = {}
  host.__TAURI__ = {
    event: {
      async listen(name: string, cb: (event: { payload: unknown }) => void) {
        const group = listeners.get(name) ?? new Set()
        group.add(cb)
        listeners.set(name, group)
        return () => group.delete(cb)
      },
    },
    core: {
      convertFileSrc: (file: string) => 'https://asset.localhost/' + file,
      async invoke(command: string, input: Call) {
        if (command === 'hd_call' || command === 'tool_call') return host.fake(input)
        if (command === 'monitor_record') {
          host.signals.push(input)
          return
        }
        if (command === 'hd_catalog') return []
        if (command === 'hd_import_preview') return []
        if (command === 'hd_state' && embedded)
          return {
            home: '',
            settings: { theme: 'light', pet: false, autostart: false },
            plugins: [id, 'other'].map((tool) => ({
              id: tool,
              name: tool,
              gui: tool + '/ui/index.html',
              version: '2.0.0',
              enabled: true,
              builtin: true,
              contributes: { label: tool },
              permissions: [],
            })),
          }
        return null
      },
    },
  }
}
async function open(t: TestContext, id: string, embedded = false, clock = false) {
  const context = await browser.newContext({
    serviceWorkers: 'block',
    viewport: { width: 1260, height: 780 },
    locale: 'zh-CN',
  })
  const page = await context.newPage()
  page.setDefaultTimeout(5500)
  if (clock) await page.clock.install()
  const errors: string[] = []
  const calls: Call[] = []
  const handlers = new Map<string, () => unknown>()
  const pluginRoot = join(root, id, 'v2/out/package/ui')
  const deskRoot = join(root, 'harness-desk/v2-ui/dist')
  await page.exposeFunction('fake', async (input: Call) => {
    calls.push(input)
    return handlers.has(input.method) ? handlers.get(input.method)!() : reply(input.method, input.args, id)
  })
  page.on('pageerror', (e) => errors.push(e.message))
  await page.route('**/*', async (route) => {
    const { origin, pathname } = new URL(route.request().url())
    let base = embedded ? deskRoot : pluginRoot
    let part = decodeURIComponent(pathname.slice(1))
    if (origin === 'https://asset.localhost' && embedded) {
      if (part === 'other/ui/index.html') return route.fulfill({ contentType: 'text/html', body: '<p>other</p>' })
      if (!part.startsWith(id + '/ui/')) return route.abort()
      base = pluginRoot
      part = part.slice((id + '/ui/').length)
    } else if (origin !== 'https://tauri.localhost') return route.abort()
    const target = resolve(base, part)
    const contentType = types[extname(part)]
    if (!target.startsWith(base + sep) || !contentType) return route.abort()
    try {
      return await route.fulfill({ contentType, body: await readFile(target) })
    } catch {
      errors.push('Missing ' + part)
      return route.abort()
    }
  })
  t.after(async () => {
    if (('passed' in t && t.passed === false) || errors.length) {
      t.diagnostic(
        'calls ' +
          calls
            .map((c) => c.method)
            .slice(-24)
            .join(','),
      )
      t.diagnostic(
        await page
          .locator('body')
          .innerText()
          .then((s) => s.slice(0, 220))
          .catch(() => 'closed'),
      )
    }
    await context.close()
    assert.deepEqual(errors, [])
  })
  await page.addInitScript(initHost, { id, embedded })
  await page.goto('https://tauri.localhost/index.html')
  return { page, calls, handlers, count: (method: string) => calls.filter((x) => x.method === method).length }
}
async function capture(page: Page, name: string) {
  if (!process.env.HD_TEST_SCREENSHOTS) return
  const folder = join(root, 'target/review')
  await mkdir(folder, { recursive: true })
  await page.screenshot({ path: join(folder, name + '.png'), animations: 'disabled' })
}
async function bottom(host: Locator) {
  await host.evaluate((el) => {
    el.scrollTop = el.scrollHeight
  })
}
async function checkSize(t: TestContext, selector: Locator) {
  await selector.first().waitFor()
  const n = await selector.count()
  t.diagnostic('Rendered ' + n + ' of ' + count + ' rows')
  assert.ok(n > 0 && n < 80, 'Expected virtual rows, got ' + n)
}

test('Skill Stats ranks and usage keep their identities across scrolling and filtering', async (t) => {
  const { page, calls } = await open(t, 'skill-stats')
  const ranks = page.locator('#ranking')
  const history = page.locator('#history')
  await checkSize(t, ranks.locator('button.row'))
  await checkSize(t, history.locator('[data-virtual-row]'))
  await capture(page, 'ranking')
  await bottom(ranks)
  await ranks.getByTitle(last, { exact: true }).click()
  await page.waitForFunction((name) => document.getElementById('name')?.textContent === name, last)
  assert.equal(calls.filter((c) => c.method === 'GetHistory').at(-1)?.args[1], last)
  await bottom(history)
  await history.getByText('title-' + (count - 1), { exact: true }).waitFor()
  await page.locator('#search').fill(first)
  await ranks.getByTitle(first, { exact: true }).waitFor()
  assert.equal(await ranks.locator('button.row').count(), 1)
  assert.equal(await page.locator('#name').textContent(), first)
})

test('Git branch list renders its tail and resets to one search match', async (t) => {
  const { page } = await open(t, 'git-branch-manager')
  await page.getByRole('button', { name: '分支', exact: true }).click()
  const host = page.locator('.branch-main')
  await checkSize(t, host.locator('.branch-group'))
  await capture(page, 'branches')
  await bottom(host)
  await host.getByText(last, { exact: true }).first().waitFor()
  await page.getByLabel('搜索分支').fill(first)
  await host.getByText(first, { exact: true }).first().waitFor()
  assert.equal(await host.locator('.branch-group').count(), 1)
})

test('Sessions hold the reading position and apply new IDs on request', async (t) => {
  const { page, handlers } = await open(t, 'harness-sessions', false, true)
  await page.getByLabel('最近更新', { exact: true }).click()
  const host = page.locator('.session-list-scroll')
  const rows = host.locator('[data-hd-list] [data-index]')
  await checkSize(t, rows)
  await bottom(host)
  await host.getByText(last, { exact: true }).first().waitFor()
  handlers.set('harness-more', () => ({ sessions: [session(count)], cursor: null }))
  await page.getByRole('button', { name: '加载更早会话' }).click()
  await host.getByText(name(count), { exact: true }).first().waitFor()
  assert.equal(await page.locator('.hd-updates').count(), 0)
  handlers.set('harness-recent', () => ({
    sessions: [{ ...session(-1), title: 'first update' }, ...recent.sessions],
    cursor: null,
  }))
  await page.clock.fastForward(13_000)
  const apply = page.getByRole('button', { name: '有 1 条更新' })
  await apply.waitFor()
  await host.getByText(last, { exact: true }).first().waitFor()
  await capture(page, 'session-changes')
  await apply.click()
  await host.getByText('first update', { exact: true }).first().waitFor()
  assert.equal(await apply.count(), 0)
})

test('Sessions project tree windows deep selections, immediate disclosure and pending changes', async (t) => {
  const { page, handlers } = await open(t, 'harness-sessions', false, true)
  const host = page.locator('.session-list-scroll')
  const rows = host.locator('[data-hd-list] [data-index]')
  await page.getByLabel('最近更新', { exact: true }).click()
  await rows.first().waitFor()
  await host.evaluate((el) => {
    el.scrollTop = el.scrollHeight / 2
  })
  await host.locator('.session-row').filter({ hasText: 'demo-1000' }).first().click()
  await page.getByLabel('按项目', { exact: true }).click()
  await checkSize(t, rows)
  const current = host.locator('.session-row[aria-current=true]')
  await current.waitFor()
  assert.match(await current.innerText(), /demo-1000/)
  await host.locator('.session-expand').click()
  await host.getByText('demo-1001', { exact: true }).first().waitFor()
  assert.equal(await page.locator('.hd-updates').count(), 0)
  await settle(page)
  handlers.set('harness-recent', () => ({ sessions: [session(-1), ...recent.sessions], cursor: null }))
  await page.clock.fastForward(13000)
  const pending = page.getByRole('button', { name: '有 1 条更新' })
  await pending.waitFor()
  await current.waitFor()
  assert.ok((await rows.count()) < 80)
  await pending.click()
  const folder = host.locator('.session-project:not(.session-directories)').first()
  await folder.waitFor()
  await folder.click()
  assert.equal(await host.locator('.session-row').count(), 0)
  await folder.click()
  await host.locator('.session-row').first().waitFor()
  assert.equal(await pending.count(), 0)
  await capture(page, 'session-projects')
})

async function settle(page: Page) {
  await page.waitForTimeout(140)
  await page.clock.fastForward(50)
  await page.waitForTimeout(90)
}
for (const [id, method] of [
  ['harness-local', 'list'],
  ['harness-sessions', 'harness-recent'],
  ['harness-sessions', 'harness-overview'],
]) {
  test(id + ' ' + method + ' real Desk frames pause page reads when hidden and catch up once', async (t) => {
    const { page, count } = await open(t, id, true, true)
    const active = page.frameLocator('iframe[title="' + id + '"]')
    const panel = page.locator('iframe[title="' + id + '"]')
    await panel.waitFor()
    if (id === 'harness-local') await active.getByText('刷新', { exact: true }).first().waitFor()
    else if (method === 'harness-overview') {
      await active.getByLabel('统计视图', { exact: true }).click()
      await active.getByLabel('刷新统计', { exact: true }).waitFor()
    } else await active.getByLabel('最近更新', { exact: true }).waitFor()
    await settle(page)
    await capture(page, 'embedded-' + method)
    await page.getByRole('button', { name: 'other', exact: true }).click()
    await panel.waitFor({ state: 'hidden' })
    await settle(page)
    const initial = count(method)
    for (let i = 0; i < 12; i++) await page.clock.fastForward(5000)
    await settle(page)
    assert.equal(count(method), initial)
    await page.getByRole('button', { name: id, exact: true }).click()
    await panel.waitFor()
    await settle(page)
    assert.equal(count(method), initial + 1)
    t.diagnostic('60 seconds hidden: 0. Resume: 1.')
  })
}

test('standalone local reads stay available offline and retain stale results across a failure', async (t) => {
  const { page, count, handlers } = await open(t, 'harness-local', false, true)
  await page.getByRole('button', { name: '刷新', exact: true }).waitFor()
  await settle(page)
  const initial = count('list')
  assert.ok(initial > 0)
  await page.evaluate(() => (window as unknown as Host).visibility(false))
  await page.clock.fastForward(60_000)
  await settle(page)
  assert.equal(count('list'), initial)
  await page.context().setOffline(true)
  handlers.set('list', () => ({
    envs: [
      {
        id: 'demo',
        name: '离线测试',
        workspaceDir: 'demo',
        state: 'running',
        services: [],
        totalCount: 0,
        runningCount: 0,
      },
    ],
    summary: { envCount: 1, totalServices: 0, runningServices: 0 },
  }))
  await page.evaluate(() => (window as unknown as Host).visibility(true))
  await settle(page)
  assert.equal(count('list'), initial + 1)
  await page.getByText('离线测试', { exact: true }).first().waitFor()
  await page.getByRole('button', { name: '暂停自动刷新' }).click()
  await page.clock.fastForward(30000)
  await settle(page)
  assert.equal(count('list'), initial + 1)
  handlers.set('list', () => {
    throw Error('fixture')
  })
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await page.getByRole('alert').waitFor()
  assert.equal(await page.getByText('离线测试', { exact: true }).first().isVisible(), true)
  handlers.delete('list')
  await page.getByRole('button', { name: '重试' }).click()
  await page.getByRole('alert').waitFor({ state: 'hidden' })
  assert.equal(await page.getByText('离线测试', { exact: true }).count(), 0)
  assert.equal(count('list'), initial + 3)
})

test('Harness GC limits selection to eligible rows and confirms the reviewed plan in Desk', async (t) => {
  const { page, calls, handlers, count } = await open(t, 'harness-gc', true)
  const view = page.frameLocator('iframe[title="harness-gc"]')
  const size = { logical_bytes: 8192, exclusive_bytes: 4096, shared_bytes: 4096, unknown_files: 0 }
  const targets = ['eligible', 'blocked'].map((status, index) => ({
    id: 'fixture-' + index, rule: 'artifact.node', path: 'project-' + index + '/node_modules', size,
    findings: [], artifacts: [], actions: [{ action: 'artifact_only', status, estimate: size, reasons: [] }],
  }))
  const results = () => ({ phase: 'results', scan: { complete: true, targets, summary: { total_targets: 2, total_size: size, reclaimable_default: size } } })
  const scanning = () => ({ phase: 'scanning', progress: {
    stage: 'measuring', elapsed_seconds: 67, entries: 12345, completed: 1, total: 2,
  }})
  handlers.set('scan', () => {
    handlers.set('status', scanning)
    return scanning()
  })
  handlers.set('dismiss', results)
  handlers.set('preview', () => ({ phase: 'review', key: 'review-key', execution: {
    complete: true, issues: [], estimated_bytes: 4096, recommendations: [],
    items: [{ status: 'planned', action: 'artifact_only', strategy: 'permanent', path: targets[0].path, reasons: [], approved: [], estimated_bytes: 4096 }],
  }}))
  handlers.set('apply', () => ({ phase: 'done', execution: { complete: true, issues: [], estimated_bytes: 4096, recommendations: [], items: [] } }))
  await view.getByText('开始扫描').click()
  await view.getByText('已用 1:07').waitFor()
  assert.equal(await view.getByRole('progressbar').getAttribute('value'), '1')
  assert.equal(await view.getByRole('progressbar').getAttribute('max'), '2')
  await view.getByText('已检查 12,345 个文件和目录').waitFor()
  handlers.set('status', results)
  await view.getByLabel('清理方式').selectOption('permanent')
  assert.ok(await view.getByLabel(targets[1].path).isDisabled())
  await view.getByLabel(targets[0].path).check()
  await view.getByText('预览清单').click()
  await view.getByText('返回调整').click()
  assert.equal(count('apply'), 0)
  await view.getByText('预览清单').click()
  const confirm = view.getByText('确认永久删除')
  await confirm.waitFor()
  assert.ok(await confirm.isDisabled())
  await view.getByText('我已核对路径和不可恢复操作').click()
  await confirm.click()
  await view.getByText('返回扫描').waitFor()
  assert.deepEqual(calls.find(c => c.method === 'preview')?.args, [['fixture-0'], 'permanent'])
  assert.deepEqual(calls.find(c => c.method === 'apply')?.args, ['review-key'])
})

test('disabled background frames receive the latest visibility even if they subscribe late', async (t) => {
  const { page } = await open(t, 'harness-local', true, true)
  const iframe = page.locator('iframe[title="harness-local"]')
  await iframe.waitFor()
  await page.getByRole('button', { name: 'other', exact: true }).click()
  await iframe.waitFor({ state: 'hidden' })
  await settle(page)
  const frame = page.frame({ url: /harness-local\/ui\/index.html$/ })
  assert.ok(frame)
  const value = await frame.evaluate(() => {
    const plugin = window as unknown as { desk: { on: (event: string, fn: (v: boolean) => void) => () => void } }
    let visible = true
    const unsubscribe = plugin.desk.on('visibility', (v) => {
      visible = v
    })
    unsubscribe()
    return { visible, hidden: document.hidden }
  })
  assert.deepEqual(value, { visible: false, hidden: false })
})

test('Sessions keeps cancelled tasks visible, reversible and outside completion progress', async (t) => {
  const { page, calls } = await open(t, 'harness-sessions')
  await page.getByLabel('最近更新', { exact: true }).click()
  await page.locator('.session-list-scroll .session-row').first().click()
  const editor = page.getByLabel('Markdown 笔记')
  const grip = (label: string) => page.getByRole('button', { name: '任务状态：' + label, exact: true })
  const menu = page.getByRole('menu', { name: '任务状态' })
  const option = (label: string) => menu.getByRole('menuitemradio', { name: label, exact: true })
  const summary = page.locator('.note-task-summary')
  const reopen = page.getByRole('button', { name: '已取消，恢复为未完成 旧方案' })
  await editor.click()
  await page.keyboard.insertText('- [x] 交付\n- [ ] 旧方案')
  await grip('旧方案').waitFor()
  assert.equal(await page.locator('.cm-task-checkbox').count(), 2)
  assert.equal(await page.locator('.cm-task-widget select:not(.note-block-mode select)').count(), 0)
  assert.equal(await menu.count(), 0)
  await page.getByRole('checkbox', { name: '完成 旧方案', exact: true }).click()
  await page.getByRole('checkbox', { name: '取消完成 旧方案' }).click()
  assert.equal(await menu.count(), 0)
  await grip('旧方案').click()
  assert.equal(await option('未完成').getAttribute('aria-checked'), 'true')
  await option('已取消').click()
  await reopen.waitFor()
  assert.equal(await summary.innerText(), '已完成 1 / 1 · 已取消 1')
  assert.equal(await page.locator('.notebook header b').count(), 0)
  await page.getByLabel('保存笔记').click()
  await page.getByText('已保存到本机', { exact: false }).first().waitFor()
  assert.ok(calls.some(({ method, args }) => method === 'notebook' && args[0] === 'save' &&
    (args[2] as { body: string }).body === '- [x] 交付\n- [-] 旧方案'))
  await page.locator('.note-tools button:last-child').click()
  assert.ok(await reopen.isDisabled())
  assert.equal(await page.locator('.note-task-grip:visible').count(), 0)
  await page.locator('.note-tools button:last-child').click()
  await reopen.click()
  await page.getByRole('checkbox', { name: '完成 旧方案', exact: true }).waitFor()
  await grip('交付').press('Space')
  assert.equal(await option('已完成').getAttribute('aria-checked'), 'true')
  await page.keyboard.press('Escape')
  await menu.waitFor({ state: 'hidden' })
  assert.ok(await grip('交付').evaluate((el) => el === document.activeElement))
  await grip('交付').click()
  await option('已取消').click()
  await grip('旧方案').click()
  await option('已取消').click()
  assert.equal(await summary.innerText(), '已取消 2')
  assert.equal(await page.locator('.notebook progress').count(), 0)
  await editor.focus()
  await page.keyboard.press('Control+End')
  await page.keyboard.press('Enter')
  await page.keyboard.insertText('跟进')
  await page.getByRole('checkbox', { name: '完成 跟进', exact: true }).waitFor()
  await page.locator('.note-block-collapse:visible').click()
  assert.equal(await page.locator('.note-task-reopen:visible').count(), 0)
  await page.locator('.note-block-collapse:visible').click()
  assert.equal(await page.locator('.note-task-reopen:visible').count(), 2)
})

test('Sessions task handle separates click, copy, drag and keyboard changes', async (t) => {
  const { page, calls } = await open(t, 'harness-sessions')
  await page.getByLabel('最近更新', { exact: true }).click()
  await page.locator('.session-list-scroll .session-row').first().click()
  const editor = page.getByLabel('Markdown 笔记')
  const grip = (label: string) => page.getByRole('button', { name: '任务状态：' + label, exact: true })
  const menu = page.getByRole('menu', { name: '任务状态' })
  const copies = () => calls.filter((c) => c.method === 'note-copy').map((c) => c.args[0])
  const order = () => page.locator('.note-task-grip').evaluateAll((els) => els.map((el) => el.getAttribute('aria-label')))
  await editor.click()
  await page.keyboard.insertText('- [ ] 甲\n- [ ] 乙\n- [ ] 丙')
  await grip('甲').click()
  await menu.waitFor()
  await grip('甲').click()
  await menu.waitFor({ state: 'hidden' })
  assert.deepEqual(copies(), [])
  await grip('甲').click({ delay: 820 })
  await page.locator('.note-copy-feedback').filter({ hasText: '已复制待办' }).waitFor()
  assert.deepEqual(copies(), ['甲'])
  assert.equal(await menu.count(), 0)
  await grip('甲').dragTo(grip('丙'), { targetPosition: { x: 10, y: 15 } })
  assert.deepEqual(await order(), ['任务状态：乙', '任务状态：丙', '任务状态：甲'])
  assert.equal(await menu.count(), 0)
  await grip('甲').press('ArrowUp')
  assert.deepEqual(await order(), ['任务状态：乙', '任务状态：甲', '任务状态：丙'])
  await grip('甲').press('Enter')
  await grip('甲').press('Space')
  await menu.waitFor()
  assert.deepEqual(copies(), ['甲', '甲'])
  await page.keyboard.press('End')
  await page.keyboard.press('Enter')
  await page.getByRole('button', { name: '已取消，恢复为未完成 甲' }).waitFor()
  await page.locator('.note-task-grip:focus').waitFor()
  await page.keyboard.press('Control+z')
  await page.getByRole('checkbox', { name: '完成 甲', exact: true }).waitFor()
})

test('session update keeps an unsaved note, focus and selection until explicit deletion', async (t) => {
  const { page, handlers, calls } = await open(t, 'harness-sessions', false, true)
  const host = page.locator('.session-list-scroll')
  await page.getByLabel('最近更新', { exact: true }).click()
  await checkSize(t, host.locator('[data-hd-list] [data-index]'))
  await host.evaluate((el) => {
    el.scrollTop = el.scrollHeight / 2
  })
  const row = host.locator('.session-row').filter({ hasText: 'demo-1000' }).first()
  await row.click()
  const editor = page.getByLabel('Markdown 笔记')
  await editor.waitFor()
  let finish: (value: unknown) => void = () => {}
  const held = new Promise((resolve) => {
    finish = resolve
  })
  handlers.set('notebook', () => held)
  await editor.click()
  await page.keyboard.insertText('草稿仍在编辑')
  await settle(page)
  const top = await row.evaluate((el) => el.getBoundingClientRect().top)
  handlers.set('harness-recent', () => ({ sessions: [session(-1), ...recent.sessions], cursor: null }))
  await page.clock.fastForward(13000)
  await page.getByRole('button', { name: '有 1 条更新' }).waitFor()
  assert.ok(calls.some((c) => c.method === 'notebook' && c.args[0] === 'save'))
  assert.ok(calls.filter((c) => c.method === 'harness-inspect').every((c) => c.args[2] === false))
  assert.equal(await row.getAttribute('aria-current'), 'true')
  assert.match(await editor.innerText(), /草稿仍在编辑/)
  assert.equal(await editor.evaluate((el) => el.contains(document.activeElement)), true)
  assert.ok(Math.abs((await row.evaluate((el) => el.getBoundingClientRect().top)) - top) < 3)
  assert.ok(
    await page
      .locator('.note-tools button')
      .evaluateAll((items) =>
        items.every(
          (button) =>
            button.scrollWidth <= button.clientWidth + 2 && button.getBoundingClientRect().right <= innerWidth,
        ),
      ),
  )
  await capture(page, 'session-note')
  finish({ revision: 'r2', noteId: 'demo', body: '草稿仍在编辑', sessions: [session(1000)] })
  handlers.delete('notebook')
  handlers.set('harness-list', () => ({
    providers: [
      {
        id: 'codex',
        name: 'Codex',
        status: 'ready',
        cursor: null,
        sessions: recent.sessions.filter((s) => s.id !== name(1000)),
      },
    ],
  }))
  await page.evaluate(() =>
    (window as unknown as Host).emit('session-changed', { provider: 'codex', id: 'demo-1000', action: 'delete' }),
  )
  await editor.waitFor({ state: 'hidden' })
  assert.equal(await row.count(), 0)
})

test('Radix preferences keep their labels and emit boolean values', async (t) => {
  const { page, calls, handlers } = await open(t, 'harness-sessions')
  await page.locator('.session-settings > summary').click()
  const button = page.getByRole('switch', { name: '默认显示会话内容' })
  await button.waitFor()
  const colors = () =>
    button.evaluate((el) => [
      getComputedStyle(el).backgroundColor,
      getComputedStyle(el.firstElementChild!).backgroundColor,
    ])
  const [track, thumb] = await colors()
  assert.notEqual(track, 'rgba(0, 0, 0, 0)')
  assert.notEqual(track, thumb)
  await capture(page, 'preferences')
  assert.equal(await button.getAttribute('aria-checked'), 'false')
  handlers.set('session-content-default', () => true)
  await button.focus()
  await page.keyboard.press('Space')
  await page.locator('[aria-label="默认显示会话内容"][aria-checked="true"]').waitFor()
  await page.waitForTimeout(165)
  assert.notEqual((await colors())[0], track)
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.waitForTimeout(165)
  const [darkTrack, darkThumb] = await colors()
  assert.notEqual(darkTrack, darkThumb)
  await capture(page, 'preferences-dark')
  assert.deepEqual(calls.filter((c) => c.method === 'session-content-default').at(-1)?.args, [true])
})
for (const id of ['argo-token', 'kube-token', 'npm-token', 'dev-quotes']) {
  test(id + ' loads from the packaged assets using only local operations', async (t) => {
    const { page, calls } = await open(t, id)
    await page
      .locator(id === 'dev-quotes' ? 'h1' : '#app button')
      .first()
      .waitFor()
    assert.equal(await page.locator('html[data-hd-ui]').count(), 1)
    assert.equal(await page.locator('form,button[type="submit"]').count(), 0)
    assert.ok((await page.locator('body').innerText()).trim().length > 20)
    await page.waitForTimeout(90)
    if (id === 'dev-quotes') assert.deepEqual(calls, [])
    else assert.ok(calls.length >= 1)
    await capture(page, id)
  })
}
