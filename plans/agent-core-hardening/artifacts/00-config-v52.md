# T0.3 · 配置迁移 v51 → v52

## 1. 交付位置

- 分支：`risk/agent-config-v52`
- 独立 worktree：`D:\AICOP\Projects\Aurora-risk-agent-config-v52`
- 提交：`ed91f6b feat(config): 补齐 Agent 内核加固配置 v52`
- 状态：已通过 [PR #34](https://github.com/LinePixel2025/Aurora/pull/34) squash 合并进 `main`
  （合并提交 `4372bc8`）；远端与本地风险分支、独立 worktree 均已删除。

主树开工时已有用户改动，因此本任务全程在独立 worktree 施工；未切换或清理主树。

## 2. 字段与语义

一次加入 T0.3 清单的全部四个字段：

1. `llm.providers.<id>.modelParams.<model>.maxOutputTokens`
   - 整数 `0 … 2_000_000`，默认 `0`；`0` = 不下发 `max_tokens`。
   - 进入 `LLM_MODEL_PARAM_DEFAULTS` / `normalizeModelParams` / `resolveModelParams`。
   - 与 `contextWindow` / `vision` 同属模型能力事实，不加入 AI 可写覆盖表。
2. `mcp.servers[].autoApprove`
   - 布尔，默认 `false`，整棵 `mcp.servers` 仍在默认只读前缀中。
3. `mcp.servers[].readonly`
   - 布尔，默认 `false`，AI 不可经 `set_setting` 修改。
4. `advanced.trace.enabled`
   - 布尔，默认 `false`；`advanced.trace` 已加入 `SETTINGS_READONLY_PREFIXES`。

`CONFIG_VERSION` 由 51 升至 52。`migrateV51ToV52` 只补缺失 / 非法值：

- 模型条目统一走 `normalizeModelParams`，合法旧值保留；
- MCP 条目已有合法布尔值保留，否则补 `false`；
- 已有 `advanced.trace.enabled` 的合法布尔值保留，否则补 `false`；
- 缺失的外层分组不凭空构造，由 Schema 默认值兜底；
- 重复执行结果一致；默认 `maxOutputTokens: 0` 不增加请求字段。

按任务口径未新增设置页控件。引导页新建模型、MCP 添加弹窗、中心官方模型同步等既有写入点
只显式补齐必填默认值，不增加交互或文案。

## 3. 验收

| 验收 | 结果 |
| --- | --- |
| `pnpm build:packages` | 通过 |
| `pnpm typecheck` | 通过 |
| `pnpm vitest run packages/shared/src/config` | 4 文件、252/252 通过（新增 3 条 v51→v52 迁移测试） |
| 相关 desktop 单测 | 15 文件、437 条；首跑 1 条仍断言旧三字段键集，改四字段键集后复跑通过 |
| 全量 `pnpm test` | 最终 262 文件通过、1 文件跳过；3696 用例通过、1 跳过（总数 3697） |
| `pnpm verify` | 26/26；`version=52`，迁移 `52/52` |
| `pnpm build` | 通过，51.8s |
| 全量冒烟 | `SUMMARY 317/317 passed`，47.4s，与基线一致 |
| `pnpm format:check` | 通过 |
| onboarding 定向截图 | 6/6 |
| `settings-mcp-add` 定向截图 | 1/1 |

全量单测前两次失败均为基线已见的运行器 / Windows 并行环境抖动，不是配置断言失败：

- 一次 tinypool `Worker exited unexpectedly`；
- 一次无关的 Center 临时目录清理 `ENOTEMPTY`。

相关失败文件单独复跑通过，随后全量原命令通过。详细日志在 `%TEMP%` 的
`aurora-v52-*.log`。

## 4. 集成结果

- `ed91f6b` 已推送为 `origin/risk/agent-config-v52`，PR #34 在锁定头提交后以 squash 合并。
- `main` 已快进到 `4372bc8` 并推送；v52 自此是正式配置版本。
- 风险分支已删除；本阶段未进入 T1.1。
