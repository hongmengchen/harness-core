# HD 2 桌面技术栈

Windows 桌面入口统一用 Rust 和 Tauri 2。HD 宿主和 Sessions、Git Branch Manager、Skill Stats 三个独立安装包共用桌面能力，八个插件都可以单独打包。独立安装包版本、插件版本和 Core 提交分别锁定。开发环境按 [构建说明](BUILD.md) 将各仓库放在同一父目录。

## 选型和边界

| 需求 | 代码和维护方式 |
| --- | --- |
| 界面 | React 页面使用 TypeScript 严格模式、Vite、[shadcn/ui](https://ui.shadcn.com/docs/installation/vite) 的源码组件方式、[Radix](https://www.radix-ui.com/primitives/docs/components/switch) 与 [Tailwind 4](https://ui.shadcn.com/docs/tailwind-v4)。基础按钮、输入框、开关和提示由 Core 维护。业务密集表格保留专用样式。 |
| 主题 | 颜色由 `theme/theme.css` 定义。React 通过 `ui/styles.css` 映射语义颜色并按组件生成样式。轻量插件使用 `ui/plugin.css` 适配相同主题，不为简单表单嵌入 React。 |
| 读取 | [TanStack Query](https://tanstack.com/query/latest/docs/framework/react/guides/network-mode) 管理异步结果。本地 IPC 设为 `always`，断网也能读。相同查询键共享在途请求。远端目录单独控制联网和过期时间。 |
| 导航 | HD 的 [TanStack Router 内存历史](https://tanstack.com/router/latest/docs/guide/history-types) 管理终端、工具、插件中心和设置。根组件保留打开的工具页和终端连接。插件内的筛选、选中、草稿由插件持有。 |
| 长列表 | Sessions 最近、项目和 Git 分支用 [TanStack Virtual](https://tanstack.com/virtual/latest/docs/api/virtualizer) 的 React 适配器。Skill Stats 排行、明细等使用同一核心的 DOM 适配器。虚拟行使用稳定 ID 和实际测量高度。 |
| 接口 | 从 `contracts/models.mts` 生成 OpenAPI 和 [Orval 客户端](https://orval.dev/docs/guides/fetch-client/)。[自定义传输](https://orval.dev/docs/reference/configuration/output/) 将命名参数按协议顺序还原为本地 IPC。不会启动 HTTP 服务，也不会把调用转给外部网络。 |

前端开发和 CI 使用 Node.js 24 及项目声明的 pnpm 11，提交各仓的锁文件。桌面业务与桥接源码优先使用 TypeScript。Core 构建时把插件入口编译为离线 JS。旧版 Electron 入口、原有发布与测试脚本、面向 npm 用户的分发命令保留兼容性。终端和凭据管理沿用 Go 程序。Skill Stats 已移除旧版 Wails 入口，与 Sessions、Git Branch Manager、Local 一样使用 Rust 后台。

## 六项交互约定

1. **按可见性刷新**。内嵌页合并宿主 `visibility` 与 [文档可见性](https://developer.mozilla.org/en-US/docs/Web/API/Page_Visibility_API)。独立窗口使用文档状态。晚订阅者也能获取当前可见性。隐藏后停止发起页面轮询，保留服务、终端、通知和已开始的工作。
2. **保留最近一次成功结果**。`ui/reads.ts` 在请求结束后计时。过期后恢复可见只补读一次。工具和参数进入查询键。失败时保留原列表并提供重试。密码、令牌、会话正文和笔记草稿不进入这一共享读取缓存。
3. **保持阅读位置**。`ui/reading.ts` 只记录 ID 顺序。更新当前行内容，移除已删除的 ID。新行和提前的行先显示更新数。用户点开提示后回到新列表顶部。手动翻页、展开项目和选择指定行立即响应。切换筛选范围时重置顺序。
4. **组件和长列表共用实现**。在 Core 的 `ui/` 修改源文件，再同步到各仓。插件打包后可离线运行。虚拟化之前先处理阅读顺序，项目展开和折叠不会被计算为后台更新。
5. **按契约调用插件**。七个有后台接口的插件均生成 `v2/api/{openapi.json,client.ts,transport.ts,index.ts}`。开发金句没有后台方法。适配器只允许清单内方法，保留中间的空值、零和布尔值，省略不存在的尾参数。样例和隔离服务分别验证调用方式与返回内容。生成类型无法证明所有后端行为均已实现，现有缺口在 [契约基线](contract-baseline.json) 中单列。
6. **活动窗只显示必要信息**。从 HD 打开活动窗，可切换置顶、查看来源、状态和时间，点击返回主窗口。数据由已有提醒及工具读取结果归纳。Rust 只允许该窗口读取摘要、切换置顶、返回和关闭。没有工具操作和终端权限。

## 查看方法的实现范围

在插件的 `v2/api/openapi.json` 查找方法名。`x-ipc-arguments` 记录位置参数顺序，响应定义保留可空类型。`x-native-restriction` 标记已知限制，调用方不得据此跳过后端权限或二次确认。

| 标记 | 当前含义 |
| --- | --- |
| `unimplemented`、`placeholder` | 按契约基线保留的缺口。前者未实现，后者只有占位返回值。 |
| `panel-required` | 分支管理的终端启动、停止与跨工具清理调用返回 `unsupported`，需要用户在工具面板中确认。 |
| `provider-managed` | 会话归档、删除和 Hook 设置由来源工具管理。 |

`check:stack` 检查生成结果、类型和调用时的参数顺序。[打包后验证](BUILD.md#复核候选构建) 单独启动隔离的原生后台，按输入与返回的结构核对样例。每个工具的 `OpenAPI` 日志只列出校验过的方法名。没有限制标记并不保证所有参数组合都已测试。

## 维护步骤

从共同父目录执行。生成命令会更新对应仓库中的副本。检查命令只比较差异。

```powershell
pnpm -C harness-core install --frozen-lockfile --ignore-scripts
pnpm -C harness-core run gen:api --all
pnpm -C harness-core run sync:ui --all
pnpm -C harness-core run check:stack
pwsh -NoProfile -File ./harness-core/v2/build.ps1 -Stage All -Target all -Bootstrap
```

- 新增方法时同时维护插件清单、Rust 或 Go 分发、Core 契约及相应样例。更新后检查生成文件，提交到对应插件仓。禁止手改生成的客户端。
- 单仓开发可以省略生成命令的 `--all`。跨仓验证和 CI 要求全部源码齐备。浏览器测试与实际后台调用分开执行，具体环境变量见 [候选构建复核](BUILD.md#复核候选构建)。
- 打包时向插件注入桥接脚本。旧包需要重新打包才能得到新版桥接，宿主仍接受已有协议 2 包。HD 离线目录包含三款桌面工具和三款凭据工具。Local 和开发金句通过独立插件包提供。
- [固定提交清单](revisions.json) 指向已审核版本。各工具合并并取得可取回的提交后再更新。重建历史提交时只允许匹配旧清单和锁文件的兼容路径。本地验证无需签名，也不会更新线上目录。
