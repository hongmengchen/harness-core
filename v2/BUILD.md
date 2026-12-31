# Windows x64 本地构建

在十三个仓库的共同父目录打开 PowerShell 7.3 或更高版本。脚本按自身路径定位各仓库，所有阶段串行执行，任一命令失败即停止。脚本只在本地构建，不安装、不启动桌面应用、不签名、不发布。

```text
<root>/
  harness-core/             v2/build.ps1、v2/pack.cjs、Tauri CLI
  harness-desk/             v2-ui/、src-tauri/
  harness-terminal/         Go 终端和 ConPTY 测试
  git-branch-manager/       桌面插件和独立版
  harness-sessions/         桌面插件和独立版
  skill-stats/              桌面插件和独立版
  argo-token/               CLI/TUI 插件
  kube-token/               CLI/TUI 插件
  npm-token/                CLI/TUI 插件
  dev-quotes/               独立安装的纯界面插件
  harness-local/            独立安装的本地服务插件
  harness-connect/          独立安装的设备互联插件
  harness-gc/               独立安装的工作区清理插件
```

[技术栈、接口生成与共享组件维护](STACK.md)

## 先预览

```powershell
pwsh.exe -NoProfile -File .\harness-core\v2\build.ps1 -Bootstrap -DryRun
```

`-DryRun` 检查仓库目录、锁文件和所选安装包的 Tauri 配置，并打印命令。遇到历史 npm 锁文件时通过 Git 核对清单与提交。它不会创建目录、安装依赖或执行构建。

实际构建需要 Windows x64、Node.js 24 x64（`node.exe` 同目录须有 `LICENSE`）、pnpm 11.27.0、Git、Go 1.26.1 或更高版本、Rust 的 `x86_64-pc-windows-msvc` 工具链、Visual Studio C++ 构建工具和 Windows SDK。使用本地 `harness-core/node_modules/.bin/tauri.cmd`。首次填充隔离缓存时需要联网下载公开依赖和 NSIS 工具。Git Branch Manager、Harness Sessions 和 Skill Stats 的独立版、CLI、TUI 和后台均使用 Rust 原生程序，Node.js 只参与它们的构建和打包。HD 另带一个 Node.js 运行时供跨工具协调服务使用。Windows 版 kube-token 在此构建中嵌入 GUI 子系统启动器，计划任务仅在用户安装后按到期时间工作。

## 完整构建

首次运行或锁文件更新后传 `-Bootstrap`。它会在 Core、Git Branch Manager、Harness Sessions、Skill Stats 和 HD 的 `v2-ui` 目录分别执行 `pnpm install --frozen-lockfile --ignore-scripts`。后续省略该开关即可复用现有依赖。完整构建会检查接口与组件是否同步。重建 `v2/revisions.json` 锁定的历史版本时，只有经核对的原始 npm 清单和锁文件可以使用旧路径。

```powershell
pwsh.exe -NoProfile -File .\harness-core\v2\build.ps1 -Bootstrap
pwsh.exe -NoProfile -File .\harness-core\v2\build.ps1
```

以上两条命令按需任选一条。**同一组仓库请勿并行构建**。`pnpm install --frozen-lockfile` 会按锁文件同步相应的 `node_modules`，`pnpm run plugin:v2` 会更新原工具的前端和打包中间文件，`pack.cjs` 会重新生成各仓的 `v2/out`、`src-tauri/generated` 和同名候选包。

## 分阶段执行

默认 `-Stage All` 按表中顺序执行。指定单个阶段只运行该阶段，`-Bootstrap` 只影响该阶段涉及的 pnpm 项目。

