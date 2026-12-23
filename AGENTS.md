# AGENTS.md

## 隐私与脱敏要求

- 本仓库为公开开源项目。**禁止**在源码、测试样例、文档、工作流或提交信息中写入任何真实公司域名、内部地址、仓库/集群/账号 ID、真实用户名、Token 或本机路径。
- 私有词表只放在 `~/.config/hmck/privacy-denylist.txt`（本机）或 CI Secret `PRIVACY_DENYLIST`，**禁止入库**；通用规则见 `v2/privacy-scan.cjs`。

## 发布与预检

- 推送前运行 `node v2/preflight.cjs --root ..`（插件契约、版本、`Cargo.lock`、脱敏）。CI 的 `v2-preflight` 工作流执行同样的检查，并附带 `cargo metadata --locked`。
- 插件契约检查的已知欠账登记在 `v2/contract-baseline.json`：只允许减少，不允许新增；修复后用 `--update-baseline` 重新生成。
- 发布构建会先执行 `v2/key-preflight.cjs`：签名私钥与 `tauri.conf.json` 公钥不成对时在第一步失败，避免用户端出现“签名不匹配”。
- 构建成功后用 `node v2/publish.cjs --run <runId> --target <id> --notes <file>` 一键校验（哈希、签名 Key ID、`latest.json`）并发布 Release、更新 `harness-desk/plugins/v2/stable.json`。先加 `--dry-run` 演练。
- 新增检查脚本时同步补 `tests/*.test.cjs`。
