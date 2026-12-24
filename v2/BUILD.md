# Windows x64 本地构建

在九个仓库的共同父目录打开 PowerShell 7.3 或更高版本。脚本按自身路径定位各仓库，所有阶段串行执行，任一命令失败即停止。脚本只在本地构建，不安装、不启动桌面应用、不签名、不发布。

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
```

## 先预览

```powershell
pwsh.exe -NoProfile -File .\harness-core\v2\build.ps1 -Bootstrap -DryRun
```

`-DryRun` 只检查仓库目录、读取所选安装包的 Tauri 配置并打印命令。它不会创建目录、安装依赖、启动子进程或验证编译工具是否可用。

实际构建需要 Windows x64、Node.js 24 x64（`node.exe` 同目录须有 `LICENSE`）、npm、Git、Go 1.26.1 或更高版本、Rust 的 `x86_64-pc-windows-msvc` 工具链、Visual Studio C++ 构建工具和 Windows SDK。使用本地 `harness-core/node_modules/.bin/tauri.cmd`。首次填充隔离缓存时需要联网下载公开依赖和 NSIS 工具。Node.js 只用于前端构建和打包，Git Branch Manager 与 Harness Sessions 的发布包运行时、CLI、TUI 和后台不再包含 Node.js。

## 完整构建

首次运行或锁文件更新后传 `-Bootstrap`。它会在 Core、Git Branch Manager、Harness Sessions 和 HD 的 `v2-ui` 目录分别执行 `npm ci --include=dev --ignore-scripts --no-fund --no-audit`。后续省略该开关即可复用现有依赖。

```powershell
pwsh.exe -NoProfile -File .\harness-core\v2\build.ps1 -Bootstrap
pwsh.exe -NoProfile -File .\harness-core\v2\build.ps1
```

以上两条命令按需任选一条。**同一组仓库请勿并行构建**。`npm ci` 会重建相应的 `node_modules`，`npm run plugin` 会更新原工具的前端和打包中间文件，`pack.cjs` 会重新生成各仓的 `v2/out`、`src-tauri/generated` 和同名候选包。

## 分阶段执行

默认 `-Stage All` 按表中顺序执行。指定单个阶段只运行该阶段，`-Bootstrap` 只影响该阶段涉及的 npm 项目。

| 阶段 | 执行内容 | 前置条件 |
| --- | --- | --- |
| `Core` | 在 harness-core 执行 `npm test`，其中先执行 `npm run build`，再跑 Node 测试。随后执行 `go test -count=1 ./...`，包含 terminal 契约 | 已安装依赖或传 `-Bootstrap` |
| `Terminal` | 在 harness-terminal 执行 `go test -count=1 ./...`，包含 Windows ConPTY 样本，再生成 candidate/hmck.exe | Go |
| `Plugins` | 在 Git Branch Manager、Harness Sessions 各执行 `npm run plugin`。所有六款工具分别以自己的仓库为工作目录，执行 `node <core>/v2/pack.cjs <id> <root>/candidate` | Core 已构建，两个 Node 工具已安装依赖或传 `-Bootstrap` |
| `Desk` | 在 harness-desk/v2-ui 执行 `npm run build`，随后回到 harness-desk 执行 `pack.cjs harness-desk`，校验六个候选包并生成内置资源与目录 | 已有六组候选文件，UI 已安装依赖或传 `-Bootstrap` |
| `Installers` | 在 HD、Git Branch Manager、Harness Sessions、Skill Stats 根目录逐个执行 Tauri `build --ci --bundles nsis --target x86_64-pc-windows-msvc` | 已完成 Plugins 和 Desk，各仓 Tauri 入口完整，Core 已安装 CLI |

例如重新打包插件后，依次刷新 HD 和安装包。纯 GUI 插件「开发金句」可用 `-Target dev-quotes -Stage Plugins` 单独构建，插件中心从线上目录安装。

```powershell
pwsh.exe -NoProfile -File .\harness-core\v2\build.ps1 -Stage Plugins
pwsh.exe -NoProfile -File .\harness-core\v2\build.ps1 -Stage Desk
pwsh.exe -NoProfile -File .\harness-core\v2\build.ps1 -Stage Installers
```

## 产物与隔离

- 六个插件的 ZIP 和 SHA256 元数据在 `candidate/<id>-plugin.zip`、`candidate/<id>.json`。`Plugins` 阶段会先编译 Git Branch Manager 和 Harness Sessions 的 Rust 原生后台、CLI 和 TUI，再生成插件并运行 `node --test v2/verify.test.cjs`。这项测试会在隔离样本目录执行刚构建的服务和 Token 检查程序。HD 将三款桌面插件展开为内置工具，三款 Token 插件保留为离线候选包。HD 的目录在 `harness-desk/src-tauri/generated/resources/catalog.json`。
- 四个 NSIS 安装包的默认位置为 `target/v2-local/rust/x86_64-pc-windows-msvc/release/bundle/nsis/`。脚本检查每个项目的 `bundle.windows.nsis.installMode` 为 `currentUser`，并通过 `--config` 合并工作区内的 `nsis.json`，设置 `useLocalToolsDir=true`，让 Tauri 在构建目标目录缓存安装工具。
- 子进程使用独立环境。用户目录、临时目录、`HMCK_V2_ROOT`、npm、Go 和 Cargo 的缓存都指向 `target/v2-local/` 下的路径。脚本不修改调用者环境，不继承个人 npm、Git 配置或签名密钥。锁文件中的公开 GitHub SSH 依赖在构建进程内改用 HTTPS。
- 默认优先直接使用已安装的 rustup stable MSVC 工具链，其次使用 PATH 内的独立编译器。自定义工具链可传 `-RustBin 'D:\tools\rust\bin'`，目录内应有真实的 `cargo.exe` 和 `rustc.exe`。无需切换全局默认工具链。
- 这些设置用于隔离构建和测试数据。命令仍以本机账号运行，只应在可信仓库中使用。

## 复核候选构建

在九仓共同父目录执行。以下命令只处理从受信源码构建的本地产物。不能把来自第三方的 ZIP 放入测试目录，测试会运行包内的程序。

```powershell
$env:HMCK_CANDIDATE = (Resolve-Path ./candidate).Path
$env:HD_VERIFY_UI = '1'
node --test ./harness-core/v2/verify.test.cjs
node ./harness-core/v2/audit.cjs ./target/v2-local/rust/x86_64-pc-windows-msvc/release/bundle/nsis
cargo test --manifest-path ./harness-core/crates/desktop/Cargo.toml --locked
cargo test --manifest-path ./harness-desk/src-tauri/Cargo.toml --locked --test webview -- --ignored --nocapture
```

- 界面测试需要 HD 的 v2-ui 依赖和本机 Edge 或 Chrome。该测试运行真实 Go 程序，模拟原生传输。隐藏窗口测试使用 WebView2 和原生通信，数据由 Rust 固定样本提供。两组测试的验证范围互补。
- audit 检查四个 Cargo.lock 指向同一 Core Git 提交，比对 UI、独立工具与内置插件，核对协议、安装标识和安装范围，并输出 candidate/SHA256SUMS。调试包可将安装包目录改为实际的 target/debug/bundle/nsis。它没有解包或运行安装程序。
- Core 工作流 v2-integration.yml 从 main 手动触发。输入 revisions 为八款产品的仓库名到已审核 40 位提交 SHA 的 JSON 映射，Core 由工作流提交锁定。使用只读权限，输出候选构建和 revisions.json，不负责发布。重构分支变更 v2/revisions.json 时也会自动构建。
- Tauri updater 使用每个应用自己的公钥和 GitHub `releases/latest/download/latest.json` 清单。私钥只允许出现在发布环境中，四个仓库分别使用 `TAURI_SIGNING_PRIVATE_KEY_HARNESS_DESK`、`TAURI_SIGNING_PRIVATE_KEY_GIT_BRANCH_MANAGER`、`TAURI_SIGNING_PRIVATE_KEY_HARNESS_SESSIONS` 和 `TAURI_SIGNING_PRIVATE_KEY_SKILL_STATS`。普通本地构建会生成安装包但跳过签名更新产物，发布构建传 `-UpdaterArtifacts` 后才会生成签名文件。

### 应用内更新发布

四个 Tauri 应用都使用 semver 版本号。首次安装 `2.0.0-beta.5` 的用户需要手动安装一次带签名更新配置的版本，之后可在设置或托盘菜单中检查更新，下载并安装下一个版本，不需要再次打开安装包。正式版本使用 `2.0.0`、`2.0.1` 这样的稳定版本号，预览版本使用 `2.0.0-beta.5` 这样的 prerelease 版本号。

发布环境需要为对应仓库设置上面对应的私钥密钥，其值是本机密钥目录中的对应 `.key` 文件内容。不要把私钥提交到仓库，也不要把私钥写入日志。构建签名安装包后，使用以下脚本生成同目录的 `latest.json`，再把安装包、`.sig` 和 `latest.json` 一起上传到对应的 GitHub Release。稳定版使用 `2.0.0`、`2.0.1` 这类 SemVer 版本，预览版使用 `2.1.0-beta.1` 这类带预发布标识的版本。

```powershell
$env:TAURI_SIGNING_PRIVATE_KEY_HARNESS_DESK = Get-Content $keyFile -Raw
pwsh.exe -NoProfile -File .\harness-core\v2\build.ps1 -Stage Installers -UpdaterArtifacts -Version 2.0.0
node .\harness-core\v2\write-updater-manifest.cjs harness-desk 2.0.0 .\target\v2-local\rust\x86_64-pc-windows-msvc\release\bundle\nsis .\release-notes.md
```

`latest.json` 中的签名由 Tauri 校验，更新器只接受与应用内公钥匹配的产物。GitHub Release 的资产名必须与清单中的 URL 完全一致。

## 预览分发

1. 将四个 src-tauri/Cargo.toml 中的 harness-desktop 锁到同一个已审核、已推送的 Git 提交。更新 Cargo.lock，执行 cargo metadata --locked 验证。仓库不再依赖生成目录下的 Rust 源码。
2. 更新 v2/revisions.json，记录八个工具的完整提交。确认 Desktop v2 candidate 的程序包验证、四个 NSIS 安装包与隔离 WebView2 测试均成功。上传的构建产物只保留七天，不能以产物存在代替工作流通过。
3. 手动触发 Desktop v2 acceptance，指定构建 run_id，或在重构分支更新 v2/acceptance.json。安装验证在独立的托管虚拟机执行，只接受本仓库受信分支和已审核的八个提交。Windows migration baseline 单独测量固定旧版。工作集包含子进程和共享页，首次捕获顶层窗口的时间不代表页面已完成加载。
4. 下载 desktop-v2-candidate 到空目录，保留其目录结构。先在 Core 执行 npm ci --ignore-scripts 和 npm test，再执行以下命令。输出目录必须尚不存在。

```powershell
node v2/prepare.cjs <下载目录> <输出目录> 2.0.0-beta.5 <构建使用的Core完整SHA>
```

5. 仅在安装验证通过后，用输出中各产品的中文说明、文件和 SHA256SUMS 创建对应提交的 GitHub Pre-release。标签使用 desktop-v2.0.0-beta.5，禁止标记为 Latest。发布前核对草稿附件摘要。公开下载回读后才将 beta.json 写入 HD 的 plugins/v2/ 目录。保持旧版 latest.yml、稳定索引和 npm latest 不变。