| 阶段 | 执行内容 | 前置条件 |
| --- | --- | --- |
| `Core` | 在 harness-core 执行 `pnpm test`，其中先执行 `pnpm run build`，再跑 Node 测试。随后执行 `go test -count=1 ./...`，包含 terminal 契约 | 已安装依赖或传 `-Bootstrap` |
| `Terminal` | 在 harness-terminal 执行 `go test -count=1 ./...`，包含 Windows ConPTY 样本，再生成 candidate/hmck.exe | Go |
| `Plugins` | 使用 `pnpm run plugin:v2` 构建两个 React 插件。检查 Skill Stats 类型，运行原生服务测试。为 Kube Token 编译并嵌入 GUI 启动器，打包十个插件，执行官方包的隔离测试 | Core 已构建，前端已安装依赖或传 `-Bootstrap` |
| `Desk` | 在 harness-desk/v2-ui 执行 `pnpm run build`，随后回到 harness-desk 执行 `pack.cjs harness-desk`，校验六个离线候选包并生成资源与目录 | 已有六组候选文件，UI 已安装依赖或传 `-Bootstrap` |
| `Installers` | 在 HD、Git Branch Manager、Harness Sessions、Skill Stats 根目录逐个执行 Tauri `build --ci --bundles nsis --target x86_64-pc-windows-msvc` | 已完成 Plugins 和 Desk，各仓 Tauri 入口完整，Core 已安装 CLI |

例如重新打包插件后，依次刷新 HD 和安装包。纯 GUI 插件「开发金句」可用 `-Target dev-quotes -Stage Plugins` 单独构建，插件中心从线上目录安装。工作区清理可用 `-Target harness-gc -Stage Plugins` 单独构建，最低宿主版本为 2.3.1。设备互联可用 `-Target harness-connect -Stage Plugins` 单独构建。修改传输层后运行 `./harness-connect/sync.ps1` 同步会话插件，全量发布会验证同步结果和两个实例间的远程笔记读写。

```powershell
pwsh.exe -NoProfile -File .\harness-core\v2\build.ps1 -Stage Plugins
pwsh.exe -NoProfile -File .\harness-core\v2\build.ps1 -Stage Desk
pwsh.exe -NoProfile -File .\harness-core\v2\build.ps1 -Stage Installers
```

## 产物与隔离

- 十个插件的 ZIP 和 SHA256 元数据在 `candidate/<id>-plugin.zip`、`candidate/<id>.json`。`Plugins` 阶段会先编译 Git Branch Manager 和 Harness Sessions 的 Rust 原生后台、CLI 和 TUI，再生成插件并运行 `node --test v2/verify.test.cjs`。这项测试会在隔离样本目录执行刚构建的服务和 Token 检查程序。HD 带有三款桌面工具和三款 Token 工具的离线候选包。Connect、Local 和开发金句独立安装。HD 的目录在 `harness-desk/src-tauri/generated/resources/catalog.json`。
- 四个 NSIS 安装包的默认位置为 `target/v2-local/rust/x86_64-pc-windows-msvc/release/bundle/nsis/`。脚本检查每个项目的 `bundle.windows.nsis.installMode` 为 `currentUser`，并通过 `--config` 合并工作区内的 `nsis.json`，设置 `useLocalToolsDir=true`，让 Tauri 在构建目标目录缓存安装工具。
- 子进程使用独立环境。用户目录、临时目录、`HMCK_V2_ROOT`、pnpm、Go 和 Cargo 的缓存都指向 `target/v2-local/` 下的路径。脚本不修改调用者环境，不继承个人 npm、Git 配置。发布签名沿用已有环境变量，日常构建不要设置签名变量。锁文件中的公开 GitHub SSH 依赖在构建进程内改用 HTTPS。
- 默认优先直接使用已安装的 rustup stable MSVC 工具链，其次使用 PATH 内的独立编译器。自定义工具链可传 `-RustBin 'D:\tools\rust\bin'`，目录内应有真实的 `cargo.exe` 和 `rustc.exe`。无需切换全局默认工具链。
- 这些设置用于隔离构建和测试数据。命令仍以本机账号运行，只应在可信仓库中使用。

## 复核候选构建

在上述仓库的共同父目录执行。以下命令只处理从受信源码构建的本地产物。不能把来自第三方的 ZIP 放入测试目录，测试会运行包内的程序。

