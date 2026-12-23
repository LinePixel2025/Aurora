# 阶段 2 · 协议、计量与工具执行

日期：2026-12-23
状态：T2.1–T2.6 已实现并通过本阶段验收；代码位于 `risk/agent-protocol-metering`。

## 任务完成情况

| 任务 | 状态 | 实现与证据 |
| --- | --- | --- |
| T2.1 官方 MCP SDK | 完成 | 主进程 `mcp-sdk-client.ts` 封装 `@modelcontextprotocol/sdk@1.32.3` 的 stdio / streamable-http 客户端，经 `McpClientLike` 注入内核 hub；`MCP_SDK_PROTOCOL_ENABLED` 常量可整体切回自研 `McpClient`。协议版本、`tools/list_changed`、完整 JSON Schema、图片落盘、`structuredContent`、只读 resources / prompts 均已接入。 |
| T2.2 MCP 策略 | 完成 | `toServerDefinitions` 透传 `autoApprove` / `readonly`；只读服务器只注册 `readOnlyHint: true` 工具；已信任工具降为 `safe`；只有「已信任 + 只读」声明 `parallel: true`；免确认调用逐次写 `info` 审计日志。 |
| T2.3 token 计量 | 完成 | 桌面注入 `js-tiktoken@1.0.21`（`o200k_base` / `cl100k_base`，按模型族选择，失败回落保守估算）；任务 `usedTokens` 改为首轮 prompt + 后续 prompt 增量 + completion；估算用量单独存 `estimated*` 字段，不混入 `meta.usage` 计费与缓存命中率。 |
| T2.4 入参校验 | 完成 | 主进程 `tool-schema-validator.ts` 使用 `ajv@8.20.0`，按工具名缓存编译结果，`strict: false`；错误给出字段 / 期望类型 / 实际值；多余字段默认允许；编译失败或无端口时跳过并 warn。 |
| T2.5 结果上限 | 完成 | 循环层 `TOOL_RESULT_MAX_CHARS = 128000` 头 60% + 尾 40% 兜底；`ToolDefinition.maxResultChars` 只能抬高上限，不能压低既有工具自限。 |
| T2.6 错误重试 | 完成 | `ToolResult` 新增 `errorKind` / `sideEffects`，`ToolDefinition` 新增 `idempotent`；仅「显式幂等 + 非 confirm + transient + sideEffects=false」由循环最多重试一次；抛错 / 超时 / 永久错误 / 未分类保持旧行为。 |

## MCP 实测

- **stdio 真实子进程**：官方 SDK `Client` + `StdioClientTransport` 完成握手，读取带 `$defs` / `$ref` / `anyOf` 的 schema，返回文本 + 图片 + `structuredContent`，resources / prompts 只读查询不占工具面。
- **streamable-http**：本地 HTTP 服务完成 initialize / tools/list / tools/call；`$ref` schema 原样保留，结果文本与图片策略一致。
- **list_changed**：服务端通知 `notifications/tools/list_changed` 后 SDK 自动刷新，hub 重新注册并出现新增 `echo2`。
- **取消**：`AbortSignal` 中止在途 `tools/call`，按 `E_CLOSED` 返回，不触发意外断开重连。
- **断线重连**：真实 stdio 子进程在调用后退出，hub 按 1s 起步退避自动重连成功；主动 `close()` / `reconfigure()` 仍不重连。
- **降级**：`createClient` 未注入时 hub 仍使用内核自研客户端；现有 frames / jsonrpc / transports / client / hub 测试全部保留。

## 计量与工具执行实测

- 分词样本：`hello world` 在 cl100k / o200k 均为 2；`你好，Aurora` 为 6 / 4；`function add(a,b){return a+b}` 为 9 / 9。
- 用量分账：两轮 provider usage 为 `100+20` 与 `150+10` 时，`done.usedTokens = 180`（100 + 20 + 50 + 10），不再按 `120+160=280` 重复计历史。
- 估算用量：`estimated: true` 的轮次只更新 `latest` 与会话独立估算桶；计费累计和缓存命中率分母保持不变。
- 结果兜底：`128000 + 1100` 字符样本截为头尾保留并标注「已截断 1100 字符」；声明更高 `maxResultChars` 时原样返回。
- 重试矩阵：瞬时 + 幂等 + 无副作用执行 2 次（一次重试）；有副作用、confirm、未分类、永久错误均为 1 次。
- Ajv：缺必填 / 类型错给出可执行字段说明；额外字段放行；未解析 `$ref` 跳过并 warn。

## 验收记录

| 检查 | 结果 |
| --- | --- |
| `pnpm format:check` | 通过 |
| `pnpm lint` | 我的改动文件零错误；全仓仍被既有 `promo/*.cjs` 的 74 条 lint 错误阻塞 |
| `pnpm build:packages` | 通过 |
| `pnpm typecheck` | 全仓通过 |
| `pnpm --filter @aurora/desktop build` | 通过 |
| `pnpm test` | **271 文件 / 3739 用例全部通过** |
| 相关模块定向单测 | **912/912** 通过（含官方 SDK stdio / HTTP / 取消 / list_changed / 重连） |
| 全量 Electron 冒烟 | **317/317 passed**，与阶段 1 基线一致 |

## 边界与后续

- OAuth 凭据字段不在 v52，继续留候选池；resources / prompts 目前只有只读客户端与 hub 查询口，未暴露成模型工具。
- SDK 常量为编译期开关，不新增用户设置；异常时改常量切回自研协议实现。
- 估算用量保留独立统计字段但 UI 暂不单独展示；上下文详解条继续使用 provider 的 `promptTokens / contextWindow`。
- 全仓 lint 的 `promo/*.cjs` 是既有未跟踪脚本问题，本阶段未修改这些文件。
