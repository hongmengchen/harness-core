'use strict'
// Offline preparation only. Never execute candidate code or publish from this process.
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const { digest, unpack } = require('./pack.cjs')
const products = {
  'harness-terminal': ['Harness Terminal', '保留 hmck 命令，改进分栏、子进程回收和无副作用的版本查询。'],
  'argo-token': ['Argo Token', '加入 HD 2 的工具启动与后台健康检查，保存失败时恢复原配置。'],
  'kube-token': ['Kube Token', '按所选用户和集群验证凭据，加入 HD 2 的工具启动与后台健康检查。'],
  'npm-token': ['npm Token', '更新前核对条目身份，遇到并发修改中止写入。支持 HD 2 后台健康检查。'],
  'skill-stats': ['Skill Stats', '桌面版通过 Tauri 调用 Go 统计服务。改进增量缓存、取消扫描和路径去重。'],
  'harness-sessions': ['Harness Sessions', '桌面版与插件复用会话界面，改进会话树定位、跨轮次提醒去重与 Hook 共存。'],
  'git-branch-manager': ['Git Branch Manager', '批量比较分支，改进同一仓库多工作树的同步互斥，停止调度时撤销待执行任务。'],
  'harness-desk': ['Harness Desk', '采用 Tauri 2、Rust 和 TypeScript。内置分支、会话和技能统计，三款凭据工具可按需安装。支持终端、砚青提醒和插件版本管理。']
}
const read = file => fs.readFileSync(file)
const json = file => JSON.parse(read(file))
function prepare(root, out, version, core) {
  assert(/^2\.\d+\.\d+-beta\.\d+$/.test(version))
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
    const usage = desktop
      ? '使用当前用户安装包全新安装。旧配置仅在主动导入时读取，回退可退出新版并继续使用原版。请避免新旧版本同时运行同一后台任务。' +
        (id === 'harness-desk' ? ' 仅支持官方协议 2 工具。' : ' ZIP 供 HD 2 使用。') +
        ' 本次安装包未签名，桌面应用更新请手动下载。'
      : id === 'harness-terminal'
        ? '下载 hmck.exe 至独立目录运行。保留原版即可切回。'
        : '在 HD 2 插件中心选择安装。也可将 ZIP 解压至独立目录运行其中的工具。请勿导入 HD 1。'
    const limits = ['git-branch-manager','harness-sessions','harness-desk'].includes(id)
      ? '\n\n跨工具关联审查为只读。涉及分支和会话的联合删除暂未开放。' : ''
    const body = '## ' + name + ' ' + version + '\n\n' + notes + '\n\n### Windows x64 预览版\n\n' + usage + limits +
      '\n\n下载后请使用 SHA256SUMS 核对文件。本次预览不替换稳定版更新渠道。\n\n[构建所用 Core](https://github.com/hongmengchen/harness-core/commit/' + core + ')\n'
    fs.writeFileSync(path.join(out, id + '.md'),body)
    fs.writeFileSync(path.join(dest,'SHA256SUMS'),hashes.join('\n') + '\n')
  }
  assert.equal(sums.size,0)
  fs.writeFileSync(path.join(out,'beta.json'), JSON.stringify(index,null,2) + '\n')
  console.log('Verified 11 packages for 8 products and 6 official plugins')
}
if (require.main === module) prepare(...process.argv.slice(2))
module.exports = { prepare }