```powershell
$env:HMCK_CANDIDATE = (Resolve-Path ./candidate).Path
$env:HD_VERIFY_ALL = '1'
$env:HD_VERIFY_UI = '1'
$env:HD_TEST_CHROMIUM = Join-Path ${env:ProgramFiles(x86)} 'Microsoft/Edge/Application/msedge.exe'
pnpm -C harness-core run check:stack
pnpm -C harness-core run test:desktop
node --test ./harness-core/v2/verify.test.cjs
node ./harness-core/v2/audit.cjs ./target/v2-local/rust/x86_64-pc-windows-msvc/release/bundle/nsis
cargo test --manifest-path ./harness-core/crates/desktop/Cargo.toml --locked
cargo test --manifest-path ./harness-desk/src-tauri/Cargo.toml --locked --test webview -- --ignored --nocapture
```

- 界面测试需要 HD 的 v2-ui 依赖和本机 Edge 或 Chrome。`desktop.test.mts` 加载构建后的页面和桥接脚本，用模拟响应测试大列表及可见性。`verify.test.cjs` 在临时配置中启动实际后台，另测 Skill Stats 界面。最后一条 WebView2 命令需要可用的 Windows 交互会话。测试用隐藏窗口和固定样本检查 HD 与 Skill Stats 的通信，再验证动态小窗的摘要、页面显示和权限限制。
- audit 在新版本中检查四个 Cargo.lock 指向同一 Core Git 提交，比对 UI、独立工具与离线插件包，核对协议、安装标识和安装范围，并输出 candidate/SHA256SUMS。调试包可将安装包目录改为实际的 target/debug/bundle/nsis。它没有解包或运行安装程序。
- Core 工作流 v2-integration.yml 从 main 手动触发。输入 revisions 为十一款产品的仓库名到已审核 40 位提交 SHA 的 JSON 映射，Core 由工作流提交锁定。使用只读权限，输出候选构建和 revisions.json，不负责发布。重构分支变更 v2/revisions.json 时也会自动构建。
- Tauri updater 使用每个应用自己的公钥和 GitHub `releases/latest/download/latest.json` 清单。私钥只允许出现在发布环境中，四个仓库分别使用 `TAURI_SIGNING_PRIVATE_KEY_HARNESS_DESK`、`TAURI_SIGNING_PRIVATE_KEY_GIT_BRANCH_MANAGER`、`TAURI_SIGNING_PRIVATE_KEY_HARNESS_SESSIONS` 和 `TAURI_SIGNING_PRIVATE_KEY_SKILL_STATS`。普通本地构建会生成安装包但跳过签名更新产物，发布构建传 `-UpdaterArtifacts` 后才会生成签名文件。

### 插件所需的最低 HD 版本

从 HD 2.3.0 开始，插件中心可以展示宿主还不认识的官方目录条目。新增插件或依赖新宿主功能时，在插件的 `v2/plugin.json` 顶层写明 `"minDeskVersion": "2.3.0"`（按实际最低版本填写）。打包和发布会将最低版本及中文名称写入目录。现有的 `engines.harnessDesk` 仍表示协议 2 的兼容范围。未标最低版本且宿主不认识的插件会提示更新 HD。

版本号来自正在运行的 HD。展示条目不会授予执行权限，下载、解包、启用和回退仍受宿主的官方名单与清单校验限制。已安装旧版本可以继续使用，新版本不兼容时会跳过自动更新和批量更新。早于 HD 2.3.0 的客户端需要先升级一次，才能看到后续新增的插件。

### 稳定版构建与应用内更新

