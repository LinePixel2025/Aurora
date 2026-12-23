# 决策记录

> 按总文档 §10 的约定：**先写这里，再动代码**。每条记录：日期、问题、答复、影响、待办。

## D-01 · 新增配置字段（CONFIG_VERSION 51 → 52）

- 日期：2026-12-23
- 问题：是否允许本轮新增配置字段（Schema 迁移）？
- 答复：**允许**。
- 影响：按 T0.3 的字段清单一次性加齐，只做一次迁移（v51 → v52）：
  - `llm.providers.<id>.modelParams.<model>.maxOutputTokens`（int，0 = 不下发）
  - `mcp.servers[].autoApprove`（boolean，默认 false）
  - `mcp.servers[].readonly`（boolean，默认 false）
  - `advanced.trace.enabled`（boolean，默认 false）
- 约束：
  - 分支 `risk/agent-config-v52` + 自审 PR（配置 Schema 迁移属 AGENTS.md 高风险四类）。
  - 每个字段必须有默认值；迁移只补缺失 / 非法值、不改正值；`modelParams` 走 `normalizeModelParams`。
  - 改字段必须同步 `docs/08` §1，并 `pnpm verify` 断言 `version === CONFIG_VERSION` 与 `v0 → 当前版本` 迁移条数。
  - **OAuth 凭据字段不在 v52 清单**：本轮 OAuth 留候选池；若后续要做 OAuth，另开 v53（密文路径要同步五处 + `redactSettings`）。
- 状态：已完成；v52 经 PR #34 squash 合并为 `4372bc8`（2026-12-23）。

## D-02 · 官方 MCP SDK 重写自研 MCP 客户端

- 日期：2026-12-23
- 问题：是否接受用 `@modelcontextprotocol/sdk` 替换自研 MCP 协议层？
- 答复：**接受**。
- 影响：
  - T2.1 直接用官方 SDK 替换 `packages/agent-core/src/mcp/` 的协议层（`client.ts` / `jsonrpc.ts` / `frames.ts` / `transports.ts` 按落点取舍），保留 `hub.ts` 的配额（64、按服务器名 + 工具名字典序）、stdio 意外断开重连（1s / 60s / 5 次）、失败降级、懒连接、`unregister` 恢复语义。
  - 协议能力按需启用：版本协商、`tools/list_changed`、schema 保真（`$ref` / `$defs` / `anyOf`）、图片内容走 `ToolImage`、`structuredContent`；`resources` / `prompts` 先只读且不占工具面；**OAuth 留候选池**（见 D-01）。
  - 引入的 `zod` / `eventsource` 依赖默认留在主进程侧（external + 适配层注入端口），`agent-core` 保持运行时零依赖；若 T2.1a spike 判定必须进内核，按 T0.4 结论执行并登记 `THIRD_PARTY_NOTICES.md`。
  - T2.1a 的限时 spike 不再决定「换不换」，只决定**实现落点**：内核保留 `client.ts` + 端口注入，还是整体下沉主进程。
  - 自研实现保留为降级路径（内核常量开关），冒烟 MCP 段必须绿；至少手测一个真实 stdio + 一个 http 服务器。
- 状态：已完成。T2.1 采用主进程 SDK 客户端适配 + 内核 `McpClientLike` 端口；
  自研客户端保留为常量开关控制的降级路径。验证与实测见
  `artifacts/02-mcp-spike.md` / `artifacts/02-protocol-and-metering.md`。

## D-03 · 会话存储完整 append-only JSONL

- 日期：2026-12-23
- 问题：会话存储本轮改到哪一档——轻量版还是完整 JSONL？
- 答复：**完整 JSONL**（跳过「先轻量后完整」的分步方案）。
- 影响：
  - T5.2 直接做 append-only JSONL：每个会话一个 `.jsonl`（头部行 + 消息行 + meta 行），配套索引与定期 compaction；`SESSION_FILE_VERSION` 递增（7 → 8）+ 迁移 + 旧 `.json` 文件备份（可回滚）。
  - 保留「环形上限触顶显式告知」（日志 + meta 标记 + UI 提示，不再静默丢历史）。
  - 对外形状不变：`rendererHistory` / `rendererHistoryWithAsks` 返回结构与截断口径不动；Center 回放协议不动。
  - 单独 `risk/session-jsonl` 分支 + 自审 PR；写盘失败重试、崩溃后恢复（容忍最后一行半写）、迁移、双写校验都要单测覆盖。
  - 性能验收：对比改造前后单会话写盘耗时 / 文件体积 / 1000 会话列表耗时，数据写 `artifacts/05-safety-and-storage.md`。
- 待办：T5.2（阶段 5）。

## 未答复项（按默认口径继续，不阻塞）

| # | 问题 | 默认口径 | 状态 |
| --- | --- | --- | --- |
| 4 | 默认权限档 `auto` 是否调整 | 维持 `auto` 不变；T5.1 只做风险登记 + 工具结果结构隔离 | 未答复，按默认 |
| 5 | 是否允许 `promptfoo` 等 dev 依赖与真实模型评测预算 | 先自建 cassette 回放（不引 dev 依赖）；`promptfoo` 可选，确认后再加 | 未答复，按默认 |
| 6 | 阶段 1 / 2 是否并行 | 串行推进（更稳）；需要并行时用 `git worktree` | 未答复，按默认 |

> 任何一条被用户改口径时，先改本文件与总文档 §9，再动对应阶段任务书。
