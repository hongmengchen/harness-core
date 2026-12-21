'use strict'
// Offline preparation only. Never execute candidate code or publish from this process.
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const { digest, unpack } = require('./pack.cjs')
const products = {
  'harness-terminal': ['Harness Terminal', '工具状态并发刷新，逐步加载更新说明，避免旧结果覆盖新结果。'],
  'argo-token': ['Argo Token', '限制可选版本查询等待时间，拒绝重定向和异常响应。'],
  'kube-token': ['Kube Token', '后台探测设置总时限，取消时释放连接，识别不完整响应。'],
  'npm-token': ['npm Token', '并发检查凭据并保持显示顺序，避免检查中断时误报成功。'],
  'skill-stats': ['Skill Stats', '复用读取缓冲区和压缩日志解码器，减少扫描内存分配，避免缓存截断记录。精简统计服务。'],
  'harness-sessions': ['Harness Sessions', '按需查询 Codex 归档，减少重复路径解析和 Antigravity 大记录占用。Rust 直接连接共享后台。'],
  'git-branch-manager': ['Git Branch Manager', '按路径补齐旧版关注仓库，新增项关闭同步和清理。批量读取 reflog，减少 Git 子进程，Rust 直连共享后台。'],
  'harness-desk': ['Harness Desk', '修复分支工具首次启动后无法导入仓库的问题。减少后台中转进程，改善插件页面切换与资源释放。']
}
const read = file => fs.readFileSync(file)
const json = file => JSON.parse(read(file))
function prepare(root, out, version, core) {
  assert(/^2\.\d+\.\d+(?:-beta\.\d+)?$/.test(version))
  assert(/^[0-9a-f]{40}$/.test(core))
  const pins = json(path.join(root, 'revisions.json'))
  assert.equal(pins['harness-core'], core)
  assert.deepEqual(Object.keys(pins).sort(), [...Object.keys(products), 'harness-core'].sort())
  const raw = path.join(root, 'candidate')
  const nsis = path.join(root, 'target/v2-local/rust/x86_64-pc-windows-msvc/release/bundle/nsis')
  const sums = new Map()
  for (const line of read(path.join(raw, 'SHA256SUMS')).toString().trimEnd().split(/\r?\n/)) {
    const match = /^([a-f0-9]{64})  ([\w .-]+)$/.exec(line)
    assert(match && !sums.has(match[2]), 'invalid or duplicate checksum')
    sums.set(match[2], match[1])
  }
  assert.equal(sums.size, 11)
  fs.mkdirSync(out)
  const index = []
  for (const [id,[name, notes]] of Object.entries(products)) {
    assert(/^[a-f0-9]{40}$/.test(pins[id]))
    assert.equal(pins[id], require('./revisions.json')[id])
    const dest = path.join(out,id)
    fs.mkdirSync(dest)
    const hashes = []
    function stage(dir, filename) {
      const data = read(path.join(dir,filename))
      const sha = digest(data)
      assert.equal(sums.get(filename), sha, filename)
      sums.delete(filename)
      const safe = filename.replaceAll(' ', '-')
      fs.writeFileSync(path.join(dest,safe),data)
      hashes.push(sha + '  ' + safe)
      return data
    }
    const desktop = !id.endsWith('-token') && id !== 'harness-terminal'
    if (desktop) {
      const bytes = stage(nsis, name + ' 2_' + version + '_x64-setup.exe')
      assert.equal(bytes.subarray(0,2).toString(), 'MZ')
    }
    if (id === 'harness-terminal') {
      assert.equal(stage(raw, 'hmck.exe').subarray(0,2).toString(), 'MZ')
    } else if (id !== 'harness-desk') {
      const info = json(path.join(raw, id + '.json'))
      const manifest = unpack(stage(raw,id + '-plugin.zip'), info)
      assert.equal(info.id,id)
      assert.equal(info.version,version)
      assert.equal(info.name,manifest.name)
      assert.equal(info.protocol,2)
      assert.equal(info.platform,'win32-x64')
      assert.deepEqual(info.permissions,manifest.permissions)
      index.push({...info,builtin:desktop,notes})
    }
    const preview = version.includes('-')
    const usage = desktop
      ? '使用当前用户安装包全新安装。旧配置仅在主动导入时读取，回退可退出新版并继续使用原版。请避免新旧版本同时运行同一后台任务。' +
        (id === 'harness-desk' ? ' 仅支持官方协议 2 工具。' : ' ZIP 供 HD 2 使用。') +
        (preview ? ' 这是预览渠道构建。' : ' 支持应用内检查、下载和重启更新。')
      : id === 'harness-terminal'
        ? '下载 hmck.exe 至独立目录运行。保留原版即可切回。'
        : '在 HD 2 插件中心选择安装。也可将 ZIP 解压至独立目录运行其中的工具。请勿导入 HD 1。'
    const limits = ['git-branch-manager','harness-sessions','harness-desk'].includes(id)
      ? '\n\n跨工具关联审查为只读。涉及分支和会话的联合删除暂未开放。' : ''
    const channel = preview ? '预览版' : '正式版'
    const body = '## ' + name + ' ' + version + '\n\n' + notes + '\n\n### Windows x64 ' + channel + '\n\n' + usage + limits +
      '\n\n下载后请使用 SHA256SUMS 核对文件。' + (preview ? '本次预览不替换稳定版更新渠道。' : '应用内更新只接受签名通过的更新清单。') +
      '\n\n[构建所用 Core](https://github.com/hongmengchen/harness-core/commit/' + core + ')\n'
    fs.writeFileSync(path.join(out, id + '.md'),body)
    fs.writeFileSync(path.join(dest,'SHA256SUMS'),hashes.join('\n') + '\n')
  }
  assert.equal(sums.size,0)
  fs.writeFileSync(path.join(out, preview ? 'beta.json' : 'stable.json'), JSON.stringify(index,null,2) + '\n')
  console.log('Verified 11 packages for 8 products and 6 official plugins')
}
if (require.main === module) prepare(...process.argv.slice(2))
module.exports = { prepare }