1. 把十二个仓库已审核的提交写入 `v2/revisions.json`。四个应用的版本来自各自的 Tauri 配置。更新 `v2/release-notes.json` 中对应的版本和简短说明。检查来源、锁文件、接口和隐私扫描后合入 Core 主分支。
2. 从 Core 的 `main` 手动触发 `v2-release-build.yml`，指定 `target=all` 和 HD 稳定版本。工作流校验 HD 与 Sessions 各自的签名密钥，审计候选文件，运行打包后的界面与服务测试，并生成带签名的更新清单。构建不会发布任何文件。
3. 把成功的构建编号传给 Core 的 `v2-acceptance.yml`（`run_id`），在一次性 Windows 环境验证安装、启动、渲染、退出和卸载。下载原始构建，用下文的 `prepare.cjs` 核对 13 个提交和 15 个文件。
4. 在 Git Branch Manager 和 Skill Stats 各自的主分支触发 `sign-desktop.yml`，参数 `core_run` 使用同一编号。每个仓库只使用自己的签名密钥。核对 `provenance.json` 中的来源和 SHA-256。若仓库令牌无法下载 Core 的文件，会从相同的两个已核对提交重新构建，并将 `mode` 记为 `rebuild`。此时须单独验证待发布的安装包。
5. 核对每个安装包与其 `.sig`，以及清单内的版本、签名和实际下载地址。`write-updater-manifest.cjs` 会用嵌入应用的公钥验证安装包与签名中的版本。发布时将产品专属的 `<id>-latest.json` 命名为 `latest.json`，在对应应用的稳定 Release 一起上传三个文件。首次使用尚未包含更新配置的早期版本需手动安装一次。
6. 插件使用独立的 `desktop-v<版本>` 和对应的 ZIP、元数据文件。公开回读各文件并核对哈希后，再更新 HD 的 `plugins/v2/stable.json`。复验四个应用的 `releases/latest/download/latest.json`，确认应用更新与插件更新都能下载到各自的版本。
7. 发布后在 Core 主分支运行 `v2-public.yml`。它从四个应用的公网更新地址读取清单，用固定提交中的公钥验证版本、签名和下载内容，再在一次性 Windows 环境实测安装、启动、渲染与卸载。

不要把私钥写入仓库、构建日志或待分发目录。签名验证覆盖应用更新包，Windows 代码签名另行管理。

## 预览分发

1. 将四个 src-tauri/Cargo.toml 中的 harness-desktop 锁到同一个已审核、已推送的 Git 提交。更新 Cargo.lock，执行 cargo metadata --locked 验证。仓库不再依赖生成目录下的 Rust 源码。
2. 更新 v2/revisions.json，记录十二个产品仓库的完整提交。确认 Desktop v2 candidate 的程序包验证、四个 NSIS 安装包与隔离 WebView2 测试均成功。上传的构建产物只保留七天，不能以产物存在代替工作流通过。
3. 手动触发 Desktop v2 acceptance，指定构建 run_id，或在重构分支更新 v2/acceptance.json。安装验证在独立的托管虚拟机执行，只接受本仓库受信分支和已审核的完整提交清单。Windows migration baseline 单独测量固定旧版。工作集包含子进程和共享页，首次捕获顶层窗口的时间不代表页面已完成加载。
4. 下载 desktop-v2-candidate 到空目录，保留其目录结构。先在 Core 执行 pnpm install --frozen-lockfile --ignore-scripts 和 pnpm test，再执行以下命令。输出目录必须尚不存在。

```powershell
node v2/prepare.cjs <下载目录> <输出目录> <HD独立版版本号> <构建使用的Core完整SHA>
```

5. 脚本按四个安装包、十个插件和一个终端校验 SHA256SUMS。HD 的版本号必须匹配安装包。其他版本由各自的安装包文件名和插件清单确定。先校验所有文件和提交，再写输出目录。脚本不联网、不安装也不发布。
6. 预览分发使用带有 `-beta.N` 的 HD 版本。仅在安装验证通过并补齐变更说明后创建对应提交的 GitHub Pre-release，禁止标记为 Latest。公开下载回读后才将 beta.json 写入 HD 的 plugins/v2/ 目录。保持旧版 latest.yml、稳定索引和 npm latest 不变。
